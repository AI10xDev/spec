import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react"
import { LogOutput } from "./highlighting"
import { RecoveryNotice } from "./recovery-notice"
import type { RecursiveBatch } from "./recursive-performance"
import type { Output } from "./tabs"

export type CycleOutput = Output & { commit?: boolean }
export type CycleWait = { blocking_runs: number; configuration_mismatches: number; run_limit?: number | null }
type RetainedCycle = { id: string; runs: CycleOutput[]; report: string | null }
type Api = <T>(path: string, body?: unknown, method?: string, signal?: AbortSignal) => Promise<T>

function StageOutput({ run, follow }: { run: CycleOutput; follow: boolean }) {
  const stage = run.commit ? "Local commit" : run.stage === "integrator" ? "Integrator" : "Builder"
  const pre = useRef<HTMLPreElement>(null)
  const atTail = useRef(true)
  useLayoutEffect(() => {
    if (follow && atTail.current && pre.current) pre.current.scrollTop = pre.current.scrollHeight
  }, [follow, run.output])
  return <div className="recursive-stage-output">
    <h4>{stage} · {run.status}</h4>
    {run.truncated && <p>Showing the latest 32 KiB of output.</p>}
    <pre ref={pre} className="output" aria-label={`${stage} output`} tabIndex={0} onScroll={event => {
      const node = event.currentTarget
      atTail.current = node.scrollHeight - node.scrollTop - node.clientHeight < 24
    }}>{run.output ? <LogOutput value={run.output} /> : run.recoverable ? "Waiting for log lines…" : "No log lines were retained."}</pre>
    <RecoveryNotice output={run} />
  </div>
}

export function RecursiveCycleOutput({ api, batch, active, runs, report, wait, skipped = 0 }: {
  api: Api; batch: RecursiveBatch; active: boolean; runs?: CycleOutput[] | null; report: string | null; wait?: CycleWait | null; skipped?: number
}) {
  const history = batch.cycle_history ?? []
  const [selection, setSelection] = useState("")
  const [retry, setRetry] = useState(0)
  const [detail, setDetail] = useState<{ id: string; data?: RetainedCycle; error?: string }>()
  const selected = history.find(c => c.id === selection)
  const selectedId = selected?.id
  const read = useEffectEvent((id: string, signal: AbortSignal) => api<RetainedCycle>(
    `/maintenance/recursive/${encodeURIComponent(batch.id)}/cycles/${encodeURIComponent(id)}`, undefined, "GET", signal,
  ))
  useEffect(() => {
    if (!selectedId) return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      controller.abort()
      setDetail({ id: selectedId, error: "Cycle output read timed out." })
    }, 30000)
    void read(selectedId, controller.signal).then(data => {
      if (controller.signal.aborted) return
      if (data.id !== selectedId) throw new Error("Cycle output did not match the selected cycle.")
      setDetail({ id: selectedId, data })
    }).catch(error => {
      if (!controller.signal.aborted) setDetail({ id: selectedId, error: String(error) })
    }).finally(() => clearTimeout(timer))
    return () => { controller.abort(); clearTimeout(timer) }
  }, [batch.id, selectedId, retry])

  const retained = selectedId && detail?.id === selectedId ? detail : undefined
  const visibleRuns = selected ? retained?.data?.runs : runs
  const visibleReport = selected ? retained?.data?.report : report
  const number = selected?.number ?? (active ? batch.reserved : history.at(-1)?.number)
  return <section aria-label="Recursive cycle output" className="recursive-cycle-output">
    <div className="recursive-output-heading">
      <h3>Cycle output{number ? ` · Cycle ${number}` : ""}</h3>
      {history.length > 0 && <label>Output cycle
        <select value={selected?.id ?? ""} onChange={event => setSelection(event.target.value)}>
          <option value="">Follow latest cycle</option>
          {[...history].reverse().map(c => <option key={c.id} value={c.id}>Cycle {c.number} — {c.outcome === "settled" ? "settled" : "stopped"}</option>)}
        </select>
      </label>}
    </div>
    {wait && <div className="recursive-cycle-wait">
      {wait.blocking_runs > 0 && <p>Waiting for {wait.blocking_runs} active or unresolved {wait.blocking_runs === 1 ? "run" : "runs"} before starting the next cycle. Open <strong>Active runs</strong> in the workspace to check the blockers.</p>}
      {wait.run_limit && <p>Waiting for capacity under the {wait.run_limit}-run limit. Check <strong>Active runs</strong>; skipped runs still count toward this limit.</p>}
      {wait.configuration_mismatches > 0 && <p>{wait.configuration_mismatches === 1 ? "One blocking run needs its" : `${wait.configuration_mismatches} blocking runs need their`} original execution configuration (SSH host, workspace, key and client) to check status.</p>}
    </div>}
    {selected && !retained && <p>Loading retained cycle output…</p>}
    {retained?.error && <div><p role="alert">{retained.error}</p><button type="button" onClick={() => { setDetail(undefined); setRetry(n => n + 1) }}>Retry cycle output</button></div>}
    {(!selected || retained?.data) && <>
      {!number && !!visibleRuns?.length && <p>Previously retained output.</p>}
      {[...(visibleRuns ?? [])].reverse().map(run => <StageOutput key={`${selectedId ?? "latest"}:${run.id}`} run={run} follow={!selected} />)}
      {!visibleRuns?.length && <p>{selected ? "No log lines were retained for this cycle." : active && batch.status === "running" ? "Cycle reserved. Waiting for the Builder to start…" : "No cycle output yet."}</p>}
      {visibleReport && <details><summary>{selected ? "Cycle report — unverified" : "Last cycle report — unverified"}</summary><pre>{visibleReport}</pre></details>}
    </>}
    {skipped > 0 && <p>{skipped === 1 ? "One older unresolved build is" : `${skipped} older unresolved builds are`} skipped for repository conflict checks. They remain in <strong>Active runs</strong>.</p>}
  </section>
}
