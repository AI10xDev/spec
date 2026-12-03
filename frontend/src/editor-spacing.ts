import type { EditorSnapshot } from "./tabs"

// Offsets are textarea (LF, UTF-16) offsets; columns count code points and tab stops.
const width = 2
export function editorSpacing(before: EditorSnapshot, newline: boolean): EditorSnapshot {
  const { value, start, end } = before
  const line = start === 0 ? 0 : value.lastIndexOf("\n", start - 1) + 1
  if (newline || start === end) {
    const prefix = value.slice(line, start)
    let column = 0
    for (const char of prefix) column += char === "\t" ? width - column % width : 1
    const text = newline ? `\n${prefix.match(/^[\t ]*/)![0]}` : " ".repeat(width - column % width)
    return { ...before, value: value.slice(0, start) + text + value.slice(end), start: start + text.length, end: start + text.length, direction: "none" }
  }
  // Indent touched lines, not the unselected line at an exclusive end boundary.
  const stops = [line]
  for (let next = value.indexOf("\n", line) + 1; next > 0 && next < end; next = value.indexOf("\n", next) + 1) stops.push(next)
  let cursor = 0
  let result = ""
  for (const stop of stops) { result += value.slice(cursor, stop) + " ".repeat(width); cursor = stop }
  result += value.slice(cursor)
  const adjust = (position: number) => position + stops.filter((stop) => stop <= position).length * width
  return { ...before, value: result, start: adjust(start), end: adjust(end) }
}
