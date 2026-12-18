import SignClient from "@walletconnect/sign-client"
import { isAddress, SEPOLIA, SEPOLIA_CAIP, SEPOLIA_HEX, type Config, type Wallet } from "./payment"

const SEND = "eth_sendTransaction"
const EVENTS = ["accountsChanged", "chainChanged"]

export async function initializeWallet(config: Config, onChange: () => void) {
  const client = await SignClient.init({
    projectId: config.projectId,
    customStoragePrefix: "spec-sepolia-checkout",
    logger: "silent",
    telemetryEnabled: false,
    metadata: {
      name: "Spec Sepolia test checkout",
      description: "Send native Sepolia test ETH to a test merchant",
      url: window.location.origin,
      icons: [],
    },
  })
  return sessionWallet(client, onChange)
}

export function sessionWallet(client: SignClient, onChange: () => void) {
  let topic: string | null = null
  let onSepolia = false
  let selectedAccount: unknown = undefined

  function session() {
    if (!topic) return null
    try {
      const current = client.session.get(topic)
      return current.expiry * 1000 > Date.now() ? current : null
    } catch { return null }
  }

  function allowedAccounts() {
    const namespaces = session()?.namespaces ?? {}
    return [namespaces.eip155, namespaces[SEPOLIA_CAIP]].flatMap((namespace) =>
      namespace?.methods.includes(SEND) ? namespace.accounts.flatMap((account) => {
        const address = account.startsWith(`${SEPOLIA_CAIP}:`) ? account.slice(SEPOLIA_CAIP.length + 1) : null
        return isAddress(address) ? [address] : []
      }) : [],
    )
  }

  function accounts() {
    const allowed = allowedAccounts()
    const selected = selectedAccount
    if (selected === undefined) return allowed.slice(0, 1)
    return isAddress(selected) ? allowed.filter((account) => account.toLowerCase() === selected.toLowerCase()).slice(0, 1) : []
  }

  function clear(endedTopic: string) {
    if (endedTopic !== topic) return
    topic = null
    onSepolia = false
    selectedAccount = undefined
    onChange()
  }

  client.on("session_delete", ({ topic }) => clear(topic))
  client.on("session_expire", ({ topic }) => clear(topic))
  client.on("session_update", (event) => { if (event.topic === topic) onChange() })
  client.on("session_event", (event) => {
    if (event.topic !== topic) return
    const { chainId, event: { name, data } } = event.params
    if (name === "chainChanged") {
      onSepolia = data === SEPOLIA || data === String(SEPOLIA) || data === SEPOLIA_CAIP ||
        (typeof data === "string" && data.toLowerCase() === SEPOLIA_HEX)
      onChange()
    } else if (name === "accountsChanged" && chainId === SEPOLIA_CAIP) {
      selectedAccount = Array.isArray(data) ? data[0] ?? null : null
      if (typeof selectedAccount === "string" && selectedAccount.startsWith(`${SEPOLIA_CAIP}:`)) {
        selectedAccount = selectedAccount.slice(SEPOLIA_CAIP.length + 1)
      }
      onChange()
    }
  })

  const wallet: Wallet = {
    read: async (method) => {
      if (method === "eth_chainId") return session() && onSepolia ? SEPOLIA_HEX : null
      if (method === "eth_accounts") return accounts()
      throw new Error("Unsupported wallet read")
    },
    send: async (tx) => {
      const current = session()
      if (!current || !onSepolia || !accounts().some((account) => account.toLowerCase() === tx.from.toLowerCase())) {
        throw new Error("Wallet session changed")
      }
      // Always specify the CAIP-2 chain in the WalletConnect envelope; there is no RPC fallback.
      return client.request({ topic: current.topic, chainId: SEPOLIA_CAIP, request: { method: SEND, params: [tx] } })
    },
  }

  return {
    wallet,
    connected: () => session() !== null,
    async connect(showUri: (uri: string) => void) {
      const pending = await client.connect({ requiredNamespaces: {
        eip155: { chains: [SEPOLIA_CAIP], methods: [SEND], events: EVENTS },
      } })
      if (pending.uri) showUri(pending.uri)
      const approved = await pending.approval()
      topic = approved.topic
      onSepolia = true // The approved session is for Sepolia only; wallet events can override this.
      selectedAccount = undefined
      if (allowedAccounts().length === 0) {
        clear(approved.topic)
        await client.disconnect({ topic: approved.topic, reason: { code: 6000, message: "No Sepolia account approved" } })
        throw new Error("No Sepolia account approved")
      }
    },
    async disconnect() {
      const current = session()
      if (!current) return
      clear(current.topic)
      await client.disconnect({ topic: current.topic, reason: { code: 6000, message: "User disconnected" } })
    },
  }
}

export type Provider = Awaited<ReturnType<typeof initializeWallet>>
