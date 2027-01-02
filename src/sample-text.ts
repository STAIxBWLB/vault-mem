/** Hides emails, absolute paths, registry people and configured patterns in the text samples of `vmem skills mine`. */
interface Span { start: number; end: number; label: string }
const isAscii = (text: string) => /^[\x00-\x7f]*$/.test(text);
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const WORD = String.raw`[\p{L}\p{N}_]`;
// A drive letter: an uppercase one before a backslash also inside a word, any one at the start of a word or right after a compiler flag such
// as -I, which before a backslash can be longer. The scheme of `https:/` is none of these.
const DRIVE = String.raw`(?:[A-Z](?=:\\)|(?<!${WORD})[A-Za-z]|(?<=(?<!${WORD})[-/][A-Za-z])[A-Za-z]|(?<=(?<!${WORD})[-/][A-Za-z]{1,12})[a-z](?=:\\)):[\\/]+`;
// Besides letters, a name holds signs that are common in file names, when more of the name follows, and a bracketed part such as the one in
// `report(1).pdf`. Anything else ends it, so that the text around a path stays; so does the start of another drive path, as in a list of them.
const NEXT = String.raw`(?![A-Za-z]:[\\/])${WORD}`;
const BRACKETED = [["\\(", "\\)"], ["\\[", "\\]"], ["\\{", "\\}"], ["「", "」"], ["『", "』"]].map(([open, close]) => String.raw`${open}[^\s\\/:*?"<>|${open}${close}]{1,80}${close}`).join("|");
const NAME = String.raw`(?:[\p{L}\p{N}\p{M}_.\-]|[+=~$^@#%&·・](?=${NEXT})|(?:${BRACKETED})(?=[._\-]${WORD}|[\\/]))`;
// Each is looked for on its own, because one can start inside another.
const PATHS = [
  // The plain rule that #503 extends; what it finds stays hidden.
  String.raw`(?:\/|~\/)[\p{L}\p{N}_.\-/]+|[A-Z]:\\[\p{L}\p{N}_.\-\\]+`,
  // In quotes, a path ends at the closing one. A straight quote right after a word closes an earlier one.
  ...['""', "''", "\x60\x60", "“”", "‘’", "«»", "「」", "『』"].map(([open, close]) => String.raw`(?<=${open === close ? String.raw`(?<![A-Za-z0-9_.)\]}])` : ""}${open})(?:${DRIVE}|~?\/)[^${close}\n]+(?=${close})`),
  // Outside them, a folder of a drive path may hold spaces when a backslash follows, unless a file name ends before the first one; the last name may not.
  String.raw`${DRIVE}(?:${NAME}*[\\/]+|(?!\S*\.[A-Za-z0-9]{1,5}\s)[^\\/:*?"<>|\n;”»」』、。]+\\[\\/]*)*${NAME}*`,
  String.raw`~?\/(?:\/|${NAME})+`,
].map(source => new RegExp(source, "gu"));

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
  // A folded character can also end a match that the written one continues, such as a parenthesized digit.
  for (const form of wide.text === text ? [wide] : [wide, { text, range: undefined }]) {
    add(form.text, EMAIL, "[EMAIL]", form.range);
    for (const path of PATHS) add(form.text, path, "[PATH]", form.range);
  }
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

// What cli-output's terminalText removes: terminal sequences, then the remaining controls except tab and line breaks.
const UNSEEN = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)|\x1b[P_X^][\s\S]*?(?:\x1b\\|$)|(?:\x1b\[|\x9b)[0-?]*[ -/]*(?:[@-~]|(?=[\r\n]|$))|\x1b[^\r\n]?|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/gu;
/** A changed text, with `at` from each position in the original, its end included, to the one in the result. */
interface Mapped { text: string; at: number[] }
/** The text as a terminal prints it, with every line break as a line feed. */
function printed(text: string): Mapped {
  let out = "", from = 0;
  const at: number[] = [];
  const keep = (to: number) => { for (; from < to; from++) { at.push(out.length); if (text[from] !== "\r") out += text[from]; else if (text[from + 1] !== "\n") out += "\n"; } };
  for (const match of text.matchAll(UNSEEN)) { keep(match.index); for (const end = from + match[0].length; from < end; from++) at.push(out.length); }
  keep(text.length); at.push(out.length);
  return { text: out, at };
}
function flat(text: string): Mapped {
  let line = "";
  const at: number[] = [];
  for (const unit of text.split("")) {
    at.push(line.length);
    if (!/\s/.test(unit)) line += unit; else if (line && !line.endsWith(" ")) line += " ";
  }
  at.push(line.length);
  return { text: line.trimEnd(), at };
}
/** One line of a text as every output shows it: without terminal sequences, which a terminal drops and JSON would keep. */
export const oneLine = (text: string) => flat(printed(text).text).text;
/**
 * The line a report shows of a record, at most `limit` code points and an ellipsis. What matches in the text as written, as a
 * terminal prints it, in that line or in its cut form is hidden, each looked for in text without labels, so that one replacement cannot keep
 * another match from being found.
 */
export function sampleText(text: string, people: readonly string[], piiPatterns: readonly string[], limit: number): string {
  const clean = printed(text), { text: line, at } = flat(clean.text), search = (form: string) => spans(form, people, piiPatterns);
  const place = (found: Span[], to: (position: number) => number) => found.map(span => ({ ...span, start: to(span.start), end: to(span.end) }));
  const found = [...place(search(text), position => at[clean.at[position]!]!), ...clean.text === text ? [] : place(search(clean.text), position => at[position]!), ...search(line)];
  // Each round ends the line earlier, so this stops.
  for (let end = line.length; ;) {
    const shown = line.slice(0, end), result = render(shown, end < line.length ? [...found, ...search(shown)] : found, limit);
    if (result.cut === undefined) return end < line.length ? `${result.text}…` : result.text;
    end = result.cut;
  }
}
