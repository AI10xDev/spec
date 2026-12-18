import { expect, test } from "bun:test"
import { SEPOLIA_CAIP, SEPOLIA_HEX } from "./payment"
import { sessionWallet } from "./wallet"

const from = `0x${"a".repeat(40)}` as const
const alternate = `0x${"b".repeat(40)}` as const
const to = `0x${"c".repeat(40)}` as const
const tx = { from, to, value: "0x1", chainId: SEPOLIA_HEX }

function mockWallet() {
  const calls: unknown[] = []
  const proposals: unknown[] = []
  const disconnects: unknown[] = []
  const listeners = new Map<string, (payload: unknown) => void>()
  const session = {
    topic: "test-topic", expiry: Date.now() / 1000 + 100,
    namespaces: { eip155: { methods: ["eth_sendTransaction"], accounts: [`${SEPOLIA_CAIP}:${from}`, `${SEPOLIA_CAIP}:${alternate}`] } },
  }
  const client = {
    on: (name: string, handler: (payload: unknown) => void) => listeners.set(name, handler),
    session: { get: () => session },
    connect: async (proposal: unknown) => { proposals.push(proposal); return { approval: async () => session } },
    request: async (request: unknown) => { calls.push(request) },
    disconnect: async (request: unknown) => { disconnects.push(request) },
  }
  let changes = 0
  const adapter = sessionWallet(client as unknown as Parameters<typeof sessionWallet>[0], () => { changes++ })
  return {
    adapter, calls, proposals, disconnects, session, changes: () => changes,
    emit: (name: string, payload: unknown) => listeners.get(name)?.(payload),
    event: (name: string, data: unknown, chainId = SEPOLIA_CAIP, topic = session.topic) =>
      listeners.get("session_event")?.({ topic, params: { chainId, event: { name, data } } }),
  }
}

test("WalletConnect negotiates only Sepolia and pins the outgoing transaction to that chain", async () => {
  const { adapter, proposals, calls, session } = mockWallet()
  await adapter.connect(() => {})
  expect(proposals).toEqual([{ requiredNamespaces: {
    eip155: { chains: [SEPOLIA_CAIP], methods: ["eth_sendTransaction"], events: ["accountsChanged", "chainChanged"] },
  } }])
  expect(await adapter.wallet.read("eth_chainId")).toBe(SEPOLIA_HEX)
  expect(await adapter.wallet.read("eth_accounts")).toEqual([from])
  await adapter.wallet.send(tx)
  expect(calls).toEqual([{ topic: session.topic, chainId: SEPOLIA_CAIP, request: { method: "eth_sendTransaction", params: [tx] } }])
})

test("WalletConnect chain, account, session updates and disconnect invalidate stale payments", async () => {
  const f = mockWallet()
  const { adapter } = f
  await adapter.connect(() => {})
  f.event("chainChanged", "0x1", SEPOLIA_CAIP, "another-topic")
  expect(await adapter.wallet.read("eth_chainId")).toBe(SEPOLIA_HEX)
  f.event("chainChanged", "0x1")
  expect(await adapter.wallet.read("eth_chainId")).toBeNull()
  await expect(adapter.wallet.send(tx)).rejects.toThrow()
  f.event("chainChanged", SEPOLIA_HEX)
  f.event("accountsChanged", [alternate])
  expect(await adapter.wallet.read("eth_accounts")).toEqual([alternate])
  await expect(adapter.wallet.send(tx)).rejects.toThrow()
  f.session.namespaces.eip155.accounts = [`${SEPOLIA_CAIP}:${from}`]
  f.emit("session_update", { topic: f.session.topic })
  expect(await adapter.wallet.read("eth_accounts")).toEqual([])
  f.emit("session_delete", { topic: f.session.topic })
  expect(adapter.connected()).toBe(false)
  await expect(adapter.wallet.send(tx)).rejects.toThrow()
  expect(f.changes()).toBe(5)
  expect(f.calls).toHaveLength(0)
})

test("an approval without a Sepolia account is closed instead of enabling payment", async () => {
  const f = mockWallet()
  f.session.namespaces.eip155.accounts = [`eip155:1:${from}`]
  await expect(f.adapter.connect(() => {})).rejects.toThrow("No Sepolia account approved")
  expect(f.adapter.connected()).toBe(false)
  expect(f.disconnects).toHaveLength(1)
})
