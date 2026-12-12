import { expect, test } from "bun:test"
import { estimateSol, prepareSol, solPacer } from "../engine/sol-pacing"

test("spaces request starts, including retries racing another waiter", () => {
  const reserve = solPacer(1000, 60)
  expect(reserve(0, 20)).toBe(0)
  expect(reserve(0, 20)).toBe(1000)
  expect(reserve(999, 20)).toBe(1)
  expect(reserve(1000, 20)).toBe(0)
  expect(reserve(1000, 20)).toBe(1000)
})

test("fits a 194952-token request by lowering the transmitted output limit only", () => {
  const body = { input: "", max_output_tokens: 16384 }
  body.input = "x".repeat(3 * (194952 - 16384) - JSON.stringify(body).length)
  const text = JSON.stringify(body)
  expect(estimateSol(text, body, undefined)).toBe(194952)
  const result = prepareSol(text, body, undefined, "https://example.com/responses", 187500)
  expect(JSON.parse(result.bodyText)).toEqual({ ...body, max_output_tokens: 8932 })
  expect(result.tokens).toBe(estimateSol(result.bodyText, JSON.parse(result.bodyText), undefined))
  expect(solPacer(187500, 187)(0, result.tokens)).toBe(0)
})

test("leaves fitting bodies unchanged and accounts for adding an omitted limit", () => {
  const body = { messages: ["sample"] }
  const text = JSON.stringify(body)
  const url = "https://example.com/chat/completions"
  expect(prepareSol(text, body, 2048, url, 5000).bodyText).toBe(text)
  const fit = prepareSol(text, body, 2048, url, 1500)
  expect(JSON.parse(fit.bodyText).max_completion_tokens).toBeGreaterThanOrEqual(1024)
  expect(fit.tokens).toBeLessThanOrEqual(1500)
  const rejected = prepareSol(text, body, 2048, url, 1024)
  expect(rejected.bodyText).toBe(text)
  expect(() => solPacer(1024, 1)(0, rejected.tokens)).toThrow("local TPM budget")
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
