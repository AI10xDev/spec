import { useEffect, useEffectEvent, useRef, useState } from "react"
import type { Document, Tab } from "./tabs"
import { dirty } from "./tabs"
import { AgentEditor } from "./agent-editor"
import { Realtime } from "./realtime"
import { conversationKey, sessionContext, unavailableOutput, type ChatApi, type SessionContext } from "./chat-context"

type Context = { spec: string; unsaved: boolean; source: string; updated: string } & SessionContext
type Message = { role: "user" | "assistant"; content: string }
export type AvailabilityCheck = "idle" | "checking" | "unavailable" | "failed"

async function editorBuffer(name: string, signal: AbortSignal): Promise<Tab | null> {
  signal.throwIfAborted()
  if (!window.opener || window.opener.closed) return null
  return new Promise((resolve) => {
    // randomUUID requires a secure context; getRandomValues also works on HTTP.
    // Keep a fresh correlation nonce and the origin/opener/name checks below.
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("")
    const finish = (tab: Tab | null) => {
      clearTimeout(timer)
      window.removeEventListener("message", receive)
      signal.removeEventListener("abort", abort)
      resolve(tab)
    }
    const receive = (event: MessageEvent) => {
      if (event.origin !== location.origin || event.source !== window.opener || event.data?.type !== "spec-chat-context" || event.data.id !== id) return
      const tab = event.data.tab
      finish(tab?.name === name && typeof tab.content === "string" && typeof tab.saved === "string" && (tab.revision === null || typeof tab.revision === "string") ? tab : null)
    }
    const abort = () => finish(null)
    const timer = setTimeout(() => finish(null), 700)
    window.addEventListener("message", receive)
    signal.addEventListener("abort", abort, { once: true })
    window.opener.postMessage({ type: "spec-chat-request", id, name }, location.origin)
  })
}

export function Chat({ name, api, available, execution, realtime, azureRealtime, buffer, availabilityCheck = "idle", onCheckAvailability }: { name: string; api: ChatApi; available: boolean; execution: boolean; realtime: boolean; azureRealtime: boolean; buffer?: Tab; availabilityCheck?: AvailabilityCheck; onCheckAvailability?: () => void }) {
  const [context, setContext] = useState<Context | null>(null)
  const [messages, setMessages] = useState<Message[]>([])
  const [question, setQuestion] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [contextError, setContextError] = useState("")
  const [answerContext, setAnswerContext] = useState<Context | null>(null)
  const [notice, setNotice] = useState("")
  const [truncated, setTruncated] = useState(false)
  const conversationRun = useRef<string | null>(null)
  const sending = useRef(false)
  const controller = useRef<HTMLDivElement>(null)
  const stopVoice = useRef<(() => void) | null>(null)
  const composer = useRef<HTMLTextAreaElement>(null)
  const polling = useRef<AbortController | null>(null)
  const submission = useRef<AbortController | null>(null)
  const remoteUnavailable = execution && !available && !!onCheckAvailability
  const canCheck = remoteUnavailable && !busy && !!question.trim()
  const checking = availabilityCheck === "checking"

  async function refresh(fromLog: boolean, signal: AbortSignal, fallback = true): Promise<Context> {
    const tab = buffer ?? await editorBuffer(name, signal)
    signal.throwIfAborted()
    let document: Document | Tab
    try {
      document = tab ?? await api<Document>(`/files/${encodeURIComponent(name)}`, undefined, "GET", signal)
      if (document.name !== name || typeof document.content !== "string") throw new Error("Invalid file response")
    } catch (error) {
      signal.throwIfAborted()
      throw new Error(`File context unavailable. Reopen this file in the workspace or retry. ${error instanceof Error ? error.message : String(error)}`)
    }
    signal.throwIfAborted()
    const session: SessionContext = execution && document.revision
      ? await sessionContext(api, `/files/${encodeURIComponent(name)}/run${fromLog ? "/log" : ""}`, signal)
      : { kind: "none", output: null }
    signal.throwIfAborted()
    // Text fallback does not silently broaden voice's context behavior.
    if (!fallback && session.kind === "unavailable") throw new Error("Session output unavailable. Retry voice when output is available.")
    return {
      spec: document.content,
      unsaved: tab ? dirty(tab) : false,
      source: tab ? "Live editor buffer" : "Saved file (editor unavailable)",
      ...session,
      updated: new Date().toLocaleTimeString(),
    }
  }

  useEffect(() => {
    composer.current?.focus()
    const focus = (event: MessageEvent) => {
      if (event.origin === location.origin && event.source === window.opener && event.data?.type === "spec-chat-focus" && event.data.name === name) composer.current?.focus()
    }
    window.addEventListener("message", focus)
    return () => window.removeEventListener("message", focus)
  }, [name, available])

  useEffect(() => () => { polling.current?.abort(); submission.current?.abort() }, [name])

  const poll = useEffectEvent((signal: AbortSignal) => refresh(false, signal))
  useEffect(() => {
    if (busy) return
    let cancelled = false
    const request = new AbortController()
    polling.current = request
    let timer: ReturnType<typeof setTimeout>
    async function update() {
      try {
        const next = await poll(request.signal)
        if (!cancelled && !request.signal.aborted) { setContext(next); setContextError("") }
      } catch (error) {
        if (!cancelled && !request.signal.aborted) { setContext(null); setContextError(`Context refresh failed: ${error instanceof Error ? error.message : String(error)}`) }
      } finally {
        if (!cancelled && !request.signal.aborted) timer = setTimeout(update, 3000)
      }
    }
    void update()
    return () => { cancelled = true; clearTimeout(timer); request.abort() }
  }, [name, busy, execution])

  useEffect(() => {
    if (controller.current) controller.current.scrollTop = controller.current.scrollHeight
  }, [messages, busy])

  async function ask(event: React.FormEvent) {
    event.preventDefault()
    const text = question.trim()
    if (!text || sending.current || !available) return
    if (new TextEncoder().encode(text).length > 8192) { setError("Keep questions within 8 KiB of UTF-8 text."); return }
    sending.current = true
    polling.current?.abort()
    const requestController = new AbortController()
    submission.current = requestController
    setBusy(true)
    setError("")
    setNotice("")
    setContext(null)
    try {
      // Refresh disk output before every answer; never silently use stale logs on failure.
      const next = await refresh(true, requestController.signal)
      setContext(next)
      setContextError("")
      const run = conversationKey(next)
      const changed = conversationRun.current !== run
      const prior = changed ? [] : messages
      const request: Message[] = [...prior.slice(-8), { role: "user", content: text }]
      const output = next.output
      const response = await api<{ answer: string; contextTruncated: boolean }>("/chat", {
        name, spec: next.spec, unsaved: next.unsaved,
        output: output ? { id: output.id, status: output.status, output: output.output, truncated: output.truncated } : null,
        messages: request,
      }, "POST", requestController.signal)
      requestController.signal.throwIfAborted()
      if (changed && messages.length) setNotice(next.kind === "unavailable" || conversationRun.current === "unavailable"
        ? "Session output availability changed. Earlier conversation was cleared to keep file-only and run context separate; an outage does not mean the run ended."
        : "A different run is now current. Earlier conversation was cleared to keep sessions separate.")
      conversationRun.current = run
      setMessages([...prior, { role: "user", content: text }, { role: "assistant", content: response.answer }])
      setTruncated(response.contextTruncated)
      setAnswerContext(next)
      setQuestion("")
    } catch (error) {
      if (!requestController.signal.aborted) setError(error instanceof Error ? error.message : String(error))
    } finally {
      sending.current = false
      if (!requestController.signal.aborted) setBusy(false)
    }
  }

  return <div className="app chat-app">
    <header className="topbar"><div className="brand"><span className="brand-mark">spec</span><span className="brand-caption">/ session chat</span></div><a href="/" target="_blank" rel="opener">Open workspace</a></header>
    <main className="chat-space">
      <div className="pane-heading"><div><span className="eyebrow">A SEPARATE SPACE / SESSION CHAT</span><h1>{name}</h1></div><span className="badge">{context?.output?.status ?? "Spec only"}</span></div>
      <section className="chat-context" aria-label="Chat context">
        <p>Current session output first. Written spec next. Earlier conversation last.</p>
        <dl><div><dt>Session</dt><dd>{context?.kind === "unavailable" ? "Session lookup unavailable" : context?.output?.id ?? (context ? "No associated run output" : "Not checked")}</dd></div><div><dt>Spec</dt><dd>{context ? `${context.source}${context.unsaved ? " / unsaved" : " / saved"}` : contextError ? "File context unavailable" : "Loading context..."}</dd></div></dl>
        {context?.kind === "unavailable" && <p className="hint">{unavailableOutput}</p>}
        {answerContext?.kind === "unavailable" && <p className="hint">Last answer: {unavailableOutput}</p>}
        <p>Bound to this file, independent of workspace selection. Nohup output is refreshed before each question. Current spec text is not a historical build snapshot.</p>
        {execution && <p className="hint">Unless saved workspace Settings override it, chat uses the remote build host's Azure Astra provider over SSH; local AI configuration and a session ID are not needed. Chat is read-only with no tools and does not resume a build agent. Provider setup must be fixed on the execution host. Settings remain an explicit override, but saving an execution profile blocks staged builds.</p>}
        {context && <small>Session preview checked at {context.updated}; polling may use cached output. {context.output?.truncated ? "Available output is truncated." : ""}</small>}
        <details><summary>Inspect current context</summary><h2>Written spec</h2><pre>{context?.spec ?? "Loading..."}</pre><h2>Available output</h2><pre>{context?.output?.output ?? "No output supplied. You can still ask about the spec or general topics."}</pre></details>
      </section>
      {!available && <p className="hint">{execution
        ? `AI chat is not configured. Without a saved Settings override, remote chat is not configured or is unavailable. Check the build host's Azure configuration for azure/gpt-6.3-astra, azure/gpt-6.2-astra, or legacy azure/gpt-6-astra and SSH access; no session ID is needed. After fixing the execution host, return to this window to refresh chat availability.${onCheckAvailability ? " This window also rechecks availability periodically while visible." : ""} Remote failures do not fall back to local AI. Realtime voice is configured separately.`
        : "AI chat is not configured. The server automatically checks your local OpenCode provider and model; no session ID is needed. Choose a provider in workspace Settings or configure the server environment if none is available. Return to this window after saving settings to refresh chat availability. Realtime voice is configured separately."}</p>}
      <div ref={controller} className="chat-messages" role="log" aria-label="Conversation" aria-live="polite">
        {answerContext && <details className="chat-answer-context"><summary>Inspect last answer input</summary><p>Session: {answerContext.output?.id ?? (answerContext.kind === "unavailable" ? "Output unavailable / file only" : "Spec only")}{answerContext.output ? ` / ${answerContext.output.status}` : ""}. Checked at {answerContext.updated}. {answerContext.source}{answerContext.unsaved ? " / unsaved" : " / saved"}.</p><p>Snapshot before provider context limits. Later polling does not change this evidence.</p><h2>Written spec</h2><pre>{answerContext.spec}</pre><h2>Nohup output</h2><pre>{answerContext.output?.output ?? "No output supplied."}</pre></details>}
        {answerContext && context && conversationKey(context) !== conversationRun.current && <p className="hint">The context source or session differs from the last answer; your next question will start a separate conversation if it still differs when checked.</p>}
        {!messages.length && <div className="chat-empty"><h2>Ask about what is happening.</h2><p>Explain a log line, check progress against the spec, or explore a general question.</p><p>Questions send the current spec and available output to the configured model provider. AI answers cannot edit files or run commands. Use the Agent.md editor below to write and save your own instructions.</p></div>}
        {messages.map((message, index) => <article className={`chat-message ${message.role}`} key={index}><h2>{message.role === "user" ? "You" : "Spec assistant"}</h2><div>{message.content}</div></article>)}
        {busy && <p role="status">Refreshing context and asking the model...</p>}
      </div>
      <div className="chat-extensions">
        <AgentEditor api={api} />
        {(["openai", "azure"] as const).map((provider) => <Realtime key={`${name}:${provider}`} provider={provider} api={api} available={provider === "azure" ? azureRealtime : realtime} onStart={(stop) => {
          stopVoice.current?.()
          stopVoice.current = stop
        }} context={async () => {
          const next = await refresh(true, new AbortController().signal, false)
          setContext(next)
          const output = next.output
          return { name, spec: next.spec, output: output ? { id: output.id, status: output.status, output: output.output, truncated: output.truncated } : null }
        }} />)}
      </div>
      {notice && <p className="hint" role="status">{notice}</p>}
      {truncated && <p className="hint">The last answer used partial context: up to the first 64 KiB of spec and last 64 KiB of available output.</p>}
      {(error || contextError) && <p className="error" role="alert">{error || contextError}</p>}
      <form className="chat-composer" onSubmit={(event) => void ask(event)}>
        {remoteUnavailable && availabilityCheck !== "idle" && <p className="hint" role="status">{checking ? "Checking remote chat availability…" : availabilityCheck === "unavailable" ? "Remote chat is still unavailable. You can check again; your question was not sent." : "Could not check remote chat availability. Try again; your question was not sent."}</p>}
        <label htmlFor="question">Your question</label>
        <textarea ref={composer} id="question" value={question} onChange={(event) => setQuestion(event.target.value)} onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
            event.preventDefault()
            if (available && !event.repeat) event.currentTarget.form?.requestSubmit()
          }
        }} disabled={busy} placeholder="What does this output mean for my spec?" rows={3} />
        <div><span>{available ? "Enter to send. Shift+Enter for a new line. Verify AI answers." : "You can draft a question, but sending is unavailable until chat is ready. Shift+Enter for a new line."}</span><button type="button" disabled={busy || !messages.length} onClick={() => { setMessages([]); setTruncated(false); setNotice(""); setAnswerContext(null) }}>Clear chat</button>
          {canCheck
            ? <button key="check" type="button" className="primary" disabled={checking} onClick={onCheckAvailability}>{checking ? "Checking…" : "Check availability"}</button>
            : <button key="ask" type="submit" className="primary" disabled={busy || !available || !question.trim()}>{busy ? "Sending…" : "Ask"}</button>}
        </div>
      </form>
    </main>
  </div>
}
