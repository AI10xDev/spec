export const SEPOLIA = 11155111
export const SEPOLIA_HEX = "0xaa36a7"
export const SEPOLIA_CAIP = `eip155:${SEPOLIA}`
export const FAUCET_URL = "https://sepolia-faucet.pk910.de/"

type Address = `0x${string}`
type Hash = `0x${string}`
type Rpc = (method: string, params?: unknown[]) => Promise<unknown>
export type Config = { projectId: string; merchant: Address; rpcUrl: string }
export type Wallet = { read: Rpc; send: (tx: Transaction) => Promise<unknown> }
export type Transaction = { from: Address; to: Address; value: string; chainId: string }
export type Payment = { from: Address; to: Address; wei: bigint }
export type State =
  | { kind: "ready" | "signing" | "rejected" | "wallet-changed" | "unknown-send" }
  | { kind: "submitted" | "confirmed" | "reverted" | "mismatch"; hash: Hash; payment: Payment }

export const isAddress = (v: unknown): v is Address => typeof v === "string" && v.length === 42 && /^0x[0-9a-f]{40}$/i.test(v)
const isHash = (v: unknown): v is Hash => typeof v === "string" && v.length === 66 && /^0x[0-9a-f]{64}$/i.test(v)
const normalize = (v: unknown) => typeof v === "string" ? v.toLowerCase() : ""
const record = (v: unknown): Record<string, unknown> => typeof v === "object" && v !== null ? v as Record<string, unknown> : {}
const quantity = (v: unknown) => typeof v === "string" && /^0x(?:0|[1-9a-f][0-9a-f]*)$(?!\s)/i.test(v) ? BigInt(v) : null
const MAX_WEI = 10n ** 18n // Deliberately cap this disposable test checkout at 1 ETH.

export function readConfig(env: Record<string, unknown>): Config | null {
  const projectId = env.VITE_WALLETCONNECT_PROJECT_ID
  const merchant = env.VITE_SEPOLIA_MERCHANT_ADDRESS
  const rpcUrl = env.VITE_SEPOLIA_RPC_URL
  if (typeof projectId !== "string" || projectId.length !== 32 || !/^[a-f0-9]{32}$/i.test(projectId) || /^0+$/.test(projectId)) return null
  if (!isAddress(merchant) || /^0x0+$/i.test(merchant) || typeof rpcUrl !== "string") return null
  try {
    const url = new URL(rpcUrl)
    if (url.protocol !== "https:" || url.username || url.password || url.hash) return null
    return { projectId, merchant, rpcUrl: url.href }
  } catch { return null }
}

export function parseWei(amount: string): bigint | null {
  if (!/^(?:0|1)(?:\.[0-9]{1,18})?$(?!\s)/.test(amount)) return null
  const [whole, fraction = ""] = amount.split(".")
  const wei = BigInt(whole) * MAX_WEI + BigInt(fraction.padEnd(18, "0"))
  return wei > 0n && wei <= MAX_WEI ? wei : null
}

export async function readWallet(read: Rpc): Promise<{ from: Address | null; sepolia: boolean }> {
  const [chain, accounts] = await Promise.all([read("eth_chainId"), read("eth_accounts")])
  const account: unknown = Array.isArray(accounts) ? accounts[0] : null
  return { from: isAddress(account) ? account : null, sepolia: quantity(chain) === BigInt(SEPOLIA) }
}

export function jsonRpc(url: string): Rpc {
  let id = 0
  return async (method, params = []) => {
    const requestId = ++id
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
      signal: AbortSignal.timeout(8_000),
      body: JSON.stringify({ jsonrpc: "2.0", method, params, id: requestId }),
    })
    if (!response.ok) throw new Error("RPC unavailable")
    const result = record(await response.json())
    if (result.id !== requestId || result.jsonrpc !== "2.0" || result.error || !("result" in result)) throw new Error("Invalid RPC reply")
    return result.result
  }
}

async function verify(rpc: Rpc, hash: Hash, payment: Payment): Promise<State["kind"]> {
  if (quantity(await rpc("eth_chainId")) !== BigInt(SEPOLIA)) return "mismatch"
  const raw = await rpc("eth_getTransactionReceipt", [hash])
  if (raw === null) return "submitted"
  const receipt = record(raw)
  if (normalize(receipt.transactionHash) !== normalize(hash) || !isHash(receipt.blockHash) || quantity(receipt.blockNumber) === null) return "mismatch"
  const status = quantity(receipt.status)
  if (status === 0n) return "reverted"
  if (status !== 1n) return "mismatch"
  const result = await rpc("eth_getTransactionByHash", [hash])
  if (result === null) return "submitted"
  const tx = record(result)
  const addressesMatch = [receipt, tx].every(({ from, to }) => normalize(from) === normalize(payment.from) && normalize(to) === normalize(payment.to))
  if (addressesMatch && normalize(tx.hash) === normalize(hash) && normalize(tx.blockHash) === normalize(receipt.blockHash) &&
      quantity(tx.blockNumber) === quantity(receipt.blockNumber) && quantity(tx.value) === payment.wei &&
      (tx.chainId === undefined || quantity(tx.chainId) === BigInt(SEPOLIA))) return "confirmed"
  return "mismatch"
}

// The synchronous state transition also guards callers outside React and rapid double clicks.
export function checkout(config: Config, rpc: Rpc, update: (state: State) => void) {
  let state: State = { kind: "ready" }
  let checking = false
  const set = (next: State) => { state = next; update(next) }
  return {
    async submit(wallet: Wallet, from: Address, wei: bigint, stillCurrent: () => boolean) {
      if (!canSubmit(state) || !isAddress(from) || wei <= 0n || wei > MAX_WEI) return
      const payment = { from, to: config.merchant, wei }
      set({ kind: "signing" })
      try {
        // Require the configured read-only RPC to serve Sepolia before asking for a signature.
        if (quantity(await rpc("eth_chainId")) !== BigInt(SEPOLIA)) {
          set({ kind: "wallet-changed" }); return
        }
        const current = await readWallet(wallet.read)
        if (!stillCurrent() || !current.sepolia || normalize(current.from) !== normalize(from)) {
          set({ kind: "wallet-changed" }); return
        }
      } catch {
        set({ kind: "wallet-changed" }); return
      }
      try {
        const hash = await wallet.send({ from, to: payment.to, value: `0x${wei.toString(16)}`, chainId: SEPOLIA_HEX })
        set(isHash(hash) ? { kind: "submitted", hash, payment } : { kind: "unknown-send" })
      } catch (error) {
        // Only an explicit rejection permits retry: timeouts and transport errors can follow a broadcast.
        const code = record(error).code
        set({ kind: code === 4001 || code === 5000 ? "rejected" : "unknown-send" })
      }
    },
    async check(): Promise<"pending" | "done" | "unavailable"> {
      if (state.kind !== "submitted") return "done"
      if (checking) return "pending"
      checking = true
      const { hash, payment } = state
      try {
        const kind = await verify(rpc, hash, payment)
        if (kind === "submitted") return "pending"
        if (kind === "confirmed" || kind === "reverted" || kind === "mismatch") set({ kind, hash, payment })
        return "done"
      } catch {
        return "unavailable"
      } finally { checking = false }
    },
  }
}

export const canSubmit = ({ kind }: State) => kind === "ready" || kind === "rejected" || kind === "wallet-changed"
