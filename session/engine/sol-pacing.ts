// Return the wait without reserving a future slot. Concurrent waiters must
// check again when they wake; cancellation while waiting spends no budget.
export function solPacer(tpm: number, rpm: number) {
  if (![tpm, rpm].every((n) => Number.isSafeInteger(n) && n > 0))
    throw new Error("SPEC_SOL_TPM and SPEC_SOL_RPM must be positive integers")
  let window: { at: number; tokens: number }[] = []
  let next = 0
  return (now: number, tokens: number) => {
    if (!Number.isSafeInteger(tokens) || tokens <= 0 || tokens > tpm)
      throw new Error(`Sol request needs an estimated ${tokens} tokens; local TPM budget is ${tpm}. Reduce input or requested output.`)
    window = window.filter(({ at }) => at + 60_000 > now)
    let total = window.reduce((sum, entry) => sum + entry.tokens, tokens)
    let ready = next
    for (const entry of window) {
      if (total <= tpm) break
      total -= entry.tokens
      ready = Math.max(ready, entry.at + 60_000)
    }
    if (ready > now) return Math.ceil(ready - now)
    window.push({ at: now, tokens })
    next = now + Math.ceil(60_000 / rpm)
    return 0
  }
}

export function estimateSol(bodyText: string, body: unknown, outputLimit: number | undefined) {
  const fields = body as Record<string, unknown>
  const output = fields.max_output_tokens ?? fields.max_completion_tokens ?? fields.max_tokens ?? outputLimit ?? 16384
  return Math.ceil(Buffer.byteLength(bodyText) / 3) + Number(output)
}

let pacer: ReturnType<typeof solPacer> | undefined
export function reserveSol(tokens: number) {
  pacer ??= solPacer(Number(process.env.SPEC_SOL_TPM ?? 187_500), Number(process.env.SPEC_SOL_RPM ?? 187))
  return pacer(performance.now(), tokens)
}
