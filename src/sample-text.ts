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
const ENDING = String.raw`\s\p{Cc}<>|"＂＇\x60“”„‟«»‹›「」『』｢｣《》〈〉【】。、，；！？…←→↔⇐⇒⇔`, ENDS = new RegExp(`[${ENDING}]`, "u");
// A name that starts with another sign needs a letter, digit or underscore after it, but not after `~/`. An escaped sign starts one too.
const DRIVE_AT = new RegExp(DRIVE, "uy"), POSIX_AT = new RegExp(String.raw`~\/(?=[:,;!=]*[^${ENDING}'‘’\\*?)\]}:,;!=])|~\/\\[^${ENDING}\\]|\/\\[^${ENDING}\\\p{L}\p{N}]|~?\/(?:[\p{L}\p{N}\p{M}_.\-/([{@#$+&%]|[^${ENDING}'‘’\\*?:)\]}]{1,8}[\p{L}\p{N}_])`, "uy");
const ROOT_AT = /~?\//y;
const LINE_END = /[\n\r\v\f\x85\u2028\u2029]/g;
const OPEN = "([{（［｛", CLOSE = ")]}）］｝";
/** The quotes that can stand before a path, each with those that close it. */
const QUOTES = new Map(Object.entries({ '"': '"＂', "＂": '"＂', "'": "'＇", "＇": "'＇", "`": "`", "“": "”", "”": "”", "„": "“”", "‟": "”", "‘": "’", "’": "’", "‚": "‘’", "«": "»", "»": "«", "‹": "›", "›": "‹", "「": "」｣", "｢": "」｣", "『": "』", "《": "》", "〈": "〉", "【": "】" }));
/** An apostrophe inside a word, as in `Kim's`, and no quote. */
const apostrophe = (text: string, at: number) => (text[at] === "'" || text[at] === "’") && /\p{L}$/u.test(text.slice(Math.max(0, at - 2), at)) && /^\p{Script=Latin}/u.test(text.slice(at + 1, at + 3));
/** Where the quote at `start`, which a path from `from` follows, closes: the next closing one before `stop` that is no apostrophe and closes no inner pair, or the last one that could be. */
function closing(text: string, start: number, from: number, stop: number, close: string): number {
  const open = text[start]!, nests = !close.includes(open);
  let maybe = -1, inner = 0;
  for (let at = from; at < stop; at++) {
    if (nests && text[at] === open) inner++;
    else if (close.includes(text[at]!)) { if (!apostrophe(text, at) && inner-- === 0) return at; inner = Math.max(inner, 0); maybe = at; }
  }
  return maybe;
}
/** The end of the name or names from `from` on: signs belong to them, but not a closing bracket that they did not open, nor the punctuation after them. With `escapes` a backslash and one space before more of a name keep it going. */
function nameEnd(text: string, from: number, escapes = false): number {
  let end = from, depth = 0;
  for (; end < text.length; end++) {
    const char = text[end]!;
    if (escapes && char === "\\" && text[end + 1] === " " && !ENDS.test(text[end + 2] ?? " ")) { end++; continue; }
    if (ENDS.test(char) || ("'‘’".includes(char) && !apostrophe(text, end))) break;
    if (OPEN.includes(char)) depth++; else if (CLOSE.includes(char) && --depth < 0) break;
  }
  while (end > from && ",;:!?*=".includes(text[end - 1]!)) end--;
  return end;
}
/**
 * The absolute paths in a text that still has its line breaks, overlapping ones included. A quote right before a path opens, wherever it stands
 * unless it is a closing backtick, and the path reaches to the closing one; another drive path reaches to the last name on its line that a
 * backslash comes before.
 */
function* paths(text: string): Generator<[start: number, end: number]> {
  let next = 0, stop = 0, last = -1, lastEnd = -1, nameTo = 0, unclosed = "", code = false, padded = false;
  for (let at = 0; at < text.length; at++) {
    if (at >= next) {
      LINE_END.lastIndex = at; stop = LINE_END.exec(text)?.index ?? text.length; next = stop + 1;
      last = text.slice(at, stop).lastIndexOf("\\"); if (last >= 0) last += at;
      lastEnd = last < 0 ? -1 : Math.max(last + 1, nameEnd(text, last + 1));
      unclosed = ""; code = false;
    }
    const char = text[at]!, close = QUOTES.get(char);
    // Backticks mark code in pairs, so the second run of them closes. After a blank it does so only where a blank follows the first one too.
    if (char === "`" && text[at - 1] !== "`" && (code = !code)) padded = /\s/.test(text[at + 1] ?? "");
    if (close && !unclosed.includes(char) && (char !== "`" || code || !padded && /\s/.test(text[at - 1] ?? " "))) {
      DRIVE_AT.lastIndex = ROOT_AT.lastIndex = at + 1;
      const from = DRIVE_AT.test(text) ? DRIVE_AT.lastIndex : ROOT_AT.test(text) ? ROOT_AT.lastIndex : 0;
      // A drive alone ends at its quote too. With one separator, as in `"C:\"`, it is no path, but with two, as in JSON, it is hidden.
      if (from > at + 2 && text[at + 2] === ":" && close.includes(text[from] ?? "")) { if (from > at + 4) yield [at + 1, from]; nameTo = from; at = from - 1; continue; }
      // `"/"` is a sign and the `"/>` of `name="value"/>` ends a tag.
      if (from && !close.includes(text[from] ?? "") && !(text[from] === ">" && text[at + 1] === "/" && "\"'".includes(char) && /\S/.test(text[at - 1] ?? " "))) {
        const end = closing(text, at, from, stop, close);
        if (end < 0) unclosed += char;
        else if (text.slice(from, end).trim()) {
          yield [at + 1, end]; nameTo = end;
          // The closing quote can open the next path, but a closing backtick does not.
          if (char === "`") { at = end; code = false; } else { at = end - 1; if ((text.slice(from, end).match(/`+/g)?.length ?? 0) % 2) code = !code; }
          continue;
        }
      }
    }
    if (text[at + 1] === ":") {
      DRIVE_AT.lastIndex = at;
      if (DRIVE_AT.test(text)) {
        const from = DRIVE_AT.lastIndex;
        // Inside a name that was already read to its end, only the reach is new. A name of signs alone is one too, and so is a second separator, as `C:\\\\` has in JSON.
        if (at >= nameTo) { const end = nameEnd(text, from); if (end > from || from < text.length && !ENDS.test(text[from]!) && !CLOSE.includes(text[from]!)) nameTo = Math.max(end, from + 1); else if (from > at + 3) nameTo = from; }
        if (at < nameTo) yield [at, Math.max(nameTo, lastEnd)];
        // A name that starts with a blank shows only by a later backslash with a name.
        else if (last >= from && lastEnd > last + 1) { nameTo = lastEnd; yield [at, lastEnd]; }
      }
    }
    if (at >= nameTo && (char === "/" || char === "~")) {
      POSIX_AT.lastIndex = at;
      if (POSIX_AT.test(text)) yield [at, nameTo = nameEnd(text, at, true)];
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
/** What to hide in a text. Paths are looked for only in one with its line breaks (`lines`), because in a flattened one a path can reach into the next line. */
function spans(text: string, people: readonly string[], piiPatterns: readonly string[], lines: boolean): Span[] {
  const found: Span[] = [], wide = folded(text);
  const add = (source: string, pattern: RegExp, label: string, range = (from: number, to: number): [number, number] => [from, to]) => {
    for (const match of source.matchAll(pattern)) if (match[0]) { const [start, end] = range(match.index, match.index + match[0].length); found.push({ start, end, label }); }
  };
  // A folded character can also end a match that the written one continues, such as a parenthesized digit.
  for (const form of wide.text === text ? [wide] : [wide, { text, range: undefined }]) {
    add(form.text, EMAIL, "[EMAIL]", form.range);
    if (lines) for (const [from, to] of paths(form.text)) { const [start, end] = form.range?.(from, to) ?? [from, to]; found.push({ start, end, label: "[PATH]" }); }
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
const PAGE = /[\v\f\x85]/;
/** The text as a terminal prints it, with every line break as a line feed, and a form feed for each page break, which a terminal drops but which ends a path. */
function printed(text: string): Mapped {
  let out = "", from = 0;
  const at: number[] = [];
  const keep = (to: number) => { for (; from < to; from++) { at.push(out.length); if (text[from] !== "\r") out += text[from]; else if (text[from + 1] !== "\n") out += "\n"; } };
  for (const match of text.matchAll(UNSEEN)) { keep(match.index); for (const end = from + match[0].length; from < end; from++) at.push(out.length); if (match[0].length === 1 && PAGE.test(match[0])) out += "\f"; }
  keep(text.length); at.push(out.length);
  return { text: out, at };
}
function flat(text: string): Mapped {
  let line = "";
  const at: number[] = [];
  for (const unit of text.split("")) {
    at.push(line.length);
    if (unit === "\f") continue;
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
  const line = oneLine(text), search = (form: string, lines: boolean) => spans(form, people, piiPatterns, lines);
  const place = (found: Span[], to: (position: number) => number) => found.map(span => ({ ...span, start: to(span.start), end: to(span.end) }));
  const found = search(line, false);
  for (const form of raw === undefined ? [text] : [text, raw]) {
    const clean = printed(form), { at } = flat(clean.text);
    // A terminal joins what a page break parts. A path ends there, but a name or a pattern can match across it.
    if (clean.text.includes("\f")) {
      const kept = [...clean.text.split("").keys(), clean.text.length].filter(position => clean.text[position] !== "\f");
      found.push(...place(search(clean.text.replaceAll("\f", ""), false), position => at[kept[position]!]!));
    }
    found.push(...place(search(form, true), position => at[clean.at[position]!]!));
    if (clean.text !== form) found.push(...place(search(clean.text, true), position => at[position]!));
  }
  // Each round ends the line earlier, so this stops.
  for (let end = line.length; ;) {
    const shown = line.slice(0, end), result = render(shown, end < line.length ? [...found, ...search(shown, false)] : found, limit);
    if (result.cut === undefined) return end < line.length ? `${result.text}…` : result.text;
    end = result.cut;
  }
}
