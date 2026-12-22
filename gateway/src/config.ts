import { type Backend } from "./backend"

export type GatewayConfig = Backend & {
  port: number
  path: string
  origin: string
  gatewayToken: string
  workspace: string
  sessionMs: number
  tls: { cert: string | ReturnType<typeof Bun.file>; key: string | ReturnType<typeof Bun.file> }
}

export function loadConfig(env: Record<string, string | undefined>): GatewayConfig {
  const required = (key: string) => {
    const value = env[key]
    if (!value?.trim()) throw new Error(`Set ${key}.`)
    return value
  }
  const number = (key: string, fallback: number, min: number, max: number) => {
    const value = env[key] ?? String(fallback)
    if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) throw new Error(`Invalid ${key}.`)
    return Number(value)
  }
  const port = number("WSG_PORT", 4790, 1, 65535)
  const backendPort = number("WSG_BACKEND_PORT", 4780, 1, 65535)
  if (port === backendPort) throw new Error("Gateway and backend ports must differ.")
  const path = env.WSG_PATH ?? "/spec"
  if (path.length > 256 || !/^\/(?:[\w-]+(?:\/[\w-]+)*)?$/.test(path)) throw new Error("Invalid WSG_PATH.")
  const origin = required("WSG_ORIGIN")
  if (!/^chrome-extension:\/\/[a-p]{32}$/.test(origin)) {
    throw new Error("WSG_ORIGIN must be an exact chrome-extension:// origin with no trailing slash.")
  }
  const gatewayToken = required("WSG_TOKEN")
  const backendToken = required("WSG_BACKEND_TOKEN")
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(gatewayToken)) throw new Error("WSG_TOKEN must be 32–128 base64url characters.")
  if (!/^[a-f0-9]{64}$/.test(backendToken)) throw new Error("WSG_BACKEND_TOKEN must be the 64-character Rust API token.")
  if (gatewayToken === backendToken) throw new Error("Use separate gateway and backend tokens.")
  const workspace = required("WSG_WORKSPACE_ID")
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(workspace)) throw new Error("Invalid WSG_WORKSPACE_ID.")
  const sessionMs = number("WSG_SESSION_SECONDS", 1800, 1, 28_800) * 1000
  const cert = Bun.file(required("WSG_TLS_CERT"))
  const key = Bun.file(required("WSG_TLS_KEY"))
  return { port, backendPort, path, origin, gatewayToken, backendToken, workspace, sessionMs, tls: { cert, key } }
}
