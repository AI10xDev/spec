import { expect, test } from "bun:test"
import { estimateSol, solPacer } from "../engine/sol-pacing"

test("spaces request starts, including retries racing another waiter", () => {
  const reserve = solPacer(1000, 60)
  expect(reserve(0, 20)).toBe(0)
  expect(reserve(0, 20)).toBe(1000)
  expect(reserve(999, 20)).toBe(1)
  expect(reserve(1000, 20)).toBe(0)
  expect(reserve(1000, 20)).toBe(1000)
})

test("waits for enough token reservations to expire, not just the oldest", () => {
  const reserve = solPacer(100, 60)
  expect(reserve(0, 20)).toBe(0)
  expect(reserve(1000, 70)).toBe(0)
  expect(reserve(2000, 60)).toBe(59000)
  expect(reserve(60000, 60)).toBe(1000)
  expect(reserve(61000, 60)).toBe(0)
})

test("accounts for serialized bytes and output allowance; rejects oversize without spending", () => {
  expect(estimateSol("abcdef", { max_output_tokens: 100 }, 500)).toBe(102)
  expect(estimateSol("abcdef", {}, 500)).toBe(502)
  const reserve = solPacer(100, 1)
  expect(() => reserve(0, 102)).toThrow("local TPM budget is 100")
  expect(reserve(0, 100)).toBe(0)
  expect(() => solPacer(100, 0)).toThrow("positive integers")
})
