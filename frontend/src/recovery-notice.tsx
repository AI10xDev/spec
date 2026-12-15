import type { Output } from "./tabs"
import { normalizeTerminal } from "./terminal"

type RecoveryOutput = Pick<Output, "status" | "recoverable"> & Partial<Pick<Output, "output" | "stage" | "transportUnavailable">>

// This is a log diagnostic only, never authoritative run status or permission to
// retry. Match the runner's final summary, not arbitrary error prose or examples.
function runnerAbort(output: RecoveryOutput) {
  if (!output.output || (output.status === "completed" && !output.recoverable) ||
    (!output.output.includes("Run deadline exceeded") && !output.output.includes("Session rollover"))) return null
  let fence = ""
  for (const raw of normalizeTerminal(output.output).split("\n")) {
    const line = raw.replace(/\r$/, "")
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      if (delimiter && delimiter[1][0] === fence[0] && delimiter[1].length >= fence.length && !delimiter[2].trim()) fence = ""
      continue
    }
    if (delimiter) { fence = delimiter[1]; continue }
    const summary = /^\[runner ses_[A-Za-z0-9_-]+\] "(Builder|Integrator) outcome=aborted reportedTokens=[0-9]+ usage=unresolved error=(Run deadline exceeded|Session rollover depth limit reached \(([0-9]+); (token-budget|context-limit)\)|Session rollover stalled after 2 replacements without reported checklist progress)"$/.exec(line)
    if (summary && (!output.stage || output.stage === summary[1].toLowerCase()))
      return { role: summary[1], reason: summary[4], depth: summary[3], stalled: summary[2].startsWith("Session rollover stalled") }
  }
  return null
}

function integratorFailureHint(log: string) {
  // Only summarize the last runner line. Never elevate free-form provider text
  // (which can include request data) into the diagnostic or use it for retry.
  const visible = normalizeTerminal(log).trimEnd()
  const line = visible.slice(visible.lastIndexOf("\n") + 1)
  const prefix = "[spec-supervisor] Integrator (azure/gpt-6.2-sol) failed: "
  if (line.startsWith(prefix) && line.length <= 8192) {
    try {
      const error = JSON.parse(line.slice(prefix.length))
      if (typeof error?.message === "string") {
        const code = error.message.split(":", 1)[0]
        if (code === "rate_limit_exceeded") return "The run log reports a failed azure/gpt-6.2-sol request: rate_limit_exceeded. Check deployment quota and retry timing before considering another attempt."
        if (code === "context_length_exceeded") return "The run log reports a failed azure/gpt-6.2-sol request: context_length_exceeded. Reduce the request context before another attempt."
        if (error.message === "OpenAI Responses stream error") return "The run log reports that the azure/gpt-6.2-sol response stream failed without a provider error code or further detail. Check the Azure deployment diagnostics for this run."
      }
    } catch { /* Incomplete output is not a provider diagnosis. */ }
  }
  return "The Integrator failed. Exit status 1 does not identify the cause. Check the final runner summary in Output & logs to see whether a model request failed."
}

export function RecoveryNotice({ output }: { output: RecoveryOutput }) {
  const abort = runnerAbort(output)
  return <>
    {abort && !abort.reason && !abort.stalled && <section className="hint" role="status" aria-label="Runner deadline diagnostic">
      <p>{abort.role} runner reports an execution-deadline abort. This is a runner-policy timeout, not an SSH broken-pipe diagnosis. The outer supervisor's keep-alive does not disable the inner runner's deadline.</p>
      {output.recoverable && <p>Remote completion is still unconfirmed. Load nohup output to check the final run status; reconnecting alone cannot resume an aborted runner.</p>}
      <p>Before any explicitly authorized new attempt, ask the execution-host owner to review <code>runTimeoutMs</code> in the trusted runtime <code>Agent.md</code>. Inspect partial edits and retained session claims first. Loading output does not retry execution or change that policy.</p>
      <p>Token usage is unresolved: the reported count is incomplete usage, not a token-limit error or a final billing total.</p>
    </section>}
    {abort?.reason && <section className="hint" role="status" aria-label="Runner rollover diagnostic">
      <p>{abort.role} reached the session rollover limit after {abort.depth} {abort.depth === "1" ? "successor" : "successors"} ({abort.reason === "token-budget" ? "per-session token budget" : "context limit"}). This limit is separate from the number of Performance cycles.</p>
      <p>Inspect the output and any retained work, then narrow the scope before approving another run. Loading the log does not retry the run; usage reported on abort is incomplete.</p>
    </section>}
    {abort?.stalled && <section className="hint" aria-label="Runner rollover diagnostic">
      <p>{abort.role} stopped because two replacements reported no further checklist progress. The runner did not open another session or record completion.</p>
      <p>Review any partial work and narrow the remaining request before authorizing another run. The Supervisor's advisory status is separate.</p>
    </section>}
    {!abort && output.stage === "integrator" && output.status === "failed (exit status: 1)" && output.recoverable === false && !output.transportUnavailable &&
      <section className="hint" aria-label="Integrator failure guidance">
        <p>{integratorFailureHint(output.output ?? "")}</p>
        <p>Inspect any partial edits before starting another attempt. Loading nohup output reads the log without retrying the run.</p>
      </section>}
    <SshRecoveryNotice output={output} />
  </>
}

function SshRecoveryNotice({ output }: { output: RecoveryOutput }) {
  if (!/\b(?:exit status:|status) 255\b/.test(output.status)) return null
  if (output.recoverable) return <p className="hint">Exit 255 does not confirm that the remote build failed. The SSH connection or log recovery may have failed; remote completion is still unconfirmed. Check SSH connectivity, authentication, and host-key verification, then retry loading the output. Do not rerun the build to recover its log.</p>
  if (output.status === "failed (exit status: 255)") return <p className="hint">The remote run recorded exit 255. This is a confirmed run failure, not a failed log download. Review the loaded output for the underlying command error.</p>
  return null
}
