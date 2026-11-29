import { Report } from "@staix/cli-output";
import { loadRegistry } from "./registry.ts";
import { CONSOLE_ACTIONS, assembleSemanticPages, loadGraphAssembly, resolveGraphPage, resolveSemanticPage } from "./ui/graph-snapshot.ts";
import type { GraphSnapshotPage, SemanticGraphPage } from "./ui/panel-types.ts";
import { PLAIN, UsageError, shellWord, type TextOptions } from "./text-output.ts";

/** `vmem graph snapshot [<vault>] [--page <token>] [--semantic-k 1..20 --min-score 0..1] [--json]` (#331). */
export function runGraphSnapshot(args: string[], home: string, text: TextOptions = PLAIN): { text: string; code: number } {
  const values: Record<string, string> = {}, positional: string[] = [];
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!;
    if (!word.startsWith("-")) { positional.push(word); continue; }
    if (word === "--json") { if (json) throw new UsageError(`graph snapshot: repeated option --json; supply it once (see vmem graph snapshot --help)`); json = true; continue; }
    if (!["--page", "--semantic-k", "--min-score"].includes(word)) throw new UsageError(`graph snapshot: unknown option ${word}; see vmem graph snapshot --help`);
    if (word in values) throw new UsageError(`graph snapshot: repeated option ${word}; supply it once (see vmem graph snapshot --help)`);
    const value = args[++i];
    if (value === undefined || value.startsWith("--")) throw new UsageError(`${word}: value required; see vmem graph snapshot --help`);
    values[word] = value;
  }
  if (positional.length > 1) throw new UsageError(`graph snapshot: takes at most one vault id; use vmem graph snapshot [<vault>]`);
  const k = values["--semantic-k"], min = values["--min-score"];
  if ((k === undefined) !== (min === undefined)) throw new UsageError("graph snapshot: --semantic-k and --min-score must be supplied together; pass both or neither");
  let semantic: { k: number; minScore: number; args: string[] } | undefined;
  if (k !== undefined && min !== undefined) {
    const kn = Number(k), mn = Number(min);
    if (!/^[0-9]+$/.test(k) || kn < 1 || kn > 20) throw new UsageError("graph snapshot: --semantic-k must be an integer 1..20; correct the value");
    if (!/^(?:0|1|0?\.[0-9]+|1\.0*)$/.test(min) || !Number.isFinite(mn) || mn < 0 || mn > 1) throw new UsageError("graph snapshot: --min-score must be a number 0..1; correct the value");
    // The continuation repeats the validated tokens: String(1e-7) would print an exponent the parser refuses.
    semantic = { k: kn, minScore: mn, args: ["--semantic-k", k, "--min-score", min] };
  }
  // The same default as the MCP server and `graph neighbors` callers: the configured default, else the first personal vault, else the first.
  const config = loadRegistry(home), vaults = config.vaults;
  const vault = positional[0] ?? (vaults.find(v => v.id === config.defaultVault) ?? vaults.find(v => v.kind === "personal") ?? vaults[0])?.id;
  if (!vault) throw new UsageError("graph snapshot: no vaults registered; register one with vmem vaults add");
  const assembly = loadGraphAssembly(home, vault);
  const page: GraphSnapshotPage | SemanticGraphPage = semantic
    ? resolveSemanticPage(assembly, assembleSemanticPages(assembly, semantic.k, semantic.minScore), semantic.k, semantic.minScore, values["--page"])
    : resolveGraphPage(assembly, values["--page"]);
  if (json) return { text: JSON.stringify({ ...page, capabilities: { actions: [...CONSOLE_ACTIONS] } }), code: 0 };
  return { text: snapshotText(page, text, { vault, explicit: positional[0] !== undefined, semantic }), code: 0 };
}

function snapshotText(page: GraphSnapshotPage | SemanticGraphPage, o: TextOptions, c: { vault: string; explicit: boolean; semantic?: { args: string[] } }): string {
  const out = new Report(o.columns, o.ascii).header("vmem", "graph snapshot").section("Page");
  const rows: [string, string | number][] = [["Vault", page.vault], ["Revision", page.revision.slice(0, 12)], ["Kind", page.kind], ["Offset", page.offset], ["Count", page.count]];
  if ("totals" in page) rows.push(["Nodes", page.totals.nodes], ["Edges", page.totals.edges], ["Placeholders", page.totals.placeholders]);
  if ("totals" in page && page.enrichment) rows.push(["Embedded", `${page.enrichment.embedded}/${page.enrichment.total}`]);
  out.kv(rows);
  if (page.next) out.next(snapshotNextCommand(c.explicit ? c.vault : undefined, page.next, c.semantic?.args ?? []));
  return out.render(o.color).join("\n");
}
/** The command for the following page, repeating the semantic options exactly as they were validated. */
export function snapshotNextCommand(vault: string | undefined, token: string, semanticArgs: readonly string[]): string {
  return ["vmem", "graph", "snapshot", ...(vault ? [vault] : []), "--page", token, ...semanticArgs].map(shellWord).join(" ");
}
