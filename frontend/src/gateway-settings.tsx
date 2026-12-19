import { useId, useState } from "react"
import { gatewayAddress } from "./gateway-protocol"

type Props = {
  address: string; status: string; connecting: boolean; online: boolean; session: boolean
  save: (address: string) => void; test: (token: string) => void; disconnect: () => void; open?: () => void
}

export function GatewaySettings({ address, status, connecting, online, session, save, test, disconnect, open }: Props) {
  const id = useId()
  const [draft, setDraft] = useState(address)
  const [token, setToken] = useState("")
  const [error, setError] = useState("")
  const changed = draft !== address

  function attempt(action: () => void) {
    setError("")
    try { action() } catch (error) { setError(error instanceof Error ? error.message : "Could not update gateway settings.") }
  }

  return <section aria-labelledby={`${id}-heading`}>
    <h2 id={`${id}-heading`}>WebSocket Gateway</h2>
    <p>Use only a gateway you trust with your workspace data. SSH keys stay on the backend.</p>
    <form autoComplete="off" onSubmit={(event) => {
      event.preventDefault()
      attempt(() => { const next = gatewayAddress(draft); save(next); setDraft(next); setToken("") })
    }}>
      <div className="settings-field"><label htmlFor={`${id}-address`}>Gateway address</label>
        <input id={`${id}-address`} value={draft} placeholder="wss://gateway.example.com/spec" onChange={(event) => { setDraft(event.target.value); setToken(""); setError("") }} />
      </div>
      <div className="settings-actions"><button type="submit" disabled={!changed}>Save gateway address</button>
        <button type="button" disabled={!address && !draft} onClick={() => attempt(() => { save(""); setDraft(""); setToken("") })}>Clear address</button></div>
    </form>
    <p role="status">{address ? status : "Not configured"}</p>
    <form autoComplete="off" onSubmit={(event) => {
      event.preventDefault()
      attempt(() => { if (!online) { test(token); setToken("") } })
    }}>
      {!session && !online && <div className="settings-field"><label htmlFor={`${id}-token`}>Gateway access token</label>
        <input id={`${id}-token`} type="password" autoComplete="off" spellCheck={false} disabled={!address || changed || connecting} value={token} onChange={(event) => setToken(event.target.value)} />
        <small>Save the address first, then enter a token issued for that gateway. The token is not saved.</small></div>}
      <div className="settings-actions"><button type="submit" disabled={!address || changed || connecting || online || session || !token.trim()}>Test connection</button>
        <button type="button" disabled={!connecting && !online && !session} onClick={() => attempt(() => { disconnect(); setToken("") })}>Disconnect</button>
        {open && <button type="button" className="primary" disabled={!online || changed} onClick={open}>Open workspace</button>}</div>
    </form>
    {error && <p role="alert" className="error">{error}</p>}
  </section>
}
