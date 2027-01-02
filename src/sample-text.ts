/** Hides emails, absolute paths, registry people and configured patterns in the text samples of `vmem skills mine`. */
interface Span { start: number; end: number; label: string }
const isAscii = (text: string) => /^[\x00-\x7f]*$/.test(text);
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// A drive letter: an uppercase one before a backslash also inside a word, any one that follows no ASCII letter, digit or underscore (a script
// without spaces can stand right before it) or that follows a compiler flag such as -I or -isystem. The schemes of `https:/` and, after a
// dash, `-https://` are none of these.
const DRIVE = String.raw`(?:[A-Z](?=:\\)|(?<![A-Za-z0-9_])[A-Za-z]|(?<=(?<![A-Za-z0-9_])[-/][A-Za-z])[A-Za-z]|(?<=(?<![A-Za-z0-9_])[-/][A-Za-z]{2,12})[A-Za-z](?=:(?:\\|\/(?!\/)))):[\\/]+`;
// Where the text does not say where a path ends, more is hidden and not less (#506).
/** What no name holds: blanks, controls, angle signs, the bar, quotes, and the punctuation and arrows of a sentence in other widths. */
const ENDING = String.raw`\s\p{Cc}<>|"\x60“”„‟«»‹›「」『』《》〈〉【】。、，；！？…←→↔⇐⇒⇔`, ENDS = new RegExp(`[${ENDING}]`, "u");
// A name that starts with another sign needs a letter, digit or underscore after it.
const DRIVE_AT = new RegExp(DRIVE, "uy"), POSIX_AT = new RegExp(String.raw`~?\/(?:[\p{L}\p{N}\p{M}_.\-/([{@#$+&%]|[^${ENDING}'‘’\\*?:)\]}]{1,8}[\p{L}\p{N}_])`, "uy");
/** Right after an opening quote, which says where the path ends, a name can start with any sign but the closing quote. */
const QUOTED_AT = /~?\/([^\s\p{Cc}<>|])/uy;
const LINE_END = /[\n\r\v\f\x85\u2028\u2029]/g;
const OPEN = "([{（［｛", CLOSE = ")]}）］｝";
/** Opening quotes with the closing one of each. */
const QUOTES: Record<string, string> = { '"': '"', "'": "'", "`": "`", "“": "”", "‘": "’", "«": "»", "「": "」", "『": "』" };
/** An apostrophe inside a word, as in `Kim's`, and no quote. */
const apostrophe = (text: string, at: number) => (text[at] === "'" || text[at] === "’") && /\p{L}$/u.test(text.slice(Math.max(0, at - 2), at)) && /^\p{Script=Latin}/u.test(text.slice(at + 1, at + 3));
/** The end of the name or names from `from` on: signs belong to them, but not a closing bracket that they did not open, nor the punctuation after them. */
function nameEnd(text: string, from: number, escapes: boolean): number {
  let end = from, depth = 0;
  for (; end < text.length; end++) {
    const char = text[end]!;
    if (escapes && char === "\\" && text[end + 1] === " ") { end++; continue; }
    if (ENDS.test(char) || ("'‘’".includes(char) && !apostrophe(text, end))) break;
    if (OPEN.includes(char)) depth++; else if (CLOSE.includes(char) && --depth < 0) break;
  }
  while (end > from && ",;:!?*=".includes(text[end - 1]!)) end--;
  return end;
}
/**
 * The absolute paths in a text, overlapping ones included. With `lines`, its line breaks are those that were written. Then a path right after
 * an opening quote reaches to the closing one, another drive path to the last name on its line that a backslash comes before, and a
 * backslash before a space keeps a name going. In a flattened text that space can stand for a line break.
 */
function* paths(text: string, lines: boolean): Generator<[start: number, end: number]> {
  let lineEnd = -1, lastEnd = -1, nameTo = 0, quotes: Record<string, number> = {}, unclosed = "";
  for (let at = 0; at < text.length; at++) {
    if (at > lineEnd) {
      LINE_END.lastIndex = at; lineEnd = LINE_END.exec(text)?.index ?? text.length;
      const last = text.slice(at, lineEnd).lastIndexOf("\\");
      lastEnd = last < 0 ? -1 : Math.max(at + last + 1, nameEnd(text, at + last + 1, false));
      quotes = {}; unclosed = "";
    }
    const char = text[at]!, close = QUOTES[char];
    DRIVE_AT.lastIndex = at + 1;
    if (close && lines && (!apostrophe(text, at) || DRIVE_AT.test(text))) {
      const before = text[at - 1];
      // A run of backticks is one sign; two other quotes are an empty text.
      if (before !== char || char !== "`") quotes[char] = (quotes[char] ?? 0) + 1;
      // The same sign opens and closes: an odd one opens, and so does one after a blank, a bracket or itself.
      const opens = close !== char || quotes[char]! % 2 === 1 || before === undefined || before === char || /[\s([{]/.test(before);
      DRIVE_AT.lastIndex = QUOTED_AT.lastIndex = at + 1;
      if (opens && !unclosed.includes(char) && (DRIVE_AT.test(text) || ![undefined, char, close].includes(QUOTED_AT.exec(text)?.[1]))) {
        let end = text.indexOf(close, at + 1);
        while (end !== -1 && end < lineEnd && apostrophe(text, end)) end = text.indexOf(close, end + 1);
        if (end !== -1 && end < lineEnd) { yield [at + 1, end]; nameTo = end; at = end - 1; quotes[char] = 1; continue; }
        unclosed += char;
      }
    }
    if (text[at + 1] === ":") {
      DRIVE_AT.lastIndex = at;
      if (DRIVE_AT.test(text)) {
        // Inside a name that was already read to its end, only the reach is new.
        if (at >= nameTo) { const end = nameEnd(text, DRIVE_AT.lastIndex, false); if (end - at > 3) nameTo = end; }
        if (at < nameTo) yield [at, lines ? Math.max(nameTo, lastEnd) : nameTo];
      }
    }
    if (at >= nameTo && (char === "/" || char === "~")) {
      POSIX_AT.lastIndex = at;
      if (POSIX_AT.test(text)) yield [at, nameTo = nameEnd(text, at, lines)];
    }
  }
}

/** NFKC form without invisible characters, as agent-mem's own rules read a text, and the source range of each of its units. */
function folded(text: string): { text: string; range: (from: number, to: number) => [number, number] } {
  if (isAscii(text)) return { text, range: (from, to) => [from, to] };
  let out = "", at = 0;
  const starts: number[] = [], ends: number[] = [];
  for (const char of text) {
    const form = /\p{Default_Ignorable_Code_Point}/u.test(char) ? "" : char.normalize("NFKC"), end = at + char.length;
    // A sign that stands for other signs too, such as the care-of sign or a parenthesized digit, would start or end a path that is not written.
    const used = /[，；！？]/.test(char) || form.length > 1 && /[^\p{L}\p{N}\p{M}_.%+\-]/u.test(form) ? char : form;
    for (let i = 0; i < used.length; i++) { starts.push(at); ends.push(end); }
    out += used; at = end;
  }
  return { text: out, range: (from, to) => [starts[from]!, ends[to - 1]!] };
}
function spans(text: string, people: readonly string[], piiPatterns: readonly string[], lines: boolean): Span[] {
  const found: Span[] = [], wide = folded(text);
  const add = (source: string, pattern: RegExp, label: string, range = (from: number, to: number): [number, number] => [from, to]) => {
    for (const match of source.matchAll(pattern)) if (match[0]) { const [start, end] = range(match.index, match.index + match[0].length); found.push({ start, end, label }); }
  };
  // A folded character can also end a match that the written one continues, such as a parenthesized digit.
  for (const form of wide.text === text ? [wide] : [wide, { text, range: undefined }]) {
    add(form.text, EMAIL, "[EMAIL]", form.range);
    for (const [from, to] of paths(form.text, lines)) { const [start, end] = form.range?.(from, to) ?? [from, to]; found.push({ start, end, label: "[PATH]" }); }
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
export function maskText(text: string, people: readonly string[]): string { return render(text, spans(text, people, [], true)).text; }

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
 * another match from being found. `raw` is the same text with other blanks; what matches in it is hidden too.
 */
export function sampleText(text: string, people: readonly string[], piiPatterns: readonly string[], limit: number, raw?: string): string {
  const line = oneLine(text), search = (form: string, lines = false) => spans(form, people, piiPatterns, lines);
  const place = (found: Span[], to: (position: number) => number) => found.map(span => ({ ...span, start: to(span.start), end: to(span.end) }));
  const found = search(line);
  for (const form of raw === undefined ? [text] : [text, raw]) {
    const clean = printed(form), { at } = flat(clean.text);
    found.push(...place(search(form, clean.text === form), position => at[clean.at[position]!]!));
    if (clean.text !== form) found.push(...place(search(clean.text, true), position => at[position]!));
  }
  // Each round ends the line earlier, so this stops.
  for (let end = line.length; ;) {
    const shown = line.slice(0, end), result = render(shown, end < line.length ? [...found, ...search(shown)] : found, limit);
    if (result.cut === undefined) return end < line.length ? `${result.text}…` : result.text;
    end = result.cut;
  }
}
