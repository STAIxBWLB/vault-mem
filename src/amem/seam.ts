import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, opendirSync } from "node:fs";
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
type Amem = Awaited<ReturnType<typeof loadAmem>>;
/** Refuse a home that no promotion can use, before any store opens. Returns whether the home is split into shards. */
function checkHome(amem: Amem, base: string): boolean {
  if (!existsSync(base)) throw Object.assign(new Error("amem: this memory home does not exist; check AMEM_HOME, or set up agent-mem first"), { code: "AMEM_HOME_MISSING" });
  if (!existsSync(join(base, "shards.json"))) {
    if (amem.resolveProfile(base).kind !== "generation") throw new Error("amem: promotion requires a generation memory profile; run amem's migration first");
    return false;
  }
  // Every store open validates the split. Ask first, so an unfinished migration is not read as a project without entries.
  try { amem.readShardedSelection(base); }
  catch (error) {
    if (!(error instanceof Error && error.message === "no active curated shard migration")) throw error;
    throw new Error("amem: the split of this memory home has not finished; check amem status, then resume it with amem migrate --shards --resume", { cause: error });
  }
  return true;
}
// The authored part of agent-mem's own damaged-shard list (not exported). A shard that only captured has none of these.
const AUTHORED = ["generation-seal.json", "migration-sources.json", "machine.json", "prune-translations.jsonl", "log", "local", "legacy", "legacy-main"];
function holds(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) return stat !== undefined;
  const dir = opendirSync(path);
  try { return dir.readSync() !== null; } finally { dir.closeSync(); }
}
/** Whether a shard has a curated store to open; a shard that lost its descriptor is refused instead of being read as absent. */
function usable(shard: string, label: string): boolean {
  if (existsSync(join(shard, "generation.json"))) return true;
  if (AUTHORED.some(name => holds(join(shard, name)))) throw new Error(`amem: ${label} memory shard has lost its generation.json; run amem doctor before promoting from it`);
  return false;
}
const sharedUsable = (base: string) => usable(join(base, "user"), "the shared");
/** Older keys that now mean `project`, without those the person archived or forgot. */
const activeAliases = (amem: Amem, base: string, project: string) => amem.aliasedKeys(base, project).filter(key => amem.projectState(base, key) === "active");
/** One open store and the key its rows are asked for under. */
interface Source { store: MemoryStore; key: string }
const closeAll = (sources: readonly Source[]) => { for (const { store } of sources) store.close(); };
/**
 * The existing stores that hold one project's entries, without creating any. Usually one: the project's own shard, which also reads the
 * shared one, or the unsplit store. A project with older keys gets the shared shard, its own and each older key's shard one by one: a
 * link that agent-mem records for a shared entry of an older key is found only through the shared shard itself. An older shard is read
 * under its own key, the only one every supported agent-mem accepts for it.
 */
function openExisting(amem: Amem, base: string, project: string): Source[] {
  const split = checkHome(amem, base);
  amem.assertProjectActive(base, project);
  const aliases = activeAliases(amem, base, project);
  const plain = { memoryDir: base, deferPromotions: true }, options = { ...plain, ...(aliases.length ? { reconcile: { canonical: project, aliases } } : {}) };
  if (!split) return [{ store: new amem.MemoryStore(options), key: project }];
  // Ask about all of them first: opening a project's shard also opens the shared one, and in a v1 split agent-mem would start a damaged one afresh.
  const own = usable(amem.shardDir(base, project), "this project's"), shared = sharedUsable(base);
  const older = aliases.filter(key => usable(amem.shardDir(base, key), `the older key ${key}'s`));
  if (own && !aliases.length) return [{ store: amem.openShardStore({ ...plain, project }), key: project }];
  const sources: Source[] = [];
  try {
    if (shared) sources.push({ store: amem.openShardStore({ ...options, user: true }), key: project });
    for (const key of own ? [project, ...older] : older) sources.push({ store: amem.openShardStore({ ...plain, project: key }), key });
  } catch (error) { closeAll(sources); throw error; }
  return sources;
}
/** agent-mem's candidates from the stores of one project, in its own order. A shared entry can be in several of them and counts once. */
async function candidatesOf(amem: Amem, sources: readonly Source[], project: string, selection: { policy: ReturnType<Amem["createStandalonePolicy"]>; limit?: number }): Promise<AmemCandidate[]> {
  const rows = new Map<string, AmemCandidate>();
  for (const { store, key } of sources) for (const row of await amem.vaultCandidates(store, { ...selection, project: key })) if (!rows.has(row.id)) rows.set(row.id, { ...view(row), project });
  return [...rows.values()].sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id)).slice(0, selection.limit ?? 50);
}
/** Open the curated store of one project. Listing and linking both require the generation profile. */
export async function openAmem(options: AmemOptions = {}): Promise<AmemSeam> {
  const amem = await loadAmem();
  const env = options.env ?? runtimeEnv(), base = options.home ?? sessionMemoryHome(amem, env);
  const project = options.project ?? sessionProjectKey(amem, options.cwd ?? runtimeCwd(), env);
  if (!project.trim() || project.length > 400) throw new Error("amem: invalid project key");
  const policy = amem.createStandalonePolicy({ ...(options.piiPatterns?.length ? { piiPatterns: [...options.piiPatterns] } : {}) });
  const sources = openExisting(amem, base, project), close = () => closeAll(sources);
  if (sources.some(({ store }) => store.profile.kind !== "generation")) { close(); throw new Error("amem: promotion requires a generation memory profile; run amem's migration first"); }
  const selection = { policy };
  const rowsOf = ({ store, key }: Source, id: string) => store.vaultEntries(key).filter(row => row.view.id === id);
  const holder = (id: string) => sources.find(source => rowsOf(source, id).length > 0);
  const link = async (id: string, path: string, wrap: (store: MemoryStore) => MemoryStore) => {
    const source = holder(id) ?? sources[0];
    if (!source) throw new Error("amem: this project has no memory shard; list its candidates again before linking");
    return amem.recordVaultLink(wrap(source.store), id, path, { ...selection, project: source.key });
  };
  return {
    project,
    home: base,
    candidates(limit) { return candidatesOf(amem, sources, project, { ...selection, limit }); },
    async entry(id) {
      const source = ID.test(id) ? holder(id) : undefined;
      if (!source) return undefined;
      const rows = rowsOf(source, id);
      // The listing's own selection, asked about this entry alone: no link hides it and no limit cuts it off.
      const one: MemoryStore = Object.create(source.store, { vaultEntries: { value: () => rows }, vaultLinks: { value: () => [] } });
      const found = (await amem.vaultCandidates(one, { ...selection, project: source.key })).find(value => value.id === id);
      return found && { ...view(found), project };
    },
    linkedPath(id, path) { return sources.flatMap(({ store, key }) => store.vaultLinks(key)).find(row => row.target === id && (path === undefined || row.path === path))?.path; },
    // agent-mem's own link checks with only its final store write replaced, so this answer and recordLink's cannot differ.
    async checkLink(id, path) { await link(id, path, store => Object.create(store, { recordVaultLink: { value: () => path } })); },
    recordLink(id, path) { return link(id, path, store => store); },
    close,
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
export interface SkippedProject { project: string; cause: string; remedy: string }
/**
 * Candidates of every active project, as `--project` would list each of them. agent-mem's own cross-project listing covers the projects
 * with a shard; the entries of the others are in the shared shard (or in the unsplit store), each under exactly one project.
 */
export async function allProjectCandidates(options: { env?: NodeJS.ProcessEnv; limit?: number; piiPatterns?: string[] }): Promise<{ projects: { project: string; candidates: AmemCandidate[] }[]; skipped: SkippedProject[] }> {
  const amem = await loadAmem(), base = sessionMemoryHome(amem, options.env ?? runtimeEnv());
  const policy = amem.createStandalonePolicy({ ...(options.piiPatterns?.length ? { piiPatterns: [...options.piiPatterns] } : {}) });
  const selection = { policy, ...(options.limit !== undefined ? { limit: options.limit } : {}) };
  const split = checkHome(amem, base), readShared = !split || sharedUsable(base);
  const result = await amem.vaultCandidatesAll(base, selection);
  // A project with older keys is read below, from each of its shards. The older keys themselves are not listed beside it.
  const plain = (key: string) => amem.resolveAlias(base, key) === key && !activeAliases(amem, base, key).length;
  const projects = new Map(result.projects.filter(entry => plain(entry.project)).map(entry => [entry.project, entry.candidates.map(view)]));
  // agent-mem also reports projects that only captured under a local key. They have nothing of their own to read, so they are no failure.
  const own = (key: string) => existsSync(join(amem.shardDir(base, key), "generation.json"));
  const skipped: SkippedProject[] = (result.skipped ?? []).filter(entry => plain(entry.project) && (!split || own(entry.project)));
  const shared = !readShared ? undefined : split ? amem.openShardStore({ memoryDir: base, user: true, deferPromotions: true }) : new amem.MemoryStore({ memoryDir: base, deferPromotions: true });
  try {
    const sharedKeys = new Set((shared?.list({ tier: "long", limit: 1_000_000 }) ?? []).map(row => row.project));
    for (const key of new Set([...amem.walkShards(base).map(shard => shard.key), ...sharedKeys].map(key => amem.resolveAlias(base, key)))) {
      if (projects.has(key) || skipped.some(entry => entry.project === key) || amem.projectState(base, key) !== "active") continue;
      let opened: Source[] = [];
      try {
        const older = !plain(key);
        // agent-mem has listed a project with a usable shard already. A damaged one is refused here if that listing did not name it.
        if (!older && (split && usable(amem.shardDir(base, key), "this project's") || !sharedKeys.has(key))) continue;
        if (older) opened = openExisting(amem, base, key);
        const rows = await candidatesOf(amem, older ? opened : shared ? [{ store: shared, key }] : [], key, selection);
        if (rows.length) projects.set(key, rows);
      } catch {
        skipped.push(result.skipped?.find(entry => entry.project === key) ?? { project: key, cause: "curated-unavailable", remedy: "Run amem doctor, or list it alone with --project to see the reason." });
      }
      finally { closeAll(opened); }
    }
  } finally { shared?.close(); }
  const order = (a: { project: string }, b: { project: string }) => a.project.localeCompare(b.project);
  return { projects: [...projects].map(([project, rows]) => ({ project, candidates: rows })).sort(order), skipped: skipped.sort(order) };
}
