import { describe, expect, it } from "vitest"
import { editorSpacing } from "./editor-spacing"
import type { EditorSnapshot } from "./tabs"

const view = (value: string, start = value.length, end = start): EditorSnapshot => ({ value, start, end, direction: "backward", top: 83, left: 9 })
describe("two-column spec spacing", () => {
  it.each([
    ["", 0, "  "], ["a", 1, "a "], ["ab", 2, "ab  "], ["\ta", 2, "\ta "],
    [" \t", 2, " \t  "], ["😀", 2, "😀 "], ["\nX", 0, "  \nX"], ["x\ny", 2, "x\n  y"],
  ])("spaces at the next stop in %j", (value, start, expected) => {
    const next = editorSpacing(view(value, start), false)
    expect(next.value).toBe(expected)
    expect(next.start).toBe(next.end)
    expect(next.top).toBe(83)
    expect(next.left).toBe(9)
  })
  it.each([
    ["  # Done", 8, 8, "  # Done\n  "], [" \tTask", 1, 1, " \n \tTask"],
    ["  Task", 0, 0, "\n  Task"], ["  Task", 4, 6, "  Ta\n  "],
    ["\t \t", 3, 3, "\t \t\n\t \t"], ["  one\n two", 3, 8, "  o\n  wo"],
    ["\n", 0, 0, "\n\n"], ["  - item", 8, 8, "  - item\n  "],
  ])("copies only whitespace before the selection in %j", (value, start, end, expected) => {
    const next = editorSpacing(view(value, start, end), true)
    expect(next.value).toBe(expected)
    expect(next.start).toBe(next.end)
  })
  it.each(["forward", "backward", "none"] as const)("preserves %s selections and excludes end-boundary lines", (direction) => {
    const next = editorSpacing({ ...view("ab\ncd\nef", 1, 6), direction }, false)
    expect(next).toEqual({ ...view("  ab\n  cd\nef", 3, 10), direction })
  })
  it("indents a partially selected final line and empty selected lines", () => {
    expect(editorSpacing(view("a\n\nb", 0, 4), false)).toEqual(view("  a\n  \n  b", 2, 10))
  })
  it("handles large buffers without splitting unselected text", () => {
    const value = "x\n".repeat(100000)
    const next = editorSpacing(view(value, value.length), false)
    expect(next.value).toBe(value + "  ")
  })
})
