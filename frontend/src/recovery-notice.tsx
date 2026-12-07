import type { Output } from "./tabs"
import { highlightLog } from "./highlighting"

type RecoveryOutput = Pick<Output, "status" | "recoverable"> & Partial<Pick<Output, "output" | "stage">>

// This is a log diagnostic only, never authoritative run status or permission to
// retry. Match the runner's final summary, not arbitrary error prose or examples.
function deadlineRole(output: RecoveryOutput): string | null {
  if (!output.output?.includes("Run deadline exceeded") || (output.status === "completed" && !output.recoverable)) return null
  let fence = ""
  for (const raw of highlightLog(output.output).map(token => token.text).join("").split("\n")) {
    const line = raw.replace(/\r$/, "")
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      if (delimiter && delimiter[1][0] === fence[0] && delimiter[1].length >= fence.length && !delimiter[2].trim()) fence = ""
      continue
    }
    if (delimiter) { fence = delimiter[1]; continue }
    const summary = /^\[runner ses_[A-Za-z0-9_-]+\] "(Builder|Integrator) outcome=aborted reportedTokens=[0-9]+ usage=unresolved error=Run deadline exceeded"$/.exec(line)
    if (summary && (!output.stage || output.stage === summary[1].toLowerCase())) return summary[1]
  }
  return null
}

export function RecoveryNotice({ output }: { output: RecoveryOutput }) {
  const role = deadlineRole(output)
  return <>
    {role && <section className="hint" role="status" aria-label="Runner deadline diagnostic">
      <p>{role} runner reports an execution-deadline abort. This is a runner-policy timeout, not an SSH broken-pipe diagnosis. The outer supervisor's keep-alive does not disable the inner runner's deadline.</p>
      {output.recoverable && <p>Remote completion is still unconfirmed. Load nohup output to check the final run status; reconnecting alone cannot resume an aborted runner.</p>}
      <p>Before any explicitly authorized new attempt, ask the execution-host owner to review <code>runTimeoutMs</code> in the trusted runtime <code>Agent.md</code>. Inspect partial edits and retained session claims first. Loading output does not retry execution or change that policy.</p>
      <p>Token usage is unresolved: the reported count is incomplete usage, not a token-limit error or a final billing total.</p>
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
