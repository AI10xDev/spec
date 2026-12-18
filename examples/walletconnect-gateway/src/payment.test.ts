import { expect, test } from "bun:test"
import { checkout, parseWei, readConfig, SEPOLIA_HEX, type Config, type State, type Transaction } from "./payment"

const from = `0x${"a".repeat(40)}` as const
const to = `0x${"b".repeat(40)}` as const
const other = `0x${"c".repeat(40)}` as const
const hash = `0x${"d".repeat(64)}` as const
const block = `0x${"e".repeat(64)}` as const
const config: Config = { projectId: "a".repeat(32), merchant: to, rpcUrl: "https://example.test/rpc" }
const receipt = { status: "0x1", from, to, transactionHash: hash, blockHash: block, blockNumber: "0xa" }
const tx = { hash, from, to, value: "0x1", chainId: SEPOLIA_HEX, blockHash: block, blockNumber: "0xa" }

function fixture() {
  const calls: Transaction[] = []
  const states: State["kind"][] = []
  const replies: Record<string, unknown> = { eth_chainId: SEPOLIA_HEX, eth_getTransactionReceipt: receipt, eth_getTransactionByHash: tx }
  const walletReplies: Record<string, unknown> = { eth_chainId: SEPOLIA_HEX, eth_accounts: [from] }
  let rpcUnavailable = false
  const controller = checkout(config, async (method, params) => {
    if (rpcUnavailable) throw new Error()
    if (method !== "eth_chainId") expect(params).toEqual([hash])
    return replies[method]
  }, (state) => states.push(state.kind))
  const sending = {
    impl: async (): Promise<unknown> => hash,
  }
  const wallet = {
    read: async (method: string) => walletReplies[method],
    send: async (transaction: Transaction) => { calls.push(transaction); return sending.impl() },
  }
  return { calls, states, replies, walletReplies, sending, controller, outage: (offline: boolean) => { rpcUnavailable = offline },
    submit: (current = () => true) => controller.submit(wallet, from, 1n, current) }
}

test("configuration fails closed without valid, explicit browser settings", () => {
  const valid = {
    VITE_WALLETCONNECT_PROJECT_ID: config.projectId,
    VITE_SEPOLIA_MERCHANT_ADDRESS: config.merchant,
    VITE_SEPOLIA_RPC_URL: config.rpcUrl,
  }
  expect(readConfig(valid)).toEqual(config)
  expect(readConfig({})).toBeNull()
  for (const [key, value] of [
    ["VITE_WALLETCONNECT_PROJECT_ID", "g".repeat(32)],
    ["VITE_SEPOLIA_MERCHANT_ADDRESS", "0x" + "0".repeat(40)],
    ["VITE_SEPOLIA_MERCHANT_ADDRESS", to + "\n"],
    ["VITE_SEPOLIA_RPC_URL", "http://example.test/"],
    ["VITE_SEPOLIA_RPC_URL", "https://user:pass@example.test/"],
  ]) expect(readConfig({ ...valid, [key]: value })).toBeNull()
})

test("decimal ETH converts without floating point or rounding", () => {
  expect(parseWei("0.001")).toBe(1_000_000_000_000_000n)
  expect(parseWei("0.000000000000000001")).toBe(1n)
  expect(parseWei("1")).toBe(10n ** 18n)
  for (const value of ["0", "1.1", "1e-3", "-1", ".1", "0.1\n", "0.0000000000000000001"]) expect(parseWei(value)).toBeNull()
})

test("a hash is submitted, not confirmed until both matching Sepolia RPC results exist", async () => {
  const f = fixture()
  f.replies.eth_getTransactionReceipt = null
  await f.submit()
  expect(f.calls).toEqual([{ from, to, value: "0x1", chainId: SEPOLIA_HEX }])
  expect(f.states).toEqual(["signing", "submitted"])
  expect(await f.controller.check()).toBe("pending")
  f.replies.eth_getTransactionReceipt = receipt
  f.replies.eth_getTransactionByHash = null
  expect(await f.controller.check()).toBe("pending")
  f.replies.eth_getTransactionByHash = tx
  expect(await f.controller.check()).toBe("done")
  expect(f.states).toEqual(["signing", "submitted", "confirmed"])
})

test("rapid clicks and clicks after submission cannot send again", async () => {
  const f = fixture()
  await Promise.all([f.submit(), f.submit(), f.submit()])
  await f.submit()
  await f.controller.check()
  await f.submit()
  expect(f.calls).toHaveLength(1)
})

for (const [description, mutate] of [
  ["wrong wallet chain", (f) => { f.walletReplies.eth_chainId = "0x1" }],
  ["wrong verification RPC chain", (f) => { f.replies.eth_chainId = "0x1" }],
  ["changed account", (f) => { f.walletReplies.eth_accounts = [other] }],
  ["empty wallet accounts", (f) => { f.walletReplies.eth_accounts = [] }],
] satisfies [string, (f: ReturnType<typeof fixture>) => void][]) test(`${description} blocks signing`, async () => {
  const f = fixture()
  mutate(f)
  await f.submit()
  expect(f.calls).toHaveLength(0)
  expect(f.states.at(-1)).toBe("wallet-changed")
})

test("a wallet event invalidates the displayed snapshot even when the chain and account reads match", async () => {
  const f = fixture()
  await f.submit(() => false)
  expect(f.calls).toHaveLength(0)
})

test("explicit rejection allows retry without representing a payment", async () => {
  for (const code of [4001, 5000]) {
    const f = fixture()
    f.sending.impl = async () => { throw { code } }
    await f.submit()
    expect(f.states.at(-1)).toBe("rejected")
    f.sending.impl = async () => hash
    await f.submit()
    expect(f.states.at(-1)).toBe("submitted")
  }
})

test("ambiguous outcomes stop further sends rather than retrying a possible broadcast", async () => {
  for (const outcome of [async () => null, async () => { throw new Error("timeout") }]) {
    const f = fixture()
    f.sending.impl = outcome
    await f.submit()
    await f.submit()
    expect(f.calls).toHaveLength(1)
    expect(f.states.at(-1)).toBe("unknown-send")
  }
})

test("RPC outage during receipt lookup is retryable without a new send", async () => {
  const f = fixture()
  await f.submit()
  f.outage(true)
  expect(await f.controller.check()).toBe("unavailable")
  expect(f.states.at(-1)).toBe("submitted")
  f.outage(false)
  expect(await f.controller.check()).toBe("done")
  expect(f.states.at(-1)).toBe("confirmed")
  expect(f.calls).toHaveLength(1)
})

test("a reverted receipt is not confirmed", async () => {
  const f = fixture()
  await f.submit()
  f.replies.eth_getTransactionReceipt = { ...receipt, status: "0x0" }
  await f.controller.check()
  expect(f.states.at(-1)).toBe("reverted")
})

for (const [field, value] of Object.entries({ from: other, to: other, value: "0x2", hash: block, blockHash: hash, blockNumber: "0xb", chainId: "0x1" })) {
  test(`a transaction with a mismatched ${field} is not confirmed`, async () => {
    const f = fixture()
    await f.submit()
    f.replies.eth_getTransactionByHash = { ...tx, [field]: value }
    await f.controller.check()
    expect(f.states.at(-1)).toBe("mismatch")
  })
}

test("a mismatched receipt or wrong receipt RPC chain is not confirmed", async () => {
  for (const override of [{ eth_getTransactionReceipt: { ...receipt, to: other } }, { eth_chainId: "0x1" }]) {
    const f = fixture()
    await f.submit()
    Object.assign(f.replies, override)
    await f.controller.check()
    expect(f.states.at(-1)).toBe("mismatch")
  }
})
