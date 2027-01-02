import { terminalText } from "@staix/cli-output";
/** Hides emails, absolute paths, registry people and configured patterns in the text samples of `vmem skills mine`. */
interface Span { start: number; end: number; label: string }
const isAscii = (text: string) => /^[\x00-\x7f]*$/.test(text);
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// A drive letter: an uppercase one before a backslash also inside a word, as before; any other only at the start of a word, so `https:/` is none.
const DRIVE = String.raw`(?:[A-Z](?=:\\)|(?<![\p{L}\p{N}_])[A-Za-z]):[\\/]+`, NAME = String.raw`[\p{L}\p{N}\p{M}_.\-]`;
const PATH = new RegExp([
  // In quotes, a path ends at the closing one.
  String.raw`(?<=(["'\x60]))(?:${DRIVE}|~?\/)(?:(?!\1)[^\n])+(?=\1)`,
  // Outside them, a folder of a drive path may hold spaces when a backslash follows; the last name may not.
  String.raw`${DRIVE}(?:[^\\/:*?"<>|\n]+\\[\\/]*|${NAME}+\/[\\/]*)*${NAME}*`,
  String.raw`~?\/(?:${NAME}|\/)+`,
].join("|"), "gu");

/** NFKC form without invisible characters, as agent-mem's own rules read a text, and the source range of each of its units. */
function folded(text: string): { text: string; range: (from: number, to: number) => [number, number] } {
  if (isAscii(text)) return { text, range: (from, to) => [from, to] };
  let out = "", at = 0;
  const starts: number[] = [], ends: number[] = [];
  for (const char of text) {
    const form = /\p{Default_Ignorable_Code_Point}/u.test(char) ? "" : char.normalize("NFKC"), end = at + char.length;
    // The care-of sign and its like stand for letters around a slash and are no path.
    const used = form.length > 1 && form.includes("/") ? char : form;
    for (let i = 0; i < used.length; i++) { starts.push(at); ends.push(end); }
    out += used; at = end;
  }
  return { text: out, range: (from, to) => [starts[from]!, ends[to - 1]!] };
}
function spans(text: string, people: readonly string[], piiPatterns: readonly string[]): Span[] {
  const found: Span[] = [], wide = folded(text);
  const add = (source: string, pattern: RegExp, label: string, range = (from: number, to: number): [number, number] => [from, to]) => {
    for (const match of source.matchAll(pattern)) if (match[0]) { const [start, end] = range(match.index, match.index + match[0].length); found.push({ start, end, label }); }
  };
  add(wide.text, EMAIL, "[EMAIL]", wide.range);
  add(wide.text, PATH, "[PATH]", wide.range);
  // Same rule as findMatches: ASCII names case-insensitively, others (Hangul) exactly; names are literals.
  for (const name of people) if (name) add(text, new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), isAscii(name) ? "gi" : "g"), "[PERSON]");
  for (const pattern of piiPatterns) if (pattern) add(text, new RegExp(pattern, "gi"), "[PII]");
  return found;
}
/** The text with every span replaced; overlapping ones become one, under the first one's label. `cut` is where the text had to end to stay within the limit. */
function render(text: string, found: readonly Span[], limit = Infinity): { text: string; cut?: number } {
  const merged: Span[] = [];
  for (const span of [...found].sort((a, b) => a.start - b.start || b.end - a.end)) {
    const last = merged.at(-1), end = Math.min(span.end, text.length);
    if (span.start >= end) continue;
    if (last && span.start < last.end) last.end = Math.max(last.end, end); else merged.push({ ...span, end });
  }
  let out = "", count = 0, at = 0;
  for (const span of [...merged, { start: text.length, end: text.length, label: "" }]) {
    for (const char of text.slice(at, span.start)) {
      if (count === limit) return { text: out, cut: at };
      out += char; count++; at += char.length;
    }
    if (count + span.label.length > limit) return { text: out, cut: span.start };
    out += span.label; count += span.label.length; at = span.end;
  }
  return { text: out };
}
/** mask_text(): emails, absolute paths and registry people. */
export function maskText(text: string, people: readonly string[]): string { return render(text, spans(text, people, [])).text; }

/** One line of a text as every output shows it: without terminal sequences, which a terminal drops and JSON would keep. */
export const oneLine = (text: string) => lineOf(terminalText(text)).line;
/** `at` maps a position in the text to the one in its line. */
function lineOf(text: string): { line: string; at: number[] } {
  let line = "";
  const at: number[] = [];
  for (let i = 0; i < text.length; i++) {
    at.push(line.length);
    if (!/\s/.test(text[i]!)) line += text[i]; else if (line && !line.endsWith(" ")) line += " ";
  }
  at.push(line.length);
  return { line: line.trimEnd(), at };
}
/**
 * The line a report shows of a record, at most `limit` code points and an ellipsis. What matches in the text as written, in that line or in
 * its cut form is hidden, each looked for in text without labels, so that one replacement cannot keep another match from being found.
 */
export function sampleText(text: string, people: readonly string[], piiPatterns: readonly string[], limit: number): string {
  const clean = terminalText(text), { line, at } = lineOf(clean);
  const found = [...spans(clean, people, piiPatterns).map(span => ({ ...span, start: at[span.start]!, end: at[span.end]! })), ...spans(line, people, piiPatterns)];
  // Each round ends the line earlier, so this stops.
  for (let end = line.length; ;) {
    const shown = line.slice(0, end), result = render(shown, end < line.length ? [...found, ...spans(shown, people, piiPatterns)] : found, limit);
    if (result.cut === undefined) return end < line.length ? `${result.text}…` : result.text;
    end = result.cut;
  }
}
