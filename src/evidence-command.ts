import { runtimeEnv } from "./runtime.ts";
import { crossStoreEvidenceReport } from "./evidence.ts";
import { evidenceText } from "./read-output.ts";
import { loadRegistry } from "./registry.ts";
import { PLAIN, UsageError, type TextOptions } from "./text-output.ts";

/** `vmem evidence <vault> <note> --cross-store [--json]` (#329), read-only. The agent-mem root loads only when an entry names a memory id. */
export async function runCrossStoreEvidence(args: string[], home: string, env: NodeJS.ProcessEnv = runtimeEnv(), text: TextOptions = PLAIN): Promise<{ text: string; code: number }> {
  const flags = new Set<string>(), positional: string[] = [];
  for (const arg of args) {
    if (!arg.startsWith("-")) { positional.push(arg); continue; }
    if (flags.has(arg) || !["--json", "--cross-store"].includes(arg)) throw new UsageError(`evidence: unknown or repeated option ${arg}; see vmem evidence --help`);
    flags.add(arg);
  }
  if (positional.length !== 2) throw new UsageError("evidence: requires vault id and query/target; use vmem evidence <vault> <note> --cross-store");
  const registry = loadRegistry(home), vault = registry.vaults.find(v => v.id === positional[0]);
  if (!vault) throw new Error("evidence: unknown vault id; list registered vaults with vmem status");
  const report = await crossStoreEvidenceReport(vault, positional[1]!, registry, async ids => {
    const { readAmemCuratedTexts } = await import("./amem/seam.ts");
    return readAmemCuratedTexts(ids, { env, ...(registry.piiPatterns?.length ? { piiPatterns: registry.piiPatterns } : {}) });
  });
  return { text: flags.has("--json") ? JSON.stringify(report) : evidenceText(report, text), code: 0 };
}
