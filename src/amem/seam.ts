import { spawnSync } from "node:child_process";
import { closeSync, constants, existsSync, fstatSync, lstatSync, opendirSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import { basename, join, posix, relative } from "node:path";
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
export interface AmemOptions { env?: NodeJS.ProcessEnv; home?: string; project?: string; cwd?: string; piiPatterns?: string[]; version?: string; /** For a list that cuts its titles to this length. */ titleChars?: number }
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
const MAX_ALIAS_LOG_BYTES = 64 * 1024 * 1024;
/** Whether the log of renamed projects exists and cannot be read. agent-mem reads that as "no renames", so a current key would go unchecked. */
function aliasLogFails(base: string): boolean {
  const file = join(base, "aliases.jsonl");
  try {
    if (!lstatSync(file, { throwIfNoEntry: false })) return false;
    const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile()) return true;
      // To the end, because agent-mem reads a log that fails halfway as an empty one too.
      const chunk = Buffer.alloc(64 * 1024);
      for (let total = 0; total <= MAX_ALIAS_LOG_BYTES;) { const read = readSync(fd, chunk); if (!read) return false; total += read; }
      return true;
    } finally { closeSync(fd); }
  } catch { return true; }
}
function requireAliasLog(base: string): void {
  if (aliasLogFails(base)) throw new Error("amem: the log of renamed projects (aliases.jsonl) in this memory home cannot be read; check that it is a regular file of at most 64 MiB that you may read, then run the command again");
}
/** Refuse a home that no promotion can use, before any store opens. Returns whether the home is split into shards. */
function checkHome(amem: Amem, base: string): boolean {
  if (!existsSync(base)) throw Object.assign(new Error("amem: this memory home does not exist; check AMEM_HOME, or set up agent-mem first"), { code: "AMEM_HOME_MISSING" });
  requireAliasLog(base);
  if (!existsSync(join(base, "shards.json"))) {
    if (amem.resolveProfile(base).kind !== "generation") throw new Error("amem: promotion requires a generation memory profile; run amem's migration first");
    return false;
  }
  if (linked(join(base, "projects"))) throw new Error("amem: the projects directory of this memory home is a symbolic link, which agent-mem does not follow; run amem doctor");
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
/** First agent-mem release whose merged read of a project's older keys covers shared entries too; earlier ones fail on them. */
export const AMEM_ALIAS_MIN_VERSION = "0.52.0";
/** The next step that a listing shows for a refusal with this code: fixed texts without a key. */
const NEXT: Record<string, string> = {
  AMEM_SHARD_LINK: "Run amem doctor: a memory shard that it needs is a symbolic link, which agent-mem does not follow.",
  AMEM_SHARD_LOST: "Run amem doctor: a memory shard that it needs has lost its generation.json.",
  AMEM_ALIAS_VERSION: `Update agent-mem to ${AMEM_ALIAS_MIN_VERSION} or later.`,
};
/** agent-mem follows no link inside its home, so nothing is asked through one. The home itself may be a link. */
const linked = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true;
/** Whether a shard has a curated store to open; a shard that lost its descriptor is refused instead of being read as absent. */
function usable(shard: string, label: string): boolean {
  if (linked(shard)) throw Object.assign(new Error(`amem: ${label} memory shard is a symbolic link, which agent-mem does not follow; run amem doctor before promoting from it`), { code: "AMEM_SHARD_LINK" });
  if (existsSync(join(shard, "generation.json"))) return true;
  if (AUTHORED.some(name => holds(join(shard, name)))) throw Object.assign(new Error(`amem: ${label} memory shard has lost its generation.json; run amem doctor before promoting from it`), { code: "AMEM_SHARD_LOST" });
  return false;
}
/** The directories that agent-mem keeps project shards in, by their hashed names, and links in place of one. */
function shardDirs(base: string): string[] {
  const root = join(base, "projects");
  return (existsSync(root) ? readdirSync(root, { withFileTypes: true }) : []).filter(entry => (entry.isDirectory() || entry.isSymbolicLink()) && /^[0-9a-f]{16}$/.test(entry.name)).map(entry => join(root, entry.name)).sort();
}
/** agent-mem's own discovery leaves out a shard with a larger project.json. */
const MAX_DESCRIPTOR_BYTES = 4096;
/**
 * The first of these keys' shards that agent-mem refuses by its own paths and descriptors, with the code of that refusal. Opening a store
 * proves nothing about one shard, because agent-mem reads the shared one with every project. The profile check also reads state of the whole
 * home, so it counts only where the shared shard passes it.
 */
function refusedShard(amem: Amem, base: string, keys: readonly string[]): { dir: string; code: string } | undefined {
  const refusal = (check: () => boolean): { code: string } | undefined => { try { return check() ? { code: "" } : undefined; } catch (error) { return { code: String((error as { code?: unknown } | null)?.code) }; } };
  const profile = (shard: { user: true } | { project: string }) => { amem.assertCuratedShardPaths(base, shard); amem.resolveShardProfile(base, shard); return false; };
  const home = refusal(() => !sharedUsable(base) || profile({ user: true }));
  for (const key of keys) {
    const dir = amem.shardDir(base, key), refused = refusal(() => {
      if (!usable(dir, "this project's")) return false;
      amem.assertCuratedShardLayout(base, { project: key });
      const descriptor = lstatSync(join(dir, "project.json"), { throwIfNoEntry: false });
      return !descriptor || descriptor.size > MAX_DESCRIPTOR_BYTES || amem.readShardDescriptor(base, basename(dir))?.key !== key || !home && profile({ project: key });
    });
    if (refused) return { dir, ...refused };
  }
  return undefined;
}
const sharedUsable = (base: string) => usable(join(base, "user"), "the shared");
/** Older keys that now mean `project`, without those the person archived or forgot. */
function activeAliases(amem: Amem, base: string, project: string): string[] { const state = amem.lifecycleResolver(base); return amem.aliasedKeys(base, project).filter(key => state(key) === "active"); }
/**
 * The store that holds one project's entries, or undefined when it has none yet; nothing is created. agent-mem decides in one merged
 * read what is current across the project's shard, the shards of its older keys and the shared one. Without a shard of its own, the first
 * older shard is the base of that read, and every row is handed on under `project`, so agent-mem screens the key that is shown.
 */
function openProject(amem: Amem, base: string, split: boolean, project: string, aliases: readonly string[], version: string): MemoryStore | undefined {
  const plain = { memoryDir: base, deferPromotions: true };
  if (aliases.length && !Bun.semver.satisfies(version, `>=${AMEM_ALIAS_MIN_VERSION}`)) throw Object.assign(new Error(`amem: this agent-mem cannot read the older keys of this project; update agent-mem to ${AMEM_ALIAS_MIN_VERSION} or later`), { code: "AMEM_ALIAS_VERSION" });
  const merged = (canonical: string) => aliases.length ? { ...plain, reconcile: { canonical, aliases: [project, ...aliases].filter(key => key !== canonical) } } : plain;
  if (!split) return new amem.MemoryStore(merged(project));
  // Ask about all of them first: opening a project's shard also opens the shared one, and in a v1 split agent-mem would start a damaged one afresh.
  const own = usable(amem.shardDir(base, project), "this project's"), shared = sharedUsable(base);
  const older = aliases.filter(key => usable(amem.shardDir(base, key), `the older key ${key}'s`));
  const first = own ? project : older[0];
  if (first === undefined) return shared ? amem.openShardStore({ ...merged(project), user: true }) : undefined;
  const store = amem.openShardStore({ ...merged(first), project: first });
  if (!aliases.length) return store;
  // The merged store reads the shared shard's links under one key only. Its own handle keeps those of the others.
  let user: MemoryStore | undefined;
  try { user = shared ? amem.openShardStore({ ...plain, user: true }) : undefined; }
  catch (error) { store.close(); throw error; }
  const keys = [project, ...aliases];
  return Object.create(store, {
    vaultEntries: { value: () => store.vaultEntries(first).map(row => ({ ...row, view: { ...row.view, project } })) },
    vaultLinks: { value: () => [...store.vaultLinks(first), ...keys.flatMap(key => user?.vaultLinks(key) ?? [])] },
    recordVaultLink: { value: (id: string, path: string, _project: string, rowHash: string) => {
      const key = keys.find(name => user?.vaultEntries(name).some(row => row.view.id === id));
      return user && key !== undefined ? user.recordVaultLink(id, path, key, rowHash) : store.recordVaultLink(id, path, first, rowHash);
    } },
    close: { value: () => { try { store.close(); } finally { user?.close(); } } },
  });
}
/**
 * The memory home's own policy, then the configured patterns. Newer agent-mem versions add the former to every read by themselves, older ones
 * do not. Two policies and not one list, because agent-mem limits the patterns of each. agent-mem compares them with the stored fields as
 * literal text. With `shown`, the home's own policy and the patterns as the regular expressions they are when vmem writes a note are also
 * matched against what promotion shows of an entry.
 */
async function homePolicy(amem: Amem, base: string, piiPatterns: readonly string[] = [], { shown = true, titleChars }: { shown?: boolean; titleChars?: number } = {}) {
  const expressions = shown ? piiPatterns.map(pattern => new RegExp(pattern)) : [], denied = shown ? await homeDenies(amem, base) : undefined;
  const host = { async screen(value: unknown) {
    if (!expressions.length && !denied) return true;
    const { shownTexts } = await import("../entry-text.ts"), texts = shownTexts(value, titleChars);
    return !denied?.(texts) && !texts.some(text => expressions.some(expression => expression.test(text) || expression.test(text.normalize("NFKC"))));
  } };
  return amem.configuredPolicy(base, undefined, { host: piiPatterns.length ? amem.createStandalonePolicy({ piiPatterns: [...piiPatterns], host }) : host });
}
/**
 * Whether a text matches the memory home's own `piiPatterns` or `denyPaths`, compared as agent-mem's policy does but without its built-in
 * rules: mining masks an email or a path in a captured row and keeps the row. Undefined when the home has neither. Throws when agent-mem
 * cannot use the configuration.
 */
async function homeDenies(amem: Amem, base: string): Promise<((texts: readonly string[]) => boolean) | undefined> {
  if (!existsSync(base)) return undefined;
  const { analysisRead } = await import("../analysis-input.ts");
  amem.configuredPolicy(base);
  const config = JSON.parse(analysisRead(join(realpathSync(base), "amem.config.json"), 64 * 1024) ?? "{}") as { piiPatterns?: string[]; denyPaths?: string[] };
  const patterns = (config.piiPatterns ?? []).map(amem.fold), denied = (config.denyPaths ?? []).map(path => posix.normalize(amem.fold(path)));
  if (!patterns.length && !denied.length) return undefined;
  const named = (text: string) => [text, amem.nodePath(text), ...amem.pathCandidates(text), ...text.split(/[\s"'`(){}\[\],;:=<>]+/)].filter(path => !!path).map(path => posix.normalize(path!));
  return texts => texts.map(amem.fold).some(text => patterns.some(pattern => text.includes(pattern)) || denied.length > 0 && named(text).some(path => denied.some(entry => path.includes(entry))));
}
/** Which version of the home's own configuration is in place, from the file's identity alone; its name and place are agent-mem's documented ones. */
function homeConfig(base: string): string {
  const stat = lstatSync(join(base, "amem.config.json"), { bigint: true, throwIfNoEntry: false });
  return stat ? [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(":") : "absent";
}
/** Open the curated store of one project. Listing and linking both require the generation profile. */
export async function openAmem(options: AmemOptions = {}): Promise<AmemSeam> {
  const amem = await loadAmem();
  const env = options.env ?? runtimeEnv(), base = options.home ?? sessionMemoryHome(amem, env);
  const key = options.project ?? sessionProjectKey(amem, options.cwd ?? runtimeCwd(), env);
  if (!key.trim() || key.length > 400) throw new Error("amem: invalid project key");
  const split = checkHome(amem, base);
  // A checkout or a request can still carry an older key; agent-mem's own commands read it as the current one.
  const project = amem.resolveAlias(base, key);
  amem.assertProjectActive(base, project);
  const policy = await homePolicy(amem, base, options.piiPatterns, { titleChars: options.titleChars });
  const store = openProject(amem, base, split, project, activeAliases(amem, base, project), options.version ?? amemVersion()), close = () => store?.close();
  if (store && store.profile.kind !== "generation") { close(); throw new Error("amem: promotion requires a generation memory profile; run amem's migration first"); }
  const selection = { project, policy };
  const bound = (): MemoryStore => {
    if (!store) throw new Error("amem: this project has no memory shard; list its candidates again before linking");
    return store;
  };
  return {
    project,
    home: base,
    async candidates(limit) { return store ? (await amem.vaultCandidates(store, { ...selection, ...(limit !== undefined ? { limit } : {}) })).map(view) : []; },
    async entry(id) {
      const rows = store && ID.test(id) ? store.vaultEntries(project).filter(row => row.view.id === id) : [];
      if (!store || !rows.length) return undefined;
      // The listing's own selection, asked about this entry alone: no link hides it and no limit cuts it off.
      const one: MemoryStore = Object.create(store, { vaultEntries: { value: () => rows }, vaultLinks: { value: () => [] } });
      const found = (await amem.vaultCandidates(one, selection)).find(value => value.id === id);
      return found && view(found);
    },
    linkedPath(id, path) { return store?.vaultLinks(project).find(row => row.target === id && (path === undefined || row.path === path))?.path; },
    // agent-mem's own link checks with only its final store write replaced, so this answer and recordLink's cannot differ.
    async checkLink(id, path) { await amem.recordVaultLink(Object.create(bound(), { recordVaultLink: { value: () => path } }), id, path, selection); },
    async recordLink(id, path) { return amem.recordVaultLink(bound(), id, path, selection); },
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
  // The current key of a renamed project cannot be checked, so nothing is verified.
  if (aliasLogFails(base)) return { texts, incomplete: true, supported: true };
  const policy = await homePolicy(amem, base, options.piiPatterns);
  const chunk = api.READ_CURATED_MAX_IDS ?? 256;
  let incomplete = false;
  for (let at = 0; at < wanted.length; at += chunk) {
    const result = await api.readCuratedEntries(base, wanted.slice(at, at + chunk), { policy });
    if (result.incomplete) incomplete = true;
    // agent-mem screens the key an entry was stored under. Ask about the current key of a renamed project too.
    for (const [id, entry] of result.entries) { const project = amem.resolveAlias(base, entry.project); if (project === entry.project || await policy.screen({ project })) texts.set(id, entry.text); }
  }
  return { texts, incomplete, supported: true };
}
export interface MineAmemRecord { source: "curated" | "capture"; kind: string; at: string; text: string; project: string }
/** `recordOutside*`: main-session `Record` rows below a truncated shard's read window, summed over shards; `Capped` and `Unavailable` count shards whose answer is a lower bound or absent. */
export interface MineAmemRead { records: MineAmemRecord[]; projects: string[]; screened: number; truncatedCapture: number; unreadable: number; malformedRecord: number; recordOutsideWindow: number; recordOutsideCapped: number; recordOutsideUnavailable: number }
const MINE_KINDS = new Set(["decision", "finding", "contract", "fail"]);
const MINE_EVENTS = new Set(["UserPromptSubmit", "observation", "summary", "Recap", "Compact", "Record"]);
/**
 * Skill mining input, read-only: curated entries (screened by agent-mem's policy for this home plus vmem's piiPatterns) and
 * capture rows (screened by the home's own patterns and deny paths; events UserPromptSubmit/observation/summary/Recap/Compact/Record) of every active project, or one. Opens nothing that does not
 * exist: an absent home, a capture-only shard or an unsplit home without curated logs yields no rows, never a new store.
 */
export async function readAmemForMining(options: { env?: NodeJS.ProcessEnv; project?: string; since: string; piiPatterns?: string[]; maxCaptureRows?: number }): Promise<MineAmemRead> {
  const amem = await loadAmem();
  const base = sessionMemoryHome(amem, options.env ?? runtimeEnv()), maxRows = options.maxCaptureRows ?? 20000;
  const out: MineAmemRead = { records: [], projects: [], screened: 0, truncatedCapture: 0, unreadable: 0, malformedRecord: 0, recordOutsideWindow: 0, recordOutsideCapped: 0, recordOutsideUnavailable: 0 };
  if (!existsSync(base)) return out;
  requireAliasLog(base);
  const config = homeConfig(base), policy = await homePolicy(amem, base, options.piiPatterns, { shown: false }), home = await homeDenies(amem, base);
  const { oneLine } = await import("../sample-text.ts");
  // A report shows a record as one line, where a phrase can match that a line break splits in the stored text.
  const denied = (texts: readonly string[]) => home !== undefined && home([...new Set(texts.flatMap(text => [text, oneLine(text)]))]);
  const captures = new Set<string>();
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
      // An older key of a renamed project: agent-mem opens the captures of the current key for it.
      const project = amem.resolveAlias(base, shard.key);
      if (!denied([shard.key, project])) out.projects.push(shard.key);
      const store: MemoryStore | undefined = shared ?? (sharded && existsSync(join(amem.shardDir(base, shard.key), "generation.json"))
        ? amem.openShardStore({ memoryDir: base, project: shard.key, deferPromotions: true, lifecycle: "ignore" }) : undefined);
      try {
        for (const { view } of store?.vaultEntries(shard.key) ?? []) {
          if (!MINE_KINDS.has(view.kind) || view.supersededBy || view.at < options.since) continue;
          if (!await policy.screen(view) || project !== view.project && !await policy.screen(project)) { out.screened++; continue; }
          const text = [view.title, view.text].filter(Boolean).join("\n");
          if (denied([text])) { out.screened++; continue; }
          out.records.push({ source: "curated", kind: view.kind, at: view.at, text, project: shard.key });
        }
      } catch { out.unreadable++; }
      finally { if (store && store !== shared) store.close(); }
      for (const dir of shard.machineDirs) {
        // agent-mem 0.24 keeps the curated brief cache in the machine directory, so a curated-only project has one without a capture database.
        const opened = `${basename(dir)} ${project}`;
        if (!existsSync(join(dir, "capture.db")) || captures.has(opened)) continue;
        captures.add(opened);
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
            // The row was screened when it was saved; the home's configuration can have changed since. Every stored value counts, also without text to mine.
            if (denied([project, ...Object.values(row).flat().filter(value => typeof value === "string")])) { out.screened++; continue; }
            const records: MineAmemRecord[] = [];
            if (row.event === "Record") {
              const parsed = amem.parseRecordLines(row.excerpt);
              if (parsed.incomplete || !parsed.records.length || Object.keys(parsed.drops).length) { out.malformedRecord++; continue; }
              for (const record of parsed.records) {
                // Anchors enter the same matching, screening, masking and byte bounds as the authored text.
                records.push({ source: "capture", kind: record.kind, at: row.at, text: [record.text, ...record.anchors].join("\n"), project });
              }
            } else if (row.excerpt.trim()) records.push({ source: "capture", kind: row.event, at: row.at, text: row.excerpt, project });
            if (denied(records.map(record => record.text))) out.screened++;
            else out.records.push(...records);
          }
        } catch { out.unreadable++; }
        finally { capture?.close(); }
      }
    }
  } finally { shared?.close(); }
  if (homeConfig(base) !== config) throw new Error("amem: the configuration of this memory home changed during the read; run the command again");
  return out;
}
export interface SkippedProject { project: string; cause: string; remedy: string }
/**
 * Candidates of every active project, each read as `--project` reads it. agent-mem's own cross-project listing leaves out the shared
 * entries of projects without a shard, and before 0.52.0 one unreadable project ends it.
 */
export async function allProjectCandidates(options: { env?: NodeJS.ProcessEnv; limit?: number; piiPatterns?: string[]; version?: string; titleChars?: number }): Promise<{ projects: { project: string; candidates: AmemCandidate[] }[]; skipped: SkippedProject[] }> {
  const amem = await loadAmem(), base = sessionMemoryHome(amem, options.env ?? runtimeEnv());
  const split = checkHome(amem, base), plain = { memoryDir: base, deferPromotions: true };
  // One policy for the whole listing: what an earlier project showed must still be allowed when the last one is read.
  const config = homeConfig(base), policy = await homePolicy(amem, base, options.piiPatterns, { titleChars: options.titleChars });
  const projects: { project: string; candidates: AmemCandidate[] }[] = [], skipped: SkippedProject[] = [];
  const shared = !split ? new amem.MemoryStore(plain) : sharedUsable(base) ? amem.openShardStore({ ...plain, user: true }) : undefined;
  try {
    // ponytail: this loads every shared long-tier entry to learn the project keys; agent-mem exports no key-only listing. Switch when it does.
    const sharedKeys = new Set((shared?.list({ tier: "long", limit: Number.MAX_SAFE_INTEGER }) ?? []).map(row => row.project));
    // The alias and lifecycle logs know keys whose shard agent-mem leaves out because it cannot read the project.json.
    const aliasMap = amem.effectiveAliases(base), state = amem.lifecycleResolver(base), older = new Map<string, string[]>();
    for (const [alias, key] of [...aliasMap].sort(([a], [b]) => a < b ? -1 : 1)) if (state(alias) === "active") older.set(key, [...(older.get(key) ?? []), alias]);
    const shards = amem.walkShards(base).map(shard => shard.key), logged = [...aliasMap.keys(), ...amem.lifecycleStates(base).keys()];
    const keys = new Set([...shards, ...sharedKeys, ...logged].map(key => aliasMap.get(key) ?? key));
    const known = new Set([...shards, ...keys, ...logged].map(key => amem.shardDir(base, key)));
    if (split) for (const dir of shardDirs(base)) if (!known.has(dir)) {
      let curated = true;
      try { curated = usable(dir, "this project's"); } catch { /* damaged, linked or unreadable: report it */ }
      if (curated) skipped.push({ project: relative(base, dir), cause: "curated-unavailable", remedy: `Run amem doctor: ${linked(dir) ? "this is a symbolic link, which agent-mem does not follow" : "the project.json of this shard is missing or cannot be read"}.` });
    }
    for (const project of [...keys].sort((a, b) => a.localeCompare(b))) {
      if (state(project) !== "active") continue;
      let opened: MemoryStore | undefined;
      const aliases = older.get(project) ?? [], names = [project, ...aliases];
      try {
        const sharded = split && names.filter(key => usable(amem.shardDir(base, key), "this project's")).length > 0;
        // A project that only captured has nothing to read.
        if (!sharded && !names.some(key => sharedKeys.has(key))) continue;
        if (sharded || aliases.length) opened = openProject(amem, base, split, project, aliases, options.version ?? amemVersion());
        const store = opened ?? shared;
        const rows = store ? await amem.vaultCandidates(store, { project, policy, ...(options.limit !== undefined ? { limit: options.limit } : {}) }) : [];
        if (rows.length) projects.push({ project, candidates: rows.map(view) });
      } catch (error) {
        // The home's own PII policy is no matter of one project. agent-mem's root does not export this class.
        if (error instanceof Error && error.constructor.name === "HostPolicyFloorError") throw error;
        const code = String((error as { code?: unknown } | null)?.code), shown = await policy.screen({ project });
        // A key that the policy withholds from the listing is not shown here either. A shard that agent-mem refuses by itself stands for it.
        const broken = shown || !split || code === "AMEM_ALIAS_VERSION" ? undefined : refusedShard(amem, base, names);
        skipped.push({ project: shown ? project : broken ? relative(base, broken.dir) : "(withheld)", cause: "curated-unavailable",
          remedy: NEXT[broken ? broken.code : code] ?? (shown ? "Run amem doctor, or list it alone with --project to see the reason." : "Run amem doctor.") });
      } finally { opened?.close(); }
    }
  } finally { shared?.close(); }
  if (homeConfig(base) !== config) throw new Error("amem: the configuration of this memory home changed during the listing; list the candidates again");
  return { projects, skipped };
}
