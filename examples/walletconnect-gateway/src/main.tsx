import { useEffect, useRef, useState, type FormEvent } from "react"
import { createRoot } from "react-dom/client"
import QRCode from "qrcode"
import { canSubmit, checkout, FAUCET_URL, jsonRpc, parseWei, readConfig, readWallet, SEPOLIA, type Config, type State } from "./payment"
import type { Provider } from "./wallet"
import "./style.css"

const status = {
  ready: "Review the network, sender, recipient and amount before paying.",
  signing: "Checking Sepolia and your wallet. Review the payment in your wallet when prompted.",
  rejected: "The wallet rejected the request. No payment was confirmed.",
  "wallet-changed": "Payment was not requested. Check your wallet’s account and network and that the configured RPC serves Sepolia.",
  "unknown-send": "The wallet did not return a usable transaction hash. A payment may have been broadcast. Check your wallet history on Sepolia before attempting another payment.",
  submitted: "Submitted. A transaction hash is not proof of payment; waiting for a matching successful Sepolia receipt.",
  confirmed: "Confirmed on Sepolia: the successful receipt matches the displayed payment.",
  reverted: "Reverted on Sepolia. Payment was not confirmed; gas may have been spent.",
  mismatch: "Verification mismatch. The payment was not confirmed. Check the transaction and RPC before attempting another payment.",
}

function Gateway({ config }: { config: Config }) {
  const [state, setState] = useState<State>({ kind: "ready" })
  const [controller] = useState(() => checkout(config, jsonRpc(config.rpcUrl), setState))
  const [amount, setAmount] = useState("0.001")
  const [snapshot, setSnapshot] = useState<(Awaited<ReturnType<typeof readWallet>> & { revision: number }) | null>(null)
  const [busy, setBusy] = useState(false)
  const operation = useRef(false)
  const [notice, setNotice] = useState("")
  const [qr, setQr] = useState("")
  const [checkNote, setCheckNote] = useState("")
  const [checking, setChecking] = useState(false)
  const revision = useRef(0)
  const provider = useRef<Provider>(null)

  async function refresh() {
    const current = ++revision.current
    setSnapshot(null)
    if (!provider.current?.connected()) return
    try {
      const next = await readWallet(provider.current.wallet.read)
      if (revision.current === current) setSnapshot({ ...next, revision: current })
    } catch {
      if (revision.current === current) setNotice("Could not read your wallet. Reconnect before paying.")
    }
  }

  async function connect() {
    if (operation.current) return
    operation.current = true
    setBusy(true)
    setNotice("")
    let pairing = true
    const showQr = async (uri: string) => {
      try {
        const image = await QRCode.toDataURL(uri, { width: 300, errorCorrectionLevel: "M" })
        if (pairing) setQr(image)
      } catch { if (pairing) setNotice("Could not render the pairing QR code. Reload to try again.") }
    }
    try {
      if (!provider.current) {
        const { initializeWallet } = await import("./wallet")
        provider.current = await initializeWallet(config, () => {
          if (!provider.current?.connected()) setNotice("Wallet disconnected.")
          void refresh()
        })
      }
      const client = provider.current
      if (!client.connected()) await client.connect((uri) => { void showQr(uri) })
      await refresh()
    } catch {
      setNotice("Could not pair a Sepolia-compatible wallet. Check your project ID and try again.")
    } finally {
      pairing = false
      setQr("")
      operation.current = false
      setBusy(false)
    }
  }

  async function disconnect() {
    if (operation.current || !provider.current?.connected()) return
    operation.current = true
    ++revision.current
    setSnapshot(null)
    setBusy(true)
    setNotice("")
    try { await provider.current.disconnect() }
    catch { setNotice("Could not disconnect. End the session from your wallet before reconnecting.") }
    finally { operation.current = false; setBusy(false) }
  }

  useEffect(() => {
    if (state.kind !== "submitted") return
    let active = true
    let timer: number | undefined
    let checks = 0
    async function poll() {
      const result = await controller.check()
      if (!active || result === "done") return
      if (++checks < 20) timer = window.setTimeout(poll, 3_000)
      else setCheckNote("Automatic checking paused. Use Check receipt to try again; do not resend.")
    }
    void poll()
    return () => { active = false; window.clearTimeout(timer) }
  }, [controller, state.kind])

  async function checkAgain() {
    setChecking(true)
    const result = await controller.check()
    setChecking(false)
    if (result !== "done") setCheckNote(result === "unavailable" ? "Sepolia RPC is unavailable. Try checking again later." : "Still waiting for a verifiable Sepolia receipt.")
  }

  const wei = parseWei(amount)
  const editable = canSubmit(state)
  const payable = editable && !busy && snapshot?.sepolia && snapshot.from && wei !== null
  function submit(event: FormEvent) {
    event.preventDefault()
    if (!payable || !provider.current || !snapshot?.from || wei === null) return
    setNotice("")
    void controller.submit(provider.current.wallet, snapshot.from, wei, () => Boolean(provider.current?.connected()) && revision.current === snapshot.revision)
  }

  return <>
    <form onSubmit={submit}>
      <dl>
        <dt>Network</dt><dd>Ethereum Sepolia ({SEPOLIA})</dd>
        <dt>Merchant</dt><dd><code>{config.merchant}</code></dd>
        <dt>Sender</dt><dd><code>{"payment" in state ? state.payment.from : snapshot?.from ?? "Not connected"}</code></dd>
      </dl>
      <label htmlFor="amount">Amount (Sepolia ETH)</label>
      <input id="amount" inputMode="decimal" maxLength={20} value={amount} onChange={(event) => setAmount(event.target.value)} disabled={!editable} aria-describedby="amount-hint" />
      <p id="amount-hint">{wei === null ? "Enter a positive amount up to 1 ETH, with at most 18 decimal places." : <>{wei.toString()} wei</>}</p>
      <div className="actions">
        {provider.current?.connected()
          ? <button type="button" disabled={busy || state.kind === "signing"} onClick={disconnect}>Disconnect wallet</button>
          : <button type="button" disabled={busy || state.kind === "signing"} onClick={connect}>{busy ? "Pairing…" : "Connect wallet"}</button>}
        <button type="submit" disabled={!payable}>Pay with WalletConnect</button>
      </div>
    </form>
    {qr && <figure><img src={qr} alt="WalletConnect pairing QR code" width="300" height="300" /><figcaption>Scan in a Sepolia-compatible wallet. Never share this code.</figcaption></figure>}
    <div role="status">
      {notice && <p>{notice}</p>}
      {snapshot && !snapshot.sepolia && <p>Wrong network: switch your wallet to Ethereum Sepolia.</p>}
      {snapshot?.sepolia && !snapshot.from && <p>No account is available. Select a Sepolia account in your wallet.</p>}
      <p>{status[state.kind]}</p>
      {"hash" in state && <p>Transaction: <a href={`https://sepolia.etherscan.io/tx/${state.hash}`} target="_blank" rel="noreferrer"><code>{state.hash}</code></a></p>}
      {state.kind === "submitted" && checkNote && <p>{checkNote}</p>}
    </div>
    {state.kind === "submitted" && <button type="button" disabled={checking} onClick={checkAgain}>Check receipt</button>}
  </>
}

const config = readConfig(import.meta.env)
createRoot(document.getElementById("root")!).render(<main>
  <h1>WalletConnect test checkout</h1>
  <p>Sepolia test ETH only. Do not use mainnet funds.</p>
  <p><a href={FAUCET_URL} target="_blank" rel="noreferrer">Get Sepolia test ETH from a faucet</a> for a disposable test wallet.</p>
  {config ? <Gateway config={config} /> : <p role="alert">Payment disabled. Configure a WalletConnect project ID, Sepolia merchant address and browser-accessible HTTPS RPC URL in <code>.env.local</code>.</p>}
</main>)
