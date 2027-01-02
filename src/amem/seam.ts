import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { inMcpSession, runtimeEnv, runtimeCwd, runtimeHome, runtimePath } from "../runtime.ts";
/**
 * The only module that imports the `@staix/agent-mem` root. Promotion and mining load it lazily, so reads,
 * writes and other commands never pay for it; `vmem mcp` loads it at start (`preloadAmem`). No agent memory
 * is indexed or copied here: the seam lists candidates from amem's own selection and records amem's own vault link.
 */
import type { MemoryStore, View } from "@staix/agent-mem";
import { amemVersion, checkHostApi } from "./host-api.ts";

export interface AmemCandidate { id: string; project: string; kind: string; title: string | null; text: string; about: string[]; at: string }
export interface AmemSeam {
  readonly project: string;
  /** The resolved memory home; pass it back as `home` to open the same store again. */
  readonly home?: string;
  candidates(limit: number): Promise<AmemCandidate[]>;
  /** The entry when agent-mem's durable selection and policy still accept it, linked or not. */
  entry(id: string): Promise<AmemCandidate | undefined>;
  /** The entry's first vault link, or with `path` that exact link. */
  linkedPath(id: string, path?: string): string | undefined;
  /** Throws when `recordLink` would refuse this path for this entry; writes nothing. */
  checkLink(id: string, path: string): Promise<void>;
  recordLink(id: string, path: string): Promise<string>;
  close(): void;
}
export interface AmemOptions { env?: NodeJS.ProcessEnv; home?: string; project?: string; cwd?: string; piiPatterns?: string[] }
const ID = /^[a-f0-9]{32}$/;
/** Load the agent-mem root now. `vmem mcp` calls it at start; every other caller keeps the lazy load. */
async function loadAmem() {
  const amem = await import("@staix/agent-mem");
  checkHostApi(amem, amemVersion());
  return amem;
}
export async function preloadAmem(): Promise<void> { await loadAmem(); }
function view(value: View): AmemCandidate {
  return { id: value.id, project: value.project, kind: value.kind, title: value.title, text: value.text, about: value.about.map(node => String(node)), at: value.at };
}
function sessionMemoryHome(amem: Awaited<ReturnType<typeof loadAmem>>, env: NodeJS.ProcessEnv): string {
  if (!inMcpSession()) return amem.memoryHome(env);
  const explicit = env.AMEM_HOME?.trim();
  if (explicit) return amem.memoryHome({ ...env, AMEM_HOME: runtimePath(explicit) });
  return amem.memoryHome({ ...env, AGENTHUB_HOME: env.AGENTHUB_HOME?.trim() || join(runtimeHome(), ".agenthub") });
}

function sessionProjectKey(amem: Awaited<ReturnType<typeof loadAmem>>, cwd: string, env: NodeJS.ProcessEnv): string {
  if (!inMcpSession()) return amem.memoryProjectKey(cwd);
  const gitEnv = amem.memoryGitEnv(env, { repositoryIsolation: true });
  return amem.memoryProjectKey(cwd, {
    repositoryIsolation: true,
    // Ignore the library's default process environment. The Git transport belongs to the caller.
    gitRead(args) {
      const argv = amem.memoryGitArgv(args);
      return spawnSync(argv[0]!, argv.slice(1), { cwd, env: gitEnv, encoding: "utf8", timeout: 10_000, maxBuffer: 64 * 1024 });
    },
  });
}
/**
 * Open the store that holds a project's curated entries, never creating one: agent-mem initializes whatever shard or home it
 * is asked to open. A project without a shard can only have shared entries, so the shared shard alone answers for it.
 */
async function openExisting(amem: Awaited<ReturnType<typeof loadAmem>>, base: string, project: string): Promise<MemoryStore | undefined> {
  const { existsSync, lstatSync, opendirSync } = await import("node:fs");
  if (!existsSync(base)) throw new Error("amem: this memory home does not exist; check AMEM_HOME, or set up agent-mem first");
  if (!existsSync(join(base, "shards.json"))) {
    if (amem.resolveProfile(base).kind !== "generation") throw new Error("amem: promotion requires a generation memory profile; run amem's migration first");
    amem.assertProjectActive(base, project);
    return new amem.MemoryStore({ memoryDir: base, deferPromotions: true });
  }
  // Every store open validates the split. Ask first, so an unfinished migration is not read as a project without entries.
  try { amem.readShardedSelection(base); }
  catch (error) {
    if (!(error instanceof Error && error.message === "no active curated shard migration")) throw error;
    throw new Error("amem: the split of this memory home has not finished; check amem status, then resume it with amem migrate --shards --resume", { cause: error });
  }
  amem.assertProjectActive(base, project);
  // The authored part of agent-mem's own damaged-shard list (not exported). A shard that only captured has none of these.
  const authored = ["generation-seal.json", "migration-sources.json", "machine.json", "prune-translations.jsonl", "log", "local", "legacy", "legacy-main"];
  const holds = (path: string): boolean => {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isDirectory()) return stat !== undefined;
    const dir = opendirSync(path);
    try { return dir.readSync() !== null; } finally { dir.closeSync(); }
  };
  const usable = (shard: string, label: string): boolean => {
    if (existsSync(join(shard, "generation.json"))) return true;
    if (authored.some(name => holds(join(shard, name)))) throw new Error(`amem: ${label} memory shard has lost its generation.json; run amem doctor before promoting from it`);
    return false;
  };
  // Ask about both first: opening a project's shard also opens the shared one, and in a v1 split agent-mem would start a damaged one afresh.
  const own = usable(amem.shardDir(base, project), "this project's"), shared = usable(join(base, "user"), "the shared");
  if (own) return amem.openShardStore({ memoryDir: base, project, deferPromotions: true });
  return shared ? amem.openShardStore({ memoryDir: base, user: true, deferPromotions: true }) : undefined;
}
/** Open the curated store of one project. Listing and linking both require the generation profile. */
export async function openAmem(options: AmemOptions = {}): Promise<AmemSeam> {
  const amem = await loadAmem();
  const env = options.env ?? runtimeEnv(), base = options.home ?? sessionMemoryHome(amem, env);
  const project = options.project ?? sessionProjectKey(amem, options.cwd ?? runtimeCwd(), env);
  if (!project.trim() || project.length > 400) throw new Error("amem: invalid project key");
  const policy = amem.createStandalonePolicy({ ...(options.piiPatterns?.length ? { piiPatterns: [...options.piiPatterns] } : {}) });
  const store = await openExisting(amem, base, project);
  if (store && store.profile.kind !== "generation") { store.close(); throw new Error("amem: promotion requires a generation memory profile; run amem's migration first"); }
  const selection = (limit?: number) => ({ project, policy, ...(limit !== undefined ? { limit } : {}) });
  const link = async (target: MemoryStore | undefined, id: string, path: string) => {
    if (!target) throw new Error("amem: this project has no memory shard; list its candidates again before linking");
    return amem.recordVaultLink(target, id, path, selection());
  };
  return {
    project,
    home: base,
    async candidates(limit) { return store ? (await amem.vaultCandidates(store, selection(limit))).map(view) : []; },
    async entry(id) {
      if (!store || !ID.test(id)) return undefined;
      const rows = store.vaultEntries(project).filter(row => row.view.id === id);
      // The listing's own selection, asked about this entry alone: no link hides it and no limit cuts it off.
      const one: MemoryStore = Object.create(store, { vaultEntries: { value: () => rows }, vaultLinks: { value: () => [] } });
      const found = (await amem.vaultCandidates(one, selection())).find(value => value.id === id);
      return found && view(found);
    },
    linkedPath(id, path) { return store?.vaultLinks(project).find(row => row.target === id && (path === undefined || row.path === path))?.path; },
    // agent-mem's own link checks with only its final store write replaced, so this answer and recordLink's cannot differ.
    async checkLink(id, path) { await link(store && Object.create(store, { recordVaultLink: { value: () => path } }), id, path); },
    recordLink(id, path) { return link(store, id, path); },
    close() { store?.close(); },
  };
}
/** Result of a cross-store curated lookup: screened texts by id, whether the answer may be partial, and whether agent-mem has the read-only API. */
export interface AmemCuratedTexts { texts: Map<string, string>; incomplete: boolean; supported: boolean }
/** First agent-mem release whose curated freshness scan is charged to the per-call read budget (agent-mem#692); older ones are not looked up. */
export const AMEM_CURATED_MIN_VERSION = "0.44.0";
/**
 * Cross-store evidence (#329): curated entry texts by id through agent-mem's read-only `readCuratedEntries` (AMEM_CURATED_MIN_VERSION or later).
 * It opens no MemoryStore or shard store and writes nothing to the memory home. An agent-mem below that version, a prerelease, or one
 * without the export answers `supported: false`. Ids are 32 hex with an optional `amem:`/`mem:` prefix; a policy-declined id is absent.
 */
export async function readAmemCuratedTexts(ids: readonly string[], options: { env?: NodeJS.ProcessEnv; piiPatterns?: string[]; version?: string } = {}): Promise<AmemCuratedTexts> {
  const texts = new Map<string, string>(), wanted = [...new Set(ids.map(id => id.replace(/^a?mem:/, "")).filter(id => ID.test(id)))];
  if (!wanted.length) return { texts, incomplete: false, supported: true };
  const amem = await loadAmem();
  const api = amem as unknown as { readCuratedEntries?: (base: string, ids: readonly string[], options: { policy: unknown }) => Promise<{ entries: Map<string, View>; incomplete: boolean }>; READ_CURATED_MAX_IDS?: number };
  if (typeof api.readCuratedEntries !== "function" || !Bun.semver.satisfies(options.version ?? amemVersion(), `>=${AMEM_CURATED_MIN_VERSION}`)) return { texts, incomplete: true, supported: false };
  const base = sessionMemoryHome(amem, options.env ?? runtimeEnv());
  const policy = amem.createStandalonePolicy({ ...(options.piiPatterns?.length ? { piiPatterns: [...options.piiPatterns] } : {}) });
  const chunk = api.READ_CURATED_MAX_IDS ?? 256;
  let incomplete = false;
  for (let at = 0; at < wanted.length; at += chunk) {
    const result = await api.readCuratedEntries(base, wanted.slice(at, at + chunk), { policy });
    if (result.incomplete) incomplete = true;
    for (const [id, entry] of result.entries) texts.set(id, entry.text);
  }
  return { texts, incomplete, supported: true };
}
export interface MineAmemRecord { source: "curated" | "capture"; kind: string; at: string; text: string; project: string }
/** `recordOutside*`: main-session `Record` rows below a truncated shard's read window, summed over shards; `Capped` and `Unavailable` count shards whose answer is a lower bound or absent. */
export interface MineAmemRead { records: MineAmemRecord[]; projects: string[]; screened: number; truncatedCapture: number; unreadable: number; malformedRecord: number; recordOutsideWindow: number; recordOutsideCapped: number; recordOutsideUnavailable: number }
const MINE_KINDS = new Set(["decision", "finding", "contract", "fail"]);
const MINE_EVENTS = new Set(["UserPromptSubmit", "observation", "summary", "Recap", "Compact", "Record"]);
/**
 * Skill mining input, read-only: curated entries (screened by amem's standalone policy plus the vault's piiPatterns) and
 * capture rows (events UserPromptSubmit/observation/summary/Recap/Compact/Record) of every active project, or one. Opens nothing that does not
 * exist: an absent home, a capture-only shard or an unsplit home without curated logs yields no rows, never a new store.
 */
export async function readAmemForMining(options: { env?: NodeJS.ProcessEnv; project?: string; since: string; piiPatterns?: string[]; maxCaptureRows?: number }): Promise<MineAmemRead> {
  const amem = await loadAmem();
  const { existsSync } = await import("node:fs"), { basename, join } = await import("node:path");
  const base = sessionMemoryHome(amem, options.env ?? runtimeEnv()), maxRows = options.maxCaptureRows ?? 20000;
  const out: MineAmemRead = { records: [], projects: [], screened: 0, truncatedCapture: 0, unreadable: 0, malformedRecord: 0, recordOutsideWindow: 0, recordOutsideCapped: 0, recordOutsideUnavailable: 0 };
  if (!existsSync(base)) return out;
  const policy = amem.createStandalonePolicy({ ...(options.piiPatterns?.length ? { piiPatterns: [...options.piiPatterns] } : {}) });
  const state = amem.lifecycleResolver(base);
  const sharded = existsSync(join(base, "shards.json"));
  const unsplitCurated = !sharded && ["log", "local", "generations"].some(name => existsSync(join(base, name)));
  const shared: MemoryStore | undefined = unsplitCurated ? new amem.MemoryStore({ memoryDir: base, deferPromotions: true }) : undefined;
  try {
    // A split home lists its projects as shards; an unsplit home keeps curated projects in the one shared store.
    const machineDirs = new Map(amem.walkShards(base).map(shard => [shard.key, shard.machineDirs]));
    for (const view of shared?.list({ limit: 1_000_000, includeSuperseded: true }) ?? []) if (!machineDirs.has(view.project)) machineDirs.set(view.project, []);
    const shards = [...machineDirs].map(([key, dirs]) => ({ key, machineDirs: dirs }))
      .filter(shard => state(shard.key) === "active" && (options.project === undefined || shard.key === options.project))
      .sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    if (options.project !== undefined && !shards.length) throw new Error(`amem: no active project shard for ${options.project}`);
    for (const shard of shards) {
      out.projects.push(shard.key);
      const store: MemoryStore | undefined = shared ?? (sharded && existsSync(join(amem.shardDir(base, shard.key), "generation.json"))
        ? amem.openShardStore({ memoryDir: base, project: shard.key, deferPromotions: true, lifecycle: "ignore" }) : undefined);
      try {
        for (const { view } of store?.vaultEntries(shard.key) ?? []) {
          if (!MINE_KINDS.has(view.kind) || view.supersededBy || view.at < options.since) continue;
          if (!await policy.screen(view)) { out.screened++; continue; }
          out.records.push({ source: "curated", kind: view.kind, at: view.at, text: [view.title, view.text].filter(Boolean).join("\n"), project: shard.key });
        }
      } catch { out.unreadable++; }
      finally { if (store && store !== shared) store.close(); }
      for (const dir of shard.machineDirs) {
        // agent-mem 0.24 keeps the curated brief cache in the machine directory, so a curated-only project has one without a capture database.
        if (!existsSync(join(dir, "capture.db"))) continue;
        let capture: InstanceType<typeof amem.CaptureStore> | undefined;
        try {
          capture = new amem.CaptureStore({ memoryDir: base, project: shard.key, machine: basename(dir), readOnly: true, recentReadRows: true, maxReadRows: maxRows });
          if (capture.recentReadTruncated) {
            out.truncatedCapture++;
            // Index-only bounded seek (#331): no row content is read, and a store that cannot answer it reports unavailable.
            const outside = capture.countOutsideRecent({ event: "Record", since: options.since });
            if (!outside.available) out.recordOutsideUnavailable++;
            else { out.recordOutsideWindow += outside.rows; if (outside.capped) out.recordOutsideCapped++; }
          }
          const rows = typeof capture.rowsFiltered === "function"
            ? capture.rowsFiltered({ limit: maxRows, kinds: [...MINE_EVENTS], since: options.since })
            : capture.rows({ limit: maxRows });
          for (const row of rows) {
            if (!MINE_EVENTS.has(row.event) || row.at < options.since) continue;
            if (row.event === "Record") {
              const parsed = amem.parseRecordLines(row.excerpt);
              if (parsed.incomplete || !parsed.records.length || Object.keys(parsed.drops).length) { out.malformedRecord++; continue; }
              for (const record of parsed.records) {
                // Anchors enter the same matching, screening, masking and byte bounds as the authored text.
                out.records.push({ source: "capture", kind: record.kind, at: row.at, text: [record.text, ...record.anchors].join("\n"), project: shard.key });
              }
              continue;
            }
            if (row.excerpt.trim()) out.records.push({ source: "capture", kind: row.event, at: row.at, text: row.excerpt, project: shard.key });
          }
        } catch { out.unreadable++; }
        finally { capture?.close(); }
      }
    }
  } finally { shared?.close(); }
  return out;
}
/** Cross-project candidate table from amem's own selection, read-only. */
export async function allProjectCandidates(options: { env?: NodeJS.ProcessEnv; limit?: number; piiPatterns?: string[] }): Promise<{ project: string; candidates: AmemCandidate[] }[]> {
  const amem = await loadAmem();
  const policy = amem.createStandalonePolicy({ ...(options.piiPatterns?.length ? { piiPatterns: [...options.piiPatterns] } : {}) });
  const result = await amem.vaultCandidatesAll(sessionMemoryHome(amem, options.env ?? runtimeEnv()), { policy, ...(options.limit !== undefined ? { limit: options.limit } : {}) });
  return result.projects.map(entry => ({ project: entry.project, candidates: entry.candidates.map(view) }));
}
