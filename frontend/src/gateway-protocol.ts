export const GATEWAY_PROTOCOL = "spec.gateway.v1"
export const MAX_FRAME = 16 * 1024 * 1024
export const MAX_PENDING = 16

export function gatewayAddress(value: string): string {
  const input = value.trim()
  if (input.length > 2048 || !/^wss:\/\/[^/\\\s?#]/i.test(input) || /[\\\s?#]/.test(input)) {
    throw new Error("Enter a wss:// gateway URL without spaces, a query or a fragment.")
  }
  const url = new URL(input)
  if (url.username || url.password || input.slice(6).split("/")[0].includes("@")) {
    throw new Error("Do not include credentials in the gateway address.")
  }
  return url.href
}

// Only the existing JSON Spec API operations, never arbitrary HTTP or TCP targets.
const methods: Record<string, readonly RegExp[]> = {
  GET: [/^\/(config|files|runs|queued-builds|repository|optimize|feature-review|research|computeruse(?:\/file)?|settings(?:\/(?:research|storage))?)$/, /^\/files\/[^/]+(?:\/run(?:\/log)?|\/retained-runs(?:\/[^/]+\/log)?)?$/, /^\/runs\/[^/]+$/, /^\/maintenance\/(?:sessions|recursive\/[^/]+\/cycles\/[^/]+)$/],
  PUT: [/^\/(settings(?:\/(?:research|storage))?|files\/[^/]+|maintenance\/sessions)$/],
  DELETE: [/^\/(settings(?:\/(?:research|storage))?|runs\/[^/]+\/queued-build)$/],
  POST: [/^\/(runs|isolated-runs|chat|completions|analytics|realtime(?:\/azure)?|research|feature-review|memory\/graphql|optimize|repository\/save|settings\/storage\/upload)$/, /^\/computeruse\/(push|pull|run|runs\/[^/]+\/cancel)$/, /^\/runs\/[^/]+\/(cancel|continue|approve|handoff\/pause|queued-build)$/, /^\/maintenance\/(tick|proposal|review|reconcile|recover-reservation|recursive\/(draft|approve|feedback|cancel))$/],
}

export function supportedOperation(method: string, target: string): boolean {
  if (target.length > 4096 || /[\\#\x00-\x20\x7f]/.test(target)) return false
  const [path] = target.split("?")
  try {
    if (path.split("/").some(segment => {
      const decoded = decodeURIComponent(segment)
      return decoded === "." || decoded === ".." || /[/\\\x00-\x1f\x7f]/.test(decoded)
    })) return false
  } catch { return false }
  return Object.hasOwn(methods, method) && methods[method].some(pattern => pattern.test(path))
}

export function frameSize(text: string): number {
  return text.length > MAX_FRAME ? text.length : new TextEncoder().encode(text).length
}
