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
const tokenBudget = () => Number(process.env.SPEC_SOL_TPM ?? 187_500)

export function prepareSol(bodyText: string, body: unknown, outputLimit: number | undefined, url: string, tpm = tokenBudget()) {
  const tokens = estimateSol(bodyText, body, outputLimit)
  if (tokens <= tpm) return { bodyText, tokens }

  const fields = JSON.parse(bodyText)
  const key = ["max_output_tokens", "max_completion_tokens", "max_tokens"].find((k) => fields[k] != null)
    ?? (new URL(url).pathname.endsWith("/responses") ? "max_output_tokens" : "max_completion_tokens")
  const output = fields[key] ?? outputLimit ?? 16384
  // Include the output field's wire cost even when the original used a model default.
  const encode = (limit: number) => JSON.stringify({ ...fields, [key]: limit })
  let bytes = Buffer.byteLength(encode(output))
  const minimum = Math.min(output, 1024)
  if (Number.isSafeInteger(output) && output > 0 && bytes > (tpm - minimum) * 3) {
    // Only retire outputs already followed by another model turn. Keep the
    // latest results, tool call IDs and all non-tool context on the wire.
    const items = fields.messages ?? fields.input
    if (Array.isArray(items)) {
      let boundary = items.length - 1
      while (boundary >= 0 && items[boundary]?.role !== "assistant" && items[boundary]?.type !== "function_call") boundary--
      const omitted = "[Earlier tool output omitted to fit Sol token budget.]"
      for (let i = 0; i < boundary && bytes > (tpm - minimum) * 3; i++) {
        const item = items[i]
        const field = item?.role === "tool" ? "content" : item?.type === "function_call_output" ? "output" : undefined
        if (!field || typeof item[field] !== "string") continue
        const saved = Buffer.byteLength(JSON.stringify(item[field])) - Buffer.byteLength(JSON.stringify(omitted))
        if (saved <= 0) continue
        item[field] = omitted
        bytes -= saved
      }
    }
  }
  const available = tpm - Math.ceil(bytes / 3)
  if (!Number.isSafeInteger(output) || !Number.isSafeInteger(available) || available < minimum)
    return { bodyText, tokens } // The pacer will reject it without spending budget.
  const limit = Math.min(output, available)
  bodyText = encode(limit)
  return { bodyText, tokens: Math.ceil(Buffer.byteLength(bodyText) / 3) + limit }
}

export function reserveSol(tokens: number) {
  pacer ??= solPacer(tokenBudget(), Number(process.env.SPEC_SOL_RPM ?? 187))
  return pacer(performance.now(), tokens)
}
