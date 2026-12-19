import { runtimeEnv, runtimeCwd } from "./runtime.ts";
import { applyEntry, createJsonMcpCodec, EntryRefusal, HOSTS, planEntry, readEntryReceipt, resolveHostPaths, undoEntry, type EntryReceipt, type HostFormat } from "@staix/agent-hosts";
import { chmodSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { shellWord } from "./text-output.ts";
import { installSkills, resolveHostSkillRoot, type SkillInstallReport } from "./skills-install.ts";
import { fileURLToPath } from "node:url";

/** Hosts whose MCP configuration `vmem setup` can register; `all` covers every user-level host (not agy). */
export const SETUP_TARGETS = ["claude", "codex", "kimi", "pi", "qwen", "jcode", "opencode", "gemini", "agy"] as const;
export type SetupTarget = typeof SETUP_TARGETS[number];
export type SetupMode = "dry-run" | "apply" | "undo";
export const SERVER_NAME = "vmem";
const MAX_HOST_CONFIG = 4 * 1024 * 1024;
export interface McpEntry { command: string; args: string[] }
export interface SetupAction { target: SetupTarget; file: string; change: "add" | "replace" | "unchanged" | "restore" | "remove" | "refused" | "none"; reason?: string; code?: string }
export interface ConsoleAction { file: string; module: string; change: "add" | "replace" | "unchanged" | "remove" | "none" | "refused"; reason?: string }
export interface SetupReport { mode: SetupMode; applied: boolean; entry: McpEntry; root?: InstallRoot; actions: SetupAction[]; console?: ConsoleAction; skills?: { target: SetupTarget; report?: SkillInstallReport; reason?: string; refused?: boolean }[]; notes: string[] }
export interface InstallRoot { path: string; version: string }

const MAX_PACKAGE_JSON = 64 * 1024;
/** Bounded plain-file read on one descriptor: links, FIFOs and other non-regular files are refused, never read. */
function readText(file: string, max = MAX_HOST_CONFIG): string | null {
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    if (code === "ELOOP") throw new Error(`${file}: expected a plain file (links are refused)`);
    throw error;
  }
  try {
    const stat = fstatSync(fd), limit = max >= 1024 * 1024 ? `${max / 1024 / 1024} MiB` : `${max / 1024} KiB`;
    if (!stat.isFile()) throw new Error(`${file}: expected a plain file (links are refused)`);
    if (stat.size > max) throw new Error(`${file}: exceeds ${limit}`);
    const buffer = Buffer.alloc(max + 1);
    let size = 0, n: number;
    while (size < buffer.length && (n = readSync(fd, buffer, size, buffer.length - size, null)) > 0) size += n;
    if (size > max) throw new Error(`${file}: exceeds ${limit}`);
    return buffer.subarray(0, size).toString("utf8");
  } finally { closeSync(fd); }
}
function atomicWrite(file: string, text: string | null): void {
  if (text === null) { unlinkSync(file); return; }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  let mode = 0o600;
  try { mode = statSync(file).mode & 0o777; } catch { /* new file */ }
  const temp = join(dirname(file), `.${SERVER_NAME}-setup-${randomUUID()}.tmp`);
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode);
  try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  try { renameSync(temp, file); } catch (error) { try { unlinkSync(temp); } catch { /* best effort */ } throw error; }
}
/** The PATH `bun` when it runs the same binary: a versioned real path (e.g. Homebrew Cellar) disappears on upgrade. */
export function stableRuntime(execPath: string = process.execPath, onPath: string | null = Bun.which("bun")): string {
  if (!onPath || !isAbsolute(onPath)) return execPath;
  try { return realpathSync(onPath) === realpathSync(execPath) ? onPath : execPath; } catch { return execPath; }
}
/** The root of the running install: the directory that holds `bin/`, `src/` and `package.json`. */
const OWN_ROOT = fileURLToPath(new URL("..", import.meta.url));
const compiledBuild = import.meta.dir.startsWith("/$bunfs/");
function isSuiteInstall(root: string): boolean {
  const [packages, tool, version, modules, scope, name] = resolve(root).split(sep).slice(-6);
  return packages === "pkgs" && tool === SERVER_NAME && /^\d+\.\d+\.\d+(?:[-+].+)?$/.test(version ?? "")
    && modules === "node_modules" && scope === "@staix" && name === "vault-mem";
}

export function defaultEntry(root?: string, compiled = compiledBuild): McpEntry {
  if (compiled && root === undefined) return { command: process.execPath, args: ["mcp"] };
  // An explicit --root selects an on-disk package. The compiled process is not a Bun interpreter.
  const command = compiled ? Bun.which("bun") : stableRuntime();
  if (!command || (compiled && realpathSync(command) === realpathSync(process.execPath))) {
    throw new Error("setup: --root needs a Bun interpreter on PATH. Install Bun or omit --root to register this executable.");
  }
  return { command, args: ["--smol", join(root ?? OWN_ROOT, "bin", "vmem.js"), "mcp"] };
}
/**
 * A vault-mem install root to register, such as `<install>/releases/<version>/`. It is resolved to its real
 * path, so a `current` link registers the release it names and an upgrade beside it never changes what running
 * hosts load.
 */
export function installRoot(root: string): InstallRoot {
  if (!isAbsolute(root)) throw new Error("setup: --root must be an absolute path");
  let path: string, text: string | null, pkg: { name?: unknown; version?: unknown };
  try { path = realpathSync(root); text = readText(join(path, "package.json"), MAX_PACKAGE_JSON); }
  catch (error) { throw new Error(`setup: ${root}: package.json is not readable (${error instanceof Error ? error.message : "read failed"})`); }
  if (text === null) throw new Error(`setup: ${root} has no package.json`);
  try { pkg = JSON.parse(text); } catch { throw new Error(`setup: ${root}: package.json is not valid JSON`); }
  if (!pkg || typeof pkg !== "object") throw new Error(`setup: ${root} is not a vault-mem install root`);
  if (pkg.name !== "@staix/vault-mem" || typeof pkg.version !== "string") throw new Error(`setup: ${root} is not a vault-mem install root`);
  try { if (!statSync(join(path, "bin", "vmem.js")).isFile()) throw new Error(); }
  catch { throw new Error(`setup: ${root} has no bin/vmem.js`); }
  return { path, version: pkg.version };
}
/** Remove a superseded legacy receipt after the host change committed; a failure is reported, never turned into a refusal. */
function retireLegacyReceipt(action: SetupAction, file: string): void {
  try { rmSync(file, { force: true }); }
  catch {
    // A later apply finds the package receipt and skips legacy lookup, so this file is not retried.
    const note = `the superseded legacy receipt could not be removed at ${file}; fix the receipt directory permissions and delete that file`;
    action.reason = action.reason ? `${action.reason}; ${note}` : note;
  }
}

/** Undo operates on the recorded host file even when OpenCode routing blocks a fresh apply plan. */
function installedPlugin(host: SetupTarget, receipt: EntryReceipt): string | undefined {
  const format: HostFormat = HOSTS[host].format;
  let entry: unknown;
  if (format.kind === "json") {
    entry = createJsonMcpCodec({ canonicalKey: format.key, aliases: format.aliases, entryName: SERVER_NAME, label: receipt.file }).read(receipt.after);
  } else {
    if (!receipt.after.bytes) return;
    entry = Bun.TOML.parse(Buffer.from(receipt.after.bytes, "base64").toString("utf8"));
    for (const key of [...format.table, SERVER_NAME]) entry = (entry as Record<string, unknown>)?.[key];
  }
  if (!entry || typeof entry !== "object") return;
  const { command, args } = entry as Record<string, unknown>;
  const argv = Array.isArray(command) ? command.slice(1) : args;
  if (Array.isArray(argv) && argv.length === 3 && argv[0] === "--smol" && argv[2] === "mcp" &&
      typeof argv[1] === "string" && isAbsolute(argv[1]) && argv[1].endsWith("/bin/vmem.js")) {
    return join(dirname(dirname(argv[1])), "src", "ui", "plugin.ts");
  }
}

/**
 * Plan, apply or undo vmem MCP registration. Dry-run writes nothing. Apply is idempotent, edits only
 * the `vmem` server entry and records the prior value. Undo restores that prior value only while the
 * entry is still the one setup installed; a later user edit is left alone and reported as refused.
 */
export function runSetup(target: string, mode: SetupMode, options: { home: string; env?: NodeJS.ProcessEnv; cwd?: string; entry?: McpEntry; root?: string }, compiled = compiledBuild): SetupReport {
  const env = options.env ?? runtimeEnv(), root = options.root === undefined ? undefined : installRoot(options.root);
  const entry = options.entry ?? defaultEntry(compiled && mode === "undo" ? undefined : root?.path, compiled);
  const undonePlugins = new Set<string>();
  if (target !== "all" && !(SETUP_TARGETS as readonly string[]).includes(target)) throw new Error(`setup: unknown target ${target}; use ${SETUP_TARGETS.join("|")}|all`);
  if (!isAbsolute(entry.command) || entry.args.some(arg => arg.includes("\0"))) throw new Error("setup: MCP command must be absolute");
  const receiptDir = resolve(options.home, "setup");
  const targets = target === "all" ? SETUP_TARGETS.filter(t => t !== "agy") : [target as SetupTarget];
  const report: SetupReport = { mode, applied: false, entry, ...(root ? { root } : {}), actions: [], skills: [], notes: [
    "Registers the stdio server `vmem mcp`; restart the host session to load it.",
    compiled ? "The console plugin requires the npm package or Suite install." :
      "Writes the acon console plugin manifest ($AGENTHUB_HOME/console/plugins/vmem.json); re-run setup after upgrading vmem.",
  ] };
  if (target === "all") report.notes.push("`all` covers user-level hosts; run `vmem setup agy` inside a workspace for Antigravity.");
  for (const name of targets) {
    const action: SetupAction = { target: name, file: "", change: "none" };
    report.actions.push(action);
    try {
      const paths = resolveHostPaths({
        home: env.HOME?.trim() || homedir(), env, hosts: [name],
        ...(name === "agy" ? { scopes: ["project"], workspaceRoot: resolve(options.cwd ?? runtimeCwd()) } : {}),
      });
      action.file = paths.paths[name]?.[0] ?? "";
      const selection = { host: name, paths, name: SERVER_NAME };
      const hostEntry = name === "opencode" ? { type: "local", command: [entry.command, ...entry.args], enabled: true } : { ...entry };
      const plan = planEntry({ ...selection, entry: mode === "undo" ? null : hostEntry });
      // undoEntry can return no-receipt before looking at suite ownership.
      if (plan.change === "refused" && plan.code === "suite-managed") {
        throw new EntryRefusal(plan.code, plan.reason, { file: plan.file });
      }
      if (mode === "undo") {
        const installed = compiled && !root ? readEntryReceipt({ ...selection, receiptDir }) : undefined;
        const plugin = installed && installedPlugin(name, installed);
        const undone = undoEntry({ ...selection, receiptDir });
        // An already absent entry can still have a matching receipt and a live console manifest.
        if (plugin && installed?.intent === undone.intent) undonePlugins.add(plugin);
        action.file = undone.file;
        action.change = undone.change === "restored" ? "restore" : undone.change === "removed" ? "remove" : "none";
        if (undone.code) {
          action.reason = {
            "no-receipt": "no setup receipt",
            "entry-already-absent": "vmem entry already absent; nothing restored",
            "entry-already-restored": "vmem entry already restored",
          }[undone.code];
        }
        if (undone.legacy) retireLegacyReceipt(action, undone.receipt);
        continue;
      }
      if (plan.change === "refused") throw new EntryRefusal(plan.code, plan.reason, { file: plan.file });
      action.file = plan.file;
      if (isSuiteInstall(root?.path ?? OWN_ROOT)) {
        throw new EntryRefusal("suite-managed", `${plan.file}: this vmem installation is managed by asuite; run asuite sync`, { file: plan.file });
      }
      action.change = plan.change;
      if (mode === "apply") {
        const applied = applyEntry(plan, { receiptDir, env });
        if (applied.supersedes) retireLegacyReceipt(action, applied.supersedes);
      }
    } catch (error) {
      action.change = "refused";
      action.reason = error instanceof Error ? error.message : "setup failed; inspect the host configuration and its permissions before retrying";
      if (error instanceof EntryRefusal) {
        action.code = error.code;
        if (error.code === "invalid-receipt") action.reason += "; inspect the receipt and check its permissions, or restore it before retrying setup";
        action.file = error.file ?? action.file;
        if (mode === "undo" && error.code === "suite-managed") {
          const workspace = name === "agy" ? ` --workspace ${shellWord(resolve(options.cwd ?? runtimeCwd()))}` : "";
          action.reason = `${action.file}: asuite manages this entry and the shared console manifest; both and any setup receipt are kept. For skill handover, run asuite sync --tools vmem --apply after undo. To remove the entry, run asuite sync --hosts ${name} --tools vmem --undo${workspace}, then rerun vmem setup ${name} --undo`;
        }
      }
    }
  }
  const suiteManaged = new Set(report.actions.filter(action => action.code === "suite-managed").map(action => action.target));
  for (const name of targets) {
    if (mode !== "undo" && suiteManaged.has(name)) {
      report.skills!.push({ target: name, reason: `skills are managed by asuite; if vmem marker copies remain, run vmem setup ${name} --undo, then run asuite sync --tools vmem --apply` });
      continue;
    }
    try {
      const resolved = resolveHostSkillRoot(name, env);
      if (!resolved) { report.skills!.push({ target: name, reason: "skills are not installed for this host; use vmem skills export <dir>" }); continue; }
      if ("reason" in resolved) { report.skills!.push({ target: name, reason: resolved.reason }); continue; }
      const skills = installSkills(resolved.root, mode, root?.path, root?.version, ["vmem", "setup", name, ...(root ? ["--root", root.path] : []), mode === "undo" ? "--undo" : "--apply"].map(shellWord).join(" "), resolved.recheck);
      if (resolved.linkedFrom) for (const item of skills.actions) item.reason = `via linked root ${resolved.linkedFrom} to ${skills.root}${item.reason ? `; ${item.reason}` : ""}`;
      report.skills!.push({ target: name, report: skills });
    } catch (error) { report.skills!.push({ target: name, refused: true, reason: error instanceof Error ? error.message : "skill setup failed; inspect the host configuration" }); }
  }
  if (suiteManaged.size === 0) {
    const undo = compiled && !root && mode === "undo" ? {
      plugins: undonePlugins,
      retry: join(receiptDir, "console-undo-" + createHash("sha256").update(JSON.stringify(report.actions.map(a => [a.target, a.file]))).digest("hex")),
    } : undefined;
    report.console = consoleManifest(mode, env, root?.path, compiled, undo);
  }
  else report.notes[1] = "Leaves the shared acon console manifest to asuite; run asuite sync --tools vmem --apply to refresh it.";
  report.applied = mode !== "dry-run" && ([...report.actions, report.console].some(a => a && !["none", "unchanged", "refused"].includes(a.change)) || report.skills!.some(s => s.report?.actions.some(a => ["install", "replace", "remove"].includes(a.change))));
  return report;
}

/** The acon plugin manifest: `{api, tool, module, sha256}` in the family home, dir 0700 and file 0600 as acon requires. */
export function consoleManifest(mode: SetupMode, env: NodeJS.ProcessEnv = runtimeEnv(), root: string = OWN_ROOT, compiled = compiledBuild,
  undo?: { plugins: ReadonlySet<string>; retry: string }): ConsoleAction {
  const family = env.AGENTHUB_HOME?.trim() ? resolve(env.AGENTHUB_HOME) : join(env.HOME?.trim() || homedir(), ".agenthub");
  const dir = join(family, "console", "plugins"), file = join(dir, "vmem.json");
  const module = join(root, "src", "ui", "plugin.ts");
  const action: ConsoleAction = { file, module, change: "none" };
  if (compiled && mode !== "undo") {
    return { ...action, change: "refused", reason: "The compiled executable has no console plugin on disk. Run setup from the npm package or use Suite to register it." };
  }
  try {
    // Apply acon's own loader rules (agent-console scanPlugins): the directory and manifest must be real, owned by you
    // and not writable by others. Kinds and owners are refused here; modes are fixed on apply.
    for (const [path, kind] of [[dir, "directory"], [file, "file"]] as const) {
      let info;
      try { info = lstatSync(path); } catch { continue; }
      if (kind === "directory" ? !info.isDirectory() : !info.isFile()) throw new Error(`${path}: acon needs a real ${kind}, not a link or other entry`);
      if (typeof process.getuid === "function" && info.uid !== process.getuid()) throw new Error(`${path}: owned by another user; acon refuses it`);
    }
    const text = readText(file);
    const current = text === null ? undefined : JSON.parse(text) as Record<string, unknown>;
    if (mode === "undo") {
      if (!current) { action.reason = "no manifest"; return action; }
      // Host undo consumes its receipt. If unlink fails, only this exact manifest may be retried.
      if (undo) {
        const { dev, ino, ctimeNs } = lstatSync(file, { bigint: true });
        const stamp = createHash("sha256").update(JSON.stringify([file, String(dev), String(ino), String(ctimeNs), text])).digest("hex");
        const retrying = readText(undo.retry, 64) === stamp;
        if (current.api !== 1 || current.tool !== SERVER_NAME || typeof current.module !== "string" || (!retrying && !undo.plugins.has(current.module))) {
          return { ...action, change: "refused", reason: "manifest points at another vmem install; use that install to undo it" };
        }
        action.module = current.module;
        try { unlinkSync(file); }
        catch (error) {
          if (!retrying) atomicWrite(undo.retry, stamp);
          throw new Error(`console manifest removal failed (${(error as NodeJS.ErrnoException).code}); check plugin directory permissions and retry the same setup undo`);
        }
        action.change = "remove";
        if (retrying) {
          try { unlinkSync(undo.retry); }
          catch { action.reason = `manifest removed; delete the unused retry record at ${undo.retry}`; }
        }
        return action;
      }
      if (current.module !== action.module) { action.change = "refused"; action.reason = "manifest points at another vmem install; left as is"; return action; }
      unlinkSync(file); action.change = "remove"; return action;
    }
    const next = { api: 1, tool: "vmem", module, sha256: createHash("sha256").update(readFileSync(module)).digest("hex") };
    const loose = (path: string, want: number) => { try { return (lstatSync(path).mode & 0o777) !== want; } catch { return false; } };
    const modesOk = !loose(dir, 0o700) && !loose(file, 0o600);
    if (isDeepStrictEqual(current, next) && modesOk) { action.change = "unchanged"; return action; }
    action.change = current ? "replace" : "add";
    if (!modesOk) action.reason = "permissions: plugin directory 0700, manifest 0600";
    if (mode === "apply") {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
      atomicWrite(file, JSON.stringify(next, null, 2) + "\n");
      chmodSync(file, 0o600);
    }
  } catch (error) {
    action.change = "refused"; action.reason = error instanceof Error ? error.message : "manifest write failed";
  }
  return action;
}
