import { useEffect, useState, useSyncExternalStore } from "react"
import { App } from "./app"
import { GatewayClient } from "./gateway-client"
import { gatewayAddress } from "./gateway-protocol"
import { GatewaySettings } from "./gateway-settings"
import { observeReadResume } from "./resume-reads"

const KEY = "spec-gateway-address"
const empty = { phase: "disconnected", message: "Disconnected" } as const
const noSubscribe = () => () => undefined

function loadAddress(): GatewayClient | null {
  try {
    const stored = localStorage.getItem(KEY)
    return stored ? new GatewayClient(stored) : null
  } catch { return null }
}

export function GatewayWorkspace() {
  const [client, setClient] = useState(loadAddress)
  const [session, setSession] = useState(false)
  const status = useSyncExternalStore(client?.subscribe ?? noSubscribe, client?.snapshot ?? (() => empty))
  const online = status.phase === "connected"
  const connecting = ["connecting", "authenticating", "reconnecting"].includes(status.phase)

  useEffect(() => {
    if (!client) return
    const stop = observeReadResume(window, client.checkHealth)
    // Close sockets on unload, without issuing cancellation or retaining credentials.
    const unload = () => { client.disconnect(); setSession(false); setClient(new GatewayClient(client.address)) }
    window.addEventListener("pagehide", unload)
    return () => { stop(); window.removeEventListener("pagehide", unload); client.disconnect() }
  }, [client])

  function renderSettings(canReset: () => boolean) {
    function reset() {
      client?.disconnect()
      setSession(false)
    }
    return <GatewaySettings key={client?.address ?? ""} address={client?.address ?? ""} status={status.message} online={online} connecting={connecting} session={session}
      save={(value) => {
        const address = value ? gatewayAddress(value) : ""
        if (address === (client?.address ?? "")) return
        if (!canReset()) throw new Error("Gateway address was not changed.")
        const next = address ? new GatewayClient(address) : null
        try { if (address) localStorage.setItem(KEY, address); else localStorage.removeItem(KEY) } catch { throw new Error("Could not store the gateway address. Check browser storage settings.") }
        reset()
        setClient(next)
      }}
      test={(token) => client?.authenticate(token)}
      disconnect={() => {
        if (!canReset()) throw new Error("Workspace remains connected.")
        reset()
        if (client) setClient(new GatewayClient(client.address))
      }}
      open={!session ? () => setSession(true) : undefined} />
  }

  if (client && session) return <App gateway={{ request: client.request, online, status: status.message, settings: renderSettings }} />
  return <main className="settings-page"><div className="settings-content">
    <h1>Spec for Chrome</h1>
    {renderSettings(() => true)}
  </div></main>
}
