import { terminalText } from "@staix/cli-output";
/**
 * What vmem makes out of an agent-mem entry's text. The note draft is built from these parts and the configured PII patterns are
 * matched against the same parts, so nothing is listed or drafted that the patterns did not see.
 */
export interface EntryText { kind: string; title: string | null; text: string; about: readonly string[] }
/** One line out of a text: the title of an untitled entry, and the description a promoted note starts with. */
export function firstSentence(text: string): string {
  const line = text.replace(/\s+/g, " ").trim(), cut = /^(.{20,200}?[.!?])(?:\s|$)/.exec(line)?.[1] ?? line.slice(0, 200);
  return cut.trim();
}
const FAIL_LABELS = ["Approach", "Symptom", "Cause", "Evidence", "Retry when"] as const;
/**
 * Record-shaped amem text as titled sections (#222): a `fix:`-titled finding `<cause> -> <fix>` (agent-mem 0.25 maps a
 * `fix` Record to it), or the five labelled lines of an amem fail note with the empty ones dropped.
 */
function recordSections(entry: EntryText): [string, string][] | undefined {
  const text = entry.text.trim();
  if (entry.kind === "finding" && entry.title?.startsWith("fix: ")) {
    const at = text.indexOf(" -> ");
    return at > 0 ? [["Cause", text.slice(0, at).trim()], ["Fix", text.slice(at + 4).trim()]] : undefined;
  }
  const lines = entry.kind === "fail" ? text.split("\n") : [];
  if (lines.length !== FAIL_LABELS.length || !lines.every((line, i) => line.startsWith(`${FAIL_LABELS[i]}:`))) return undefined;
  const fields = lines.map((line, i): [string, string] => [FAIL_LABELS[i]!, line.slice(FAIL_LABELS[i]!.length + 1).trim()]).filter(([, value]) => value);
  return fields.length ? fields : undefined;
}
/**
 * About nodes as repository anchors: `path:p` is `p`, `symbol:s@p` is `p#s`; other nodes stay as they are. Paths and
 * symbols may hold `@`, so a symbol is split at the longest `path:` node of the same entry it ends with (amem emits both).
 */
function anchors(about: readonly string[]): string[] {
  const paths = about.filter(node => node.startsWith("path:")).map(node => node.slice(5)).sort((a, b) => b.length - a.length);
  return about.map(node => {
    if (node.startsWith("path:")) return node.slice(5);
    const path = node.startsWith("symbol:") ? paths.find(p => node.length > 8 + p.length && node.endsWith(`@${p}`)) : undefined;
    return path === undefined ? node : `${path}#${node.slice("symbol:".length, node.length - path.length - 1)}`;
  });
}
const bullets = (items: string[]) => items.map(item => `- ${item.replace(/[\r\n[\]]/g, " ")}`).join("\n");
/** The title, description and body text of the note that an entry becomes. */
export function draftParts(entry: EntryText, chosenTitle?: string) {
  const sections = recordSections(entry), about = entry.about.slice(0, 20);
  // A Record-derived fail note's Evidence already lists its anchors (amem joins them with ", "), so Anchors skips those.
  const evidence = new Set(sections?.find(([label]) => label === "Evidence")?.[1].split(", ") ?? []);
  // A path is implied by its own `path#symbol` anchor, so only the symbol line is kept.
  const all = sections ? anchors(about) : [], covered = [...evidence, ...all];
  const listed = all.filter(item => !evidence.has(item) && !covered.some(other => other.startsWith(`${item}#`)));
  const anchorSection = listed.length ? `## Anchors\n\n${bullets(listed)}\n\n` : "";
  return {
    title: chosenTitle ?? entry.title ?? firstSentence(entry.text), description: firstSentence(sections?.[0]?.[1] ?? entry.text), sectioned: sections !== undefined,
    content: sections ? `${sections.map(([label, value]) => `## ${label}\n\n${value}\n\n`).join("")}${anchorSection}` : `${entry.text.trim()}\n\n`,
    hints: !sections && about.length ? `${bullets(about)}\n` : "",
    values: [...(sections ?? []).map(([, value]) => value), ...listed],
  };
}
/** One line of a text as every output shows it: without terminal sequences, which a terminal drops and JSON would keep. */
export const oneLine = (text: string) => terminalText(text).replace(/\s+/g, " ").trim();
/** How much of a title the console's Promote panel and inbox show, in Unicode code points. */
export const CONSOLE_TITLE_CHARS = 160;
export const cutTitle = (title: string, chars = CONSOLE_TITLE_CHARS) => Array.from(title).slice(0, chars).join("");
const strings = (value: unknown) => (Array.isArray(value) ? value : [value]).filter((item): item is string => typeof item === "string");
/**
 * Every text that a listing, a note or a link shows of what agent-mem asks its policy about: the stored title, text, project key, topics and
 * note path, and the draft made from them, each as written, as a terminal prints it and as one line. Ids, times and machine names are
 * agent-mem's own and would match number patterns by chance. `titleChars` is for a list that cuts its titles.
 */
export function shownTexts(value: unknown, titleChars?: number): string[] {
  if (!value || typeof value !== "object") return [];
  const row = value as Record<string, unknown>, about = strings(row.about), out = [row.title, row.text, row.project, row.path].flatMap(strings).concat(about);
  if (typeof row.text === "string") {
    const { title, description, content, hints, values } = draftParts({ kind: String(row.kind), title: typeof row.title === "string" ? row.title : null, text: row.text, about });
    if (titleChars !== undefined) out.push(cutTitle(title, titleChars));
    out.push(title, description, `# ${title}\n\n${content}`, hints, ...values);
  }
  return [...new Set(out.flatMap(text => { const printed = terminalText(text); return [text, printed, printed.replace(/\s/g, " "), oneLine(text)]; })), ...shownTexts(row.entry, titleChars)];
}
