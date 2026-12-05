import { queueNoteTypeLabels } from "./note-type-shadow.ts";
import { createHash } from "node:crypto";
import { readEnrichmentStore } from "./enrichment-store.ts";
import { localDate } from "./local-date.ts";
import { MAX_REPORT_BYTES } from "./write-validation.ts";
import { parseFrontmatter } from "./frontmatter.ts";
import { sourceWorkspaceRoot, missingSourceWarnings, sourceReferences } from "./source.ts";
import { parseAnalysisYaml } from "./analysis-yaml.ts";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { effectiveDomains, type VaultSpec, type VmemConfig } from "./config.ts";
import type { AnalysisSnapshot } from "./analysis-types.ts";
import { deadLinkScan } from "./vault-lint.ts";
import type { TitleSuggestion } from "./links.ts";
import { canonicalPath, isDenied } from "./platform.ts";
import { verifyNoteEvidence, type EvidenceReads } from "./evidence.ts";
import { sourceAgeFindings } from "./source-age.ts";
import { loadRegistry } from "./registry.ts";
import { VaultIndex } from "./vault-index.ts";
/** Largest auxiliary input one read takes, and the default bound of `analysisRead` and `analysisReadWithSize`. */
export const MAX_AUX_BYTES = 2 * 1024 * 1024;
/** Read bounded auxiliary inputs without following links. Never read note files here. */
export function analysisRead(file: string, maximum = MAX_AUX_BYTES): string | null {
  return analysisReadWithSize(file, maximum)?.text ?? null;
}
/**
 * The same bounded read, also reporting the byte size the file has on disk. `text` decodes lossily: an invalid byte
 * becomes U+FFFD, so a byte count taken from the string overstates a file that is not UTF-8. Anything counting bytes
 * of a file must use `bytes`. A file larger than `maximum` is refused from its fstat size, before any of it is read.
 */
export function analysisReadWithSize(file: string, maximum = MAX_AUX_BYTES): { text: string; bytes: number } | null {
  let fd: number;
  try {
    if (realpathSync(dirname(file)) !== dirname(file)) throw new Error("analysis: linked input directory");
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.size > maximum) throw new Error("analysis: auxiliary input exceeds bound or is not plain");
    const bytes = Buffer.alloc(before.size + 1);
    let size = 0;
    while (size < bytes.length) { const n = readSync(fd, bytes, size, bytes.length-size, null); size += n; if (!n) break; }
    const after = fstatSync(fd);
    if (size !== before.size || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error("analysis: input changed during read");
    return { text: bytes.subarray(0,size).toString("utf8"), bytes: size };
  } finally { closeSync(fd); }
}
function permitted(file: string, config: VmemConfig): void {
  if (isDenied(canonicalPath(file), config.denyPaths ?? [])) throw new Error("analysis: input path is denied");
}
export function analysisInput(home: string, id: string, options: { today?: string; memory?: boolean; expectedVault?: VaultSpec; hints?: boolean } = {}): { snapshot: AnalysisSnapshot; vault: VaultSpec; config: VmemConfig; identity: {dev:number;ino:number} } {
  const config = loadRegistry(home), vault = config.vaults.find(v => v.id === id);
  if (!vault) throw new Error("analysis: unknown vault id");
  if (options.expectedVault && JSON.stringify(options.expectedVault) !== JSON.stringify(vault)) throw new Error("analysis: startup vault binding changed; restart MCP");
  const identity = lstatSync(vault.path);
  const today = options.today ?? localDate();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(today) || !Number.isFinite(Date.parse(today)) || new Date(today).toISOString().slice(0,10) !== today) throw new Error("analysis: invalid date");
  permitted(vault.path, config);
  // Check denied paths before opening the index or reading note sources.
  for (const entry of readdirSync(join(vault.path,"notes"), { withFileTypes:true })) if (entry.isFile() && entry.name.endsWith(".md")) permitted(join(vault.path,"notes",entry.name), config);
  const logPath = join(vault.path,"log"), reportsDir = join(vault.path,"reports"), reports: Record<string,string> = {};
  permitted(logPath,config); permitted(reportsDir,config);
  let entries: string[] = [];
  try {
    if (lstatSync(reportsDir).isSymbolicLink() || realpathSync(reportsDir) !== reportsDir) throw new Error("analysis: reports directory must be plain");
    entries = readdirSync(reportsDir).filter(s => s === "vault-graph.json" || s === "graph-trend.md" || /^graph-report-.*\.md$/.test(s)).sort();
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (entries.length > 1000) throw new Error("analysis: report count exceeds bound");
  let bytes = 0;
  for (const name of entries) {
    const file = join(reportsDir,name); permitted(file,config);
    const source = analysisRead(file, MAX_REPORT_BYTES); if (source !== null) { bytes += Buffer.byteLength(source); if (bytes > MAX_REPORT_BYTES) throw new Error("analysis: reports exceed aggregate bound"); reports[name] = source; }
  }
  let registryIds: string[] | null = null;
  if (vault.registry) {
    permitted(vault.registry,config);
    const source = analysisRead(vault.registry);
    if (source !== null) {
      const registry = parseAnalysisYaml(source) as { projects?: { id?: unknown }[] } | null;
      if (registry?.projects !== undefined && !Array.isArray(registry.projects)) throw new Error("analysis: registry projects must be array");
      registryIds = (registry?.projects ?? []).filter(v => v && typeof v === "object").map(v => v.id).filter((v): v is string => typeof v === "string");
    }
  }
  const inputs = { ...(vault.domains !== undefined ? { domains: effectiveDomains(vault) } : {}), today, logPath, log: analysisRead(logPath, 32 * 1024 * 1024), registryIds, reports };
  const index = new VaultIndex(home,vault,config.vaults.map(v => v.path),{ memory: options.memory ?? true });
  try {
    index.scan(false,{captureInvalidFrontmatter:true});
    const after = lstatSync(vault.path);
    if (after.dev !== identity.dev || after.ino !== identity.ino || after.isSymbolicLink()) throw new Error("analysis: vault changed during snapshot");
    const snapshot=index.analysisSnapshot(inputs),sourceRoot=sourceWorkspaceRoot(vault),warnings:Record<string,string[]>={};
    if(sourceRoot)for(const note of snapshot.notes)try{
      const value=parseFrontmatter(note.source).data.source;
      const denied=value!==undefined&&sourceReferences(value).some(ref=>isDenied(ref.value,config.denyPaths??[])||(ref.kind==="path"&&isDenied(canonicalPath(resolve(sourceRoot,ref.value)),config.denyPaths??[])));
      const found=denied?["source is denied by the path policy"]:missingSourceWarnings(value,sourceRoot);
      if(found.length)warnings[note.path]=found;
    }catch{ /* Invalid frontmatter remains visible to L02; do not infer missing source paths. */ }
    if(Object.keys(warnings).length)snapshot.sourceWarnings=warnings;
    if (vault.graph?.resolution !== undefined) snapshot.graphResolution = vault.graph.resolution;
    if (options.hints && vault.enrichment?.enabled) {
      const store = readEnrichmentStore(home, vault, config.vaults, config.denyPaths ?? []);
      const embeddings = new Set(store.records.filter(r => r.kind === "embedding").map(r => JSON.stringify([r.path, r.contentHash])));
      const paths = new Set(store.records.filter(r => r.kind === "embedding").map(r => r.path));
      const enrichmentWarnings: Record<string, string[]> = Object.create(null);
      for (const note of snapshot.notes) {
        const path = `notes/${note.path.replace(/^notes\//, "")}`;
        const hash = createHash("sha256").update(note.source).digest("hex");
        if (!embeddings.has(JSON.stringify([path, hash]))) enrichmentWarnings[note.path] = [`embedding ${paths.has(path) ? "stale" : "missing"}; run enrichment for the current note`];
      }
      snapshot.enrichmentWarnings = enrichmentWarnings;
    }
    // Evidence drift is a read/lint finding: status and reason only, never the quote or source text.
    const drift:Record<string,string[]>=Object.create(null),reads:EvidenceReads=new Map();
    for(const note of snapshot.notes)try{
      const data=parseFrontmatter(note.source).data;if(data.evidence===undefined)continue;
      const found=verifyNoteEvidence(vault,data,config.denyPaths??[],reads).filter(r=>r.status!=="verified"&&r.status!=="unverified_external").map(r=>`evidence[${r.index}] ${r.status}${r.reason?` (${r.reason})`:""}`);
      if(found.length)drift[note.path]=found;
    }catch{ /* Invalid frontmatter remains visible to L02. */ }
    if(Object.keys(drift).length)snapshot.evidenceWarnings=drift;
    // L17 runs git, so only lint (the hint pass) pays for it; graph reads never do.
    if(options.hints&&sourceRoot)snapshot.sourceAge=sourceAgeFindings(snapshot.notes,sourceRoot,config.denyPaths??[]);
    if(options.hints){
      // A null prototype keeps the link text `__proto__` a stored key: on a plain object it would set the prototype,
      // drop the hint and leave the object answering inherited members.
      const hints:Record<string,TitleSuggestion>=Object.create(null),scan=deadLinkScan(snapshot.notes);
      for(const text of scan.texts){const hint=index.suggestTitle(text);if(hint)hints[text]=hint;}
      if(Object.keys(hints).length)snapshot.linkHints=hints;
      // Past the bound an unlooked-up text must not read as a miss, so the snapshot carries what the pass attempted.
      if(scan.skipped)snapshot.linkHintBound={cap:scan.cap,attempted:scan.texts,skipped:scan.skipped};
    }
    return {vault,config,identity:{dev:Number(identity.dev),ino:Number(identity.ino)},snapshot};
  }
  finally { index.close(); }
}

/** A lint observation uses its existing screened snapshot; dry-run callers do not schedule it. */
export function observeLintTypes(home: string, input: ReturnType<typeof analysisInput>, only?: string): void {
  const { vault, config, identity, snapshot } = input;
  if (vault.decide?.noteType !== "shadow") return;
  const notes = only ? snapshot.notes.filter(note => `notes/${note.path.replace(/^notes\//, "")}` === only) : snapshot.notes;
  queueNoteTypeLabels(home, { vault, denyPaths: config.denyPaths ?? [], piiPatterns: config.piiPatterns ?? [], ...identity }, notes);
}
