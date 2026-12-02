import { closeSync, constants, fstatSync, lstatSync, opendirSync, openSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { runtimeHome, runtimePath } from "./runtime.ts";
import type { VaultSpec, VmemConfig } from "./config.ts";
import type { AnalysisSnapshot } from "./analysis-types.ts";
import { analysisRead } from "./analysis-input.ts";
import { parseAnalysisYaml } from "./analysis-yaml.ts";
import { isDenied } from "./platform.ts";
import { sourceWorkspaceRoot } from "./source.ts";
import { WORK_SKIP_DIRS, workspaceFrontmatter, workspaceSource, workSkipped, type WorkspaceSnapshot } from "./workspace-graph.ts";

const CONFIG_SKIP = new Set([".git", "node_modules", ".venv", ".sync-conflicts", "archive", ".archive", "vault", "temp"]);
export const WORK_MAX_FILES = 50000;
/** Per-file bound for work docs that open with frontmatter (the only ones that can become nodes). */
export const WORK_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const WORK_MAX_TOTAL_BYTES = 128 * 1024 * 1024;
/** Bytes probed from every `.md` file to decide whether it opens with frontmatter; plain files are never read further. */
const PROBE_BYTES = 4;
/** Directory entries visited per walk (symlinks included), so a runaway tree fails explicitly instead of stalling. */
export const WORK_MAX_ENTRIES = 2_000_000;
const DEFAULT_ROOTS = ["scratchpad/memos", "scratchpad/temp"];
function object(value: unknown): Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
/** Filesystem-only snapshot. No directory or file symlinks are followed, including source stubs. */
/** Test-only overrides of the reader bounds; production callers pass nothing and get the exported constants. */
export interface WorkspaceLimits { files?: number; fileBytes?: number; bytes?: number; entries?: number }
export function workspaceInput(snapshot: AnalysisSnapshot, vault: VaultSpec, config: VmemConfig, limits: WorkspaceLimits = {}): WorkspaceSnapshot {
  const maxFiles = limits.files ?? WORK_MAX_FILES, maxFileBytes = limits.fileBytes ?? WORK_MAX_FILE_BYTES;
  const maxBytes = limits.bytes ?? WORK_MAX_TOTAL_BYTES, maxEntries = limits.entries ?? WORK_MAX_ENTRIES;
  const found = sourceWorkspaceRoot(vault);
  if (!found) throw new Error("workspace graph: vault requires a registry");
  const root = realpathSync(found);
  if (root !== found || lstatSync(found).isSymbolicLink() || !lstatSync(found).isDirectory()) throw new Error("workspace graph: work root must be a plain directory");
  const denied = (file: string) => isDenied(file, config.denyPaths ?? []);
  if (denied(root)) throw new Error("workspace graph: work root is denied");
  let filesRead = 0, bytesRead = 0, entriesSeen = 0;
  const stamps = new Map<string, string>();
  const stamp = (file: string) => { const stat = lstatSync(file, { bigint: true }); return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.mode].join(":"); };
  const remember = (file: string) => {
    const current = stamp(file), prior = stamps.get(file);
    if (prior !== undefined && prior !== current) throw new Error("workspace graph: input changed during snapshot");
    stamps.set(file, current);
  };
  /**
   * FRONTMATTER_RE needs `---` then whitespace at offset 0; a file that cannot match is skipped unread, as in the reference.
   * Every probed file counts once toward WORK_MAX_FILES and is stamped, so one that later gains frontmatter fails assertUnchanged.
   */
  const probed = new Set<string>();
  const opensWithFrontmatter = (file: string): boolean => {
    if (++filesRead > maxFiles) throw new Error("workspace graph: file count exceeds bound");
    probed.add(file);
    remember(file);
    let fd: number;
    try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
    try {
      if (!fstatSync(fd).isFile()) return false;
      const head = Buffer.alloc(PROBE_BYTES), n = readSync(fd, head, 0, PROBE_BYTES, 0);
      return n === PROBE_BYTES && head.subarray(0, 3).toString("latin1") === "---" && /\s/.test(String.fromCharCode(head[3]!));
    } finally { closeSync(fd); }
  };
  const read = (file: string, maximum = maxFileBytes): string => {
    // A probed work doc was already counted; other reads (configs) count here.
    if (!probed.has(file) && ++filesRead > maxFiles) throw new Error("workspace graph: file count exceeds bound");
    remember(file);
    const text = analysisRead(file, maximum);
    if (text === null) throw new Error("workspace graph: input disappeared");
    remember(file);
    bytesRead += Buffer.byteLength(text);
    if (bytesRead > maxBytes) throw new Error("workspace graph: total bytes exceed bound");
    return text;
  };
  let skipRoots = DEFAULT_ROOTS;
  const workspaceConfig = join(root, "workspace.config.yaml");
  try {
    const stat = lstatSync(workspaceConfig);
    if (stat.isFile() && !stat.isSymbolicLink() && !denied(workspaceConfig)) {
      const text = read(workspaceConfig, 1024 * 1024);
      let data: Record<string, unknown> = {};
      try { data = object(parseAnalysisYaml(text)); } catch { /* Reference falls back on malformed config. */ }
      const paths = object(data.paths), scratchpad = object(data.scratchpad), configured = String(paths.scratchpad ?? "").trim();
      let scratchRoot = "scratchpad";
      if (configured) {
        const expanded = configured === "~" ? runtimeHome() : configured.startsWith("~/") ? join(runtimeHome(), configured.slice(2)) : configured;
        const absolute = runtimePath(expanded), rel = relative(root, absolute);
        if (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel)) scratchRoot = rel.normalize("NFC").replace(/^\/+|\/+$/g, "");
        else scratchRoot = "";
      }
      if (scratchRoot) skipRoots = [String(scratchpad.memos_subdir || "memos"), String(scratchpad.temp_subdir || "temp")].map(dir => scratchRoot + "/" + dir.normalize("NFC").replace(/^\/+|\/+$/g, ""));
    }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const walk = (dir: string, skip: Set<string>, roots: string[], visit: (file: string, rel: string) => void): void => {
    if (realpathSync(dir) !== dir || denied(dir)) return;
    remember(dir);
    const handle = opendirSync(dir), children: { name: string; directory: boolean; file: boolean }[] = [];
    try {
      for (;;) {
        const entry = handle.readSync(); if (!entry) break;
        if (++entriesSeen > maxEntries) throw new Error("workspace graph: directory entry count exceeds bound");
        if (entry.isSymbolicLink()) continue;
        children.push({ name: entry.name, directory: entry.isDirectory(), file: entry.isFile() });
      }
    } finally { handle.closeSync(); }
    for (const entry of children) {
      const file = join(dir, entry.name);
      if (entry.file && !denied(file)) visit(file, relative(root, file).normalize("NFC"));
    }
    for (const entry of children) {
      const file = join(dir, entry.name), rel = relative(root, file).normalize("NFC");
      if (entry.directory && !skip.has(entry.name) && !workSkipped(rel, roots) && !denied(file)) walk(file, skip, roots, visit);
    }
    remember(dir);
  };
  const files: WorkspaceSnapshot["files"] = [], buSlugs = new Set<string>();
  walk(root, WORK_SKIP_DIRS, skipRoots, (file, path) => { if (path.endsWith(".md") && opensWithFrontmatter(file)) files.push({ path, text: read(file) }); });
  // The bu-config walk prunes fewer trees (it must see `.maru/`), like the reference's rglob, so it gets its own entry budget.
  entriesSeen = 0;
  walk(root, CONFIG_SKIP, [], (file, path) => {
    if (!path.endsWith("/bu-config.yaml") && path !== "bu-config.yaml") return;
    const text = read(file, 1024 * 1024);
    try {
      const data = object(parseAnalysisYaml(text)), slug = String(data.bu_id ?? "").replaceAll("[[", "").replaceAll("]]", "").trim();
      if (/^[a-z0-9][a-z0-9-]*$/.test(slug)) buSlugs.add(slug);
    } catch { /* Invalid bu config does not declare a hub. */ }
  });
  const plain = (candidate: string): "file" | "directory" | "missing" | "denied" => {
    const rel = relative(root, candidate);
    if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) return "missing";
    let current = root;
    for (const part of rel.split(sep)) {
      current = join(current, part);
      if (denied(current)) return "denied";
      try { const stat = lstatSync(current); if (stat.isSymbolicLink()) return "missing"; remember(current); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return "missing"; throw error; }
    }
    const stat = lstatSync(candidate);
    return stat.isFile() ? "file" : stat.isDirectory() ? "directory" : "missing";
  };
  const sourceTargets: WorkspaceSnapshot["sourceTargets"] = {};
  for (const note of snapshot.notes) {
    const raw = workspaceSource(workspaceFrontmatter(note.source));
    if (raw === undefined) continue;
    const norm = raw.endsWith(".md") ? raw.slice(0, -3) : raw;
    if (norm.split("/").some(part => WORK_SKIP_DIRS.has(part)) || workSkipped(norm, skipRoots)) continue;
    const file = plain(resolve(root, norm + ".md"));
    sourceTargets[norm] = file === "file" || file === "denied" ? file : plain(resolve(root, norm)) === "directory" ? "directory" : "missing";
  }
  const assertUnchanged = () => { for (const [file, expected] of stamps) if (stamp(file) !== expected) throw new Error("workspace graph: input changed during build"); };
  assertUnchanged();
  return { files, buSlugs: [...buSlugs].sort(), skipRoots, sourceTargets, assertUnchanged };
}
