import { runtimeEnv } from "./runtime.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { realPath, memoryGitArgv, memoryGitEnv } from "./platform.ts";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { CONFIG_FILE, MAX_CONFIG_BYTES, effectiveDomains, parseConfig, parsePii, parseVault, parseSpec, piiExtensions, readConfig, type VaultSpec, type SpecSourceSpec, type VmemConfig } from "./config.ts";
import { loosenedCells, piiPolicy, piiShorthand } from "./pii.ts";
export const LOCK_FILE = "config.lock";
interface RootGuard { home: string; fd: number; expectedRoot: string; active: boolean }
export const expectedRootContext = new AsyncLocalStorage<RootGuard>();

/** Optional request context for nested providers that already take the same registry lock. */
export function borrowExpectedRootLock(home: string): number | undefined {
  const current = expectedRootContext.getStore();
  if (!current?.active || current.home !== resolve(home)) return undefined;
  const held = fstatSync(current.fd), named = lstatSync(join(current.home, LOCK_FILE));
  if (!held.isFile() || !named.isFile() || held.dev !== named.dev || held.ino !== named.ino) {
    throw new Error("registry lock ownership changed; inspect the lock and retry after concurrent writes stop");
  }
  return current.fd;
}

const TEMP = /^\.config-[0-9a-f-]{36}\.tmp$/;
export interface LockOwner { pid: number; host: string; created: string }
export function loadRegistry(home: string): VmemConfig {
  const config = readConfig(home);
  if (config.home) throw new Error(`${join(home, CONFIG_FILE)}: redirected home cannot contain another home pointer`);
  return config;
}
/** Effective pii shorthand (`custom` for a mixed policy); the full matrix is `piiPolicy`. */
export function effectivePii(vault: VaultSpec): "allow" | "warn" | "deny" | "custom" { return piiShorthand(vault); }
function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
/**
 * Directory fsync makes the rename durable on Linux. On macOS fsync(2) on a directory
 * succeeds but does not force the drive cache (no F_FULLFSYNC); Windows cannot open
 * directories for fsync, so the rename is atomic but durability is left to the OS there.
 */
export function syncDirectory(dir: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === "win32") return false;
  const fd = openSync(dir, constants.O_RDONLY);
  try { fsyncSync(fd); return true; } finally { closeSync(fd); }
}
function mutate<T>(home: string, update: (config: VmemConfig) => T): T {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const lock = join(home, LOCK_FILE);
  const borrowed = borrowExpectedRootLock(home);
  let lockFd = borrowed;
  if (lockFd === undefined) {
    try { lockFd = openSync(lock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`${lock}: registry is locked by another writer; run \`vmem recover\` if no writer is running`, { cause: error });
      throw new Error(`${lock}: cannot create registry lock`, { cause: error });
    }
  }
  let temporary: string | undefined;
  let primary: unknown;
  let failed = false;
  try {
    const owner: LockOwner = { pid: process.pid, host: hostname(), created: new Date().toISOString() };
    if (borrowed === undefined) writeFileSync(lockFd, JSON.stringify(owner) + "\n");
    const config = loadRegistry(home), result = update(config);
    if (config.specs !== undefined) config.version = Math.max(config.version ?? 1, 2);
    if (config.vaults.some(vault => vault.domains !== undefined)) config.version = Math.max(config.version ?? 1, 3);
    if (config.vaults.some(vault => vault.canonTables !== undefined)) config.version = Math.max(config.version ?? 1, 4);
    if (config.defaultVault !== undefined || config.vaults.some(vault => vault.graph !== undefined)) config.version = Math.max(config.version ?? 1, 5);
    if (config.vaults.some(vault => vault.enrichment !== undefined)) config.version = Math.max(config.version ?? 1, 6);
    if (config.vaults.some(vault => vault.decide !== undefined)) config.version = Math.max(config.version ?? 1, 7);
    parseConfig(config);
    const text = JSON.stringify(config, null, 2) + "\n";
    if (Buffer.byteLength(text) > MAX_CONFIG_BYTES) throw new Error(`${join(home, CONFIG_FILE)}: serialized config exceeds 64 KiB`);
    const candidate = join(home, `.config-${randomUUID()}.tmp`);
    const fd = openSync(candidate, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    temporary = candidate;
    try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temporary, join(home, CONFIG_FILE));
    temporary = undefined;
    try { syncDirectory(home); }
    catch (error) { throw new Error(`${join(home, CONFIG_FILE)}: registry updated but directory fsync failed: ${message(error)}`, { cause: error }); }
    return result;
  } catch (error) {
    failed = true; primary = error;
    throw error;
  } finally {
    // Each cleanup is independent: a temp cleanup error must not strand our lock.
    const cleanupErrors: string[] = [];
    for (const [label, cleanup] of [
      ["temporary file", () => { if (temporary) unlinkSync(temporary); }],
      ["lock descriptor", () => { if (borrowed === undefined) closeSync(lockFd); }],
      [`lock retained at ${lock}`, () => { if (borrowed === undefined) unlinkSync(lock); }],
    ] as const) {
      try { cleanup(); } catch (error) { cleanupErrors.push(`${label}: ${message(error)}`); }
    }
    if (cleanupErrors.length) {
      const note = `cleanup failed (${cleanupErrors.join("; ")})`;
      // Keep the primary error as the thrown error and add the cleanup failure to it.
      if (failed && primary instanceof Error) primary.message = `${primary.message}; ${note}`;
      else if (!failed) throw new Error(`${home}: registry updated but ${note}`);
    }
  }
}
/** Upper bound for a lock owner record; larger files are treated as unreadable. */
const MAX_LOCK_BYTES = 4096;
function lockOwner(lock: string): LockOwner | undefined {
  try {
    const fd = openSync(lock, constants.O_RDONLY);
    let text: string;
    try {
      const buffer = Buffer.alloc(MAX_LOCK_BYTES + 1);
      let length = 0, read: number;
      while (length < buffer.length && (read = readSync(fd, buffer, length, buffer.length - length, null)) > 0) length += read;
      if (length > MAX_LOCK_BYTES) return undefined; // oversized: never trusted
      text = buffer.subarray(0, length).toString("utf8");
    } finally { closeSync(fd); }
    const value = JSON.parse(text) as Partial<LockOwner>;
    if (typeof value.pid === "number" && Number.isInteger(value.pid) && value.pid > 0 && typeof value.host === "string" && typeof value.created === "string") return value as LockOwner;
  } catch { /* unreadable or legacy lock */ }
  return undefined;
}
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}
export interface RecoveryReport {
  applied: boolean;
  lock: { path: string; state: "absent" | "live" | "stale" | "unknown"; owner?: LockOwner; removed: boolean };
  temporaryFiles: string[];
  removedTemporaryFiles: string[];
  blocked?: string;
}
/**
 * Crash recovery. Preview unless confirm. A lock is stale only when its owner record names this host
 * and a pid that no longer exists; live, foreign-host and unreadable locks are never removed.
 * Leftover `.config-<uuid>.tmp` files are removed only when no live or unknown lock is held.
 */
export function recoverRegistry(home: string, confirm = false): RecoveryReport {
  const path = join(home, LOCK_FILE);
  let entries: string[] = [];
  try { entries = readdirSync(home); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`${home}: cannot list registry home`, { cause: error }); }
  const temporaryFiles = entries.filter(name => TEMP.test(name)).sort();
  const report: RecoveryReport = { applied: false, lock: { path, state: "absent", removed: false }, temporaryFiles, removedTemporaryFiles: [] };
  if (entries.includes(LOCK_FILE)) {
    const owner = lockOwner(path);
    if (owner) report.lock.owner = owner;
    report.lock.state = !owner || owner.host !== hostname() ? "unknown" : alive(owner.pid) ? "live" : "stale";
  }
  if (report.lock.state === "live" || report.lock.state === "unknown") {
    report.blocked = report.lock.state === "live" ? "a live writer holds the lock" : "lock owner cannot be verified on this host; confirm no writer runs, then remove the lock manually";
    return report;
  }
  if (!confirm) return report;
  report.applied = true;
  if (report.lock.state === "stale") {
    // Re-check immediately before removal to narrow the window against a new writer.
    const again = lockOwner(path);
    if (!again || again.pid !== report.lock.owner?.pid || again.created !== report.lock.owner.created) { report.applied = false; report.blocked = "lock changed during recovery"; return report; }
    unlinkSync(path); report.lock.removed = true;
  }
  for (const name of temporaryFiles) {
    try { unlinkSync(join(home, name)); report.removedTemporaryFiles.push(name); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`${join(home, name)}: cannot remove temporary file`, { cause: error }); }
  }
  return report;
}
export function addVault(home: string, value: unknown): VaultSpec {
  const vault = parseVault(value);
  try { vault.path = realpathSync(vault.path); }
  catch (error) { throw new Error(`vault ${vault.id}: path ${vault.path} is unavailable`, { cause: error }); }
  const notes = join(vault.path, "notes");
  let isDir = false;
  try { isDir = statSync(notes).isDirectory(); } catch { /* reported below */ }
  if (!isDir) throw new Error(`vault ${vault.id}: ${vault.path} must contain notes directory`);
  if (realpathSync(notes) !== notes) throw new Error(`vault ${vault.id}: ${notes} must not be a symlink`);
  return mutate(home, config => {
    if ([...config.vaults, ...(config.specs ?? [])].some(v => v.id === vault.id)) throw new Error(`vault ${vault.id}: id already registered; use vmem vaults list and vmem specs list, then choose a unique id`);
    if (config.vaults.some(v => {
      if (v.path === vault.path) return true;
      try { return realpathSync(v.path) === vault.path; }
      catch (error) {
        if (["ENOENT", "ENOTDIR", "EACCES", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
        throw error;
      }
    })) throw new Error(`vault ${vault.id}: path ${vault.path} already registered`);
    config.vaults.push(vault);
    return vault;
  });
}
export function removeVault(home: string, id: string, confirm = false): { applied: boolean; vault: VaultSpec } {
  const remove = (config: VmemConfig) => {
    const vault = config.vaults.find(v => v.id === id);
    if (!vault) throw new Error(`${join(home, CONFIG_FILE)}: unknown vault id ${id}`);
    if (confirm) { config.vaults = config.vaults.filter(v => v.id !== id); if (config.defaultVault === id) delete config.defaultVault; }
    return { applied: confirm, vault };
  };
  return confirm ? mutate(home, remove) : remove(loadRegistry(home));
}
/** Show or change a vault's PII policy. Without `confirm` it previews; loosened cells are listed either way. */
export function setVaultPii(home: string, id: string, value: unknown, confirm = false) {
  const next = value === undefined ? undefined : parsePii(value);
  const change = (config: VmemConfig) => {
    const vault = config.vaults.find(v => v.id === id);
    if (!vault) throw new Error(`${join(home, CONFIG_FILE)}: unknown vault id ${id}`);
    const before = piiPolicy(vault);
    if (next === undefined) return { vault: id, pii: piiShorthand(vault), piiPolicy: before };
    // A replacement would drop policy members a newer vmem wrote and this build cannot carry over.
    const extensions = piiExtensions(vault.pii);
    if (extensions.length) throw new Error(`vault ${id}: PII policy has members this vmem does not know (${extensions.slice(0, 8).join(", ")}); change it with the newer vmem that wrote them`);
    const updated: VaultSpec = { ...vault, pii: next }, after = piiPolicy(updated);
    const loosened = loosenedCells(before, after), changed = JSON.stringify(before) !== JSON.stringify(after);
    if (confirm && changed) vault.pii = next;
    return { vault: id, applied: confirm && changed, changed, loosened, pii: piiShorthand(updated), piiPolicy: after, ...(confirm ? {} : { preview: true }) };
  };
  return confirm && next !== undefined ? mutate(home, change) : change(loadRegistry(home));
}
export function registryStatus(home: string) {
  const config = loadRegistry(home);
  return config.vaults.map(vault => {
    const base = { ...vault, domains: effectiveDomains(vault), pii: effectivePii(vault), piiPolicy: piiPolicy(vault) };
    try {
      const root = realpathSync(vault.path), notes = join(root, "notes");
      if (root !== vault.path || realpathSync(notes) !== notes || !statSync(notes).isDirectory()) throw new Error("changed");
      return { ...base, healthy: true };
    } catch { return { ...base, healthy: false, issue: "vault path or notes directory unavailable or changed" }; }
  });
}

/** Inspect only local git metadata, with inherited repository overrides removed and bounded output/time. */
function requireSpecRoot(path: string, env: NodeJS.ProcessEnv): void {
  const argv = memoryGitArgv(["-C", path, "rev-parse", "--show-toplevel"]);
  const result = spawnSync(argv[0]!, argv.slice(1), { env: memoryGitEnv({ ...env, GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" }, { repositoryIsolation: true }), encoding: "utf8", timeout: 5000, maxBuffer: 65536, stdio: ["ignore", "pipe", "pipe"] });
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    if (code === "ETIMEDOUT") throw new Error("spec source: git root check timed out after 5000 ms; retry and check for a locked repository or slow mount");
    if (code === "ENOBUFS") throw new Error("spec source: git root check output exceeded 64 KiB; inspect git -C <path> rev-parse --show-toplevel and repair unexpected output before retrying");
    throw new Error(`spec source: git could not run (${code ?? "spawn failure"}); install git or fix PATH, then retry the root check`);
  }
  if (result.status !== 0) {
    const firstLine = result.stderr.split(/\r?\n/, 1)[0]?.split(path).join("<path>").slice(0, 240) || "no diagnostic";
    throw new Error(`spec source: git refused the root check (exit ${result.status ?? "signal"}): ${firstLine}; inspect git -C <path> rev-parse --show-toplevel and repair the repository or ownership configuration`);
  }
  const root = result.stdout.replace(/\r?\n$/, "");
  if (root !== path) throw new Error(`spec source: selected path is inside a work tree but not its root; register the reported root ${root} with vmem specs add <id> <absolute-path>`);
}
export function addSpec(home: string, value: unknown, env: NodeJS.ProcessEnv = runtimeEnv()): SpecSourceSpec {
  const spec = parseSpec(value);
  try { spec.path = realPath(spec.path); }
  catch { throw new Error(`spec source ${spec.id}: path is unavailable; restore the repository or pass its existing absolute root to vmem specs add`); }
  requireSpecRoot(spec.path, env);
  return mutate(home, config => {
    if ([...config.vaults, ...(config.specs ?? [])].some(source => source.id === spec.id)) throw new Error(`spec source ${spec.id}: id already registered; use vmem specs list and vmem vaults list, then choose a unique id`);
    if ((config.specs ?? []).some(source => {
      if (source.path === spec.path) return true;
      try { return realPath(source.path) === spec.path; }
      catch (error) {
        if (["ENOENT", "ENOTDIR", "EACCES", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
        throw error;
      }
    })) throw new Error(`spec source ${spec.id}: path already registered; use vmem specs list to select its existing id`);
    (config.specs ??= []).push(spec);
    return spec;
  });
}
export function removeSpec(home: string, id: string, confirm = false): { applied: boolean; spec: SpecSourceSpec } {
  const remove = (config: VmemConfig) => {
    const spec = config.specs?.find(source => source.id === id);
    if (!spec) throw new Error(`unknown spec source id ${id}; use vmem specs list to select a registered id`);
    if (confirm) config.specs = config.specs!.filter(source => source.id !== id);
    return { applied: confirm, spec };
  };
  return confirm ? mutate(home, remove) : remove(loadRegistry(home));
}
export function specStatus(home: string, env: NodeJS.ProcessEnv = runtimeEnv()) {
  return (loadRegistry(home).specs ?? []).map(spec => {
    try {
      if (realPath(spec.path) !== spec.path) throw new Error("spec source path changed; restore the canonical repository root or unregister it with vmem specs remove <id>");
      requireSpecRoot(spec.path, env);
      return { ...spec, healthy: true };
    } catch (error) {
      const cause = error instanceof Error ? error.message : "spec source path inspection failed";
      return { ...spec, healthy: false, issue: `${cause}; restore a readable canonical root, or unregister it with vmem specs remove <id>` };
    }
  });
}

export interface SettingsChanges { defaultVault?: string; write?: VaultSpec["write"]; piiPatterns?: string[]; graphResolution?: number; enrichmentEnabled?: boolean }
export interface SettingsRequest { vault: string; changes: SettingsChanges; confirm?: boolean; fingerprint?: string }
export function settingsSnapshot(home: string, id: string) {
  const config = loadRegistry(home), vault = config.vaults.find(v => v.id === id);
  if (!vault) throw new Error("settings: vault is not registered; choose an id from vmem vaults list");
  return { home, vault: vault.id, defaultVaultExplicit: config.vaults.some(v => v.id === config.defaultVault), defaultVault: config.vaults.find(v => v.id === config.defaultVault)?.id ?? (config.vaults.find(v => v.kind === "personal") ?? config.vaults[0])?.id ?? null, write: vault.write, piiPatterns: config.piiPatterns ?? [], graphResolution: vault.graph?.resolution ?? 1, enrichmentEnabled: vault.enrichment?.enabled ?? false };
}
export function changeSettings(home: string, request: SettingsRequest) {
  if (!request || !request.changes || typeof request.changes !== "object" || Array.isArray(request.changes)) throw new Error("settings: changes must be an object; supply settings fields");
  if (typeof request.vault !== "string" || !request.vault) throw new Error("settings: vault id is missing; select a registered vault");
  const keys = Object.keys(request.changes);
  if (keys.some(k => (request.changes as unknown as Record<string, unknown>)[k] === undefined)) throw new Error("settings: undefined values are invalid; supply a value for each setting");
  if (!keys.length || keys.some(k => !["defaultVault", "write", "piiPatterns", "graphResolution", "enrichmentEnabled"].includes(k))) throw new Error("settings: missing or unknown changes; use defaultVault, write, piiPatterns, graphResolution or enrichmentEnabled");
  const evaluate = (config: VmemConfig, apply: boolean) => {
    const vault = config.vaults.find(v => v.id === request.vault);
    if (!vault) throw new Error("settings: vault is not registered; choose an id from vmem vaults list");
    const supplied = request.changes;
    const next = structuredClone(config), selected = next.vaults.find(v => v.id === request.vault)!;
    if (supplied.defaultVault !== undefined) {
      if (!next.vaults.some(v => v.id === supplied.defaultVault)) throw new Error("settings: default vault is not registered; choose an id from vmem vaults list");
      next.defaultVault = supplied.defaultVault;
    }
    if (supplied.write !== undefined) selected.write = supplied.write;
    if (supplied.piiPatterns !== undefined) next.piiPatterns = supplied.piiPatterns;
    if (supplied.graphResolution !== undefined) selected.graph = { ...selected.graph, resolution: supplied.graphResolution };
    if (supplied.enrichmentEnabled !== undefined) selected.enrichment = { ...selected.enrichment, enabled: supplied.enrichmentEnabled };
    try { parseConfig(next); } catch (error) { throw new Error(`settings: invalid change (${message(error)}); correct the settings and preview again`); }
    const effectiveDefault = config.vaults.find(v => v.id === config.defaultVault)?.id ?? (config.vaults.find(v => v.kind === "personal") ?? config.vaults[0])?.id;
    const changes: SettingsChanges = {};
    if (supplied.defaultVault !== undefined && supplied.defaultVault !== effectiveDefault) changes.defaultVault = supplied.defaultVault;
    if (supplied.write !== undefined && supplied.write !== vault.write) changes.write = supplied.write;
    if (supplied.piiPatterns !== undefined && JSON.stringify(supplied.piiPatterns) !== JSON.stringify(config.piiPatterns ?? [])) changes.piiPatterns = supplied.piiPatterns;
    if (supplied.graphResolution !== undefined && supplied.graphResolution !== (vault.graph?.resolution ?? 1)) changes.graphResolution = supplied.graphResolution;
    if (supplied.enrichmentEnabled !== undefined && supplied.enrichmentEnabled !== (vault.enrichment?.enabled ?? false)) changes.enrichmentEnabled = supplied.enrichmentEnabled;
    if (!Object.keys(changes).length) throw new Error("settings: no values changed; change a setting before previewing");
    // Rebuild from the current config so unchanged effective defaults are not written explicitly.
    const actual = structuredClone(config), target = actual.vaults.find(v => v.id === request.vault)!;
    if (changes.defaultVault !== undefined) actual.defaultVault = changes.defaultVault;
    if (changes.write !== undefined) target.write = changes.write;
    if (changes.piiPatterns !== undefined) actual.piiPatterns = changes.piiPatterns;
    if (changes.graphResolution !== undefined) target.graph = { ...target.graph, resolution: changes.graphResolution };
    if (changes.enrichmentEnabled !== undefined) target.enrichment = { ...target.enrichment, enabled: changes.enrichmentEnabled };
    const fingerprint = createHash("sha256").update(JSON.stringify([config, request.vault, changes])).digest("hex");
    if (apply && request.fingerprint !== fingerprint) throw new Error("settings: preview is stale or fingerprint is missing; run the preview again and confirm its fingerprint");
    if (apply) Object.assign(config, actual);
    return { applied: apply, fingerprint, changes };
  };
  return request.confirm ? mutate(home, config => evaluate(config, true)) : evaluate(loadRegistry(home), false);
}

export type SettingsSnapshot = ReturnType<typeof settingsSnapshot>;
export type SettingsResult = ReturnType<typeof changeSettings>;
