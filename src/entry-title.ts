/** One line out of an entry's text: the title of an untitled agent-mem entry, and the description a promoted note starts with. */
export function firstSentence(text: string): string {
  const line = text.replace(/\s+/g, " ").trim(), cut = /^(.{20,200}?[.!?])(?:\s|$)/.exec(line)?.[1] ?? line.slice(0, 200);
  return cut.trim();
}
