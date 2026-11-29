import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { VaultSpec, VmemConfig } from "../config.ts";
import { isDenied } from "../platform.ts";
import { capturePublicationPath, cleanupOwnedFile, publishFile } from "../write-files.ts";
import type { GraphLayoutRequest, LayoutGraphPage } from "./panel-types.ts";

export const MAX_LAYOUT_NODES = 10_000;
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_POSITION_MAGNITUDE = 1e6;
type Positions = LayoutGraphPage["positions"];
export interface SavedGraphLayout {
  savedRevision: string;
  savedAt: string;
  positions: Positions;
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function layoutParams(layout: GraphLayoutRequest): LayoutGraphPage["params"] {
  return layout.kind === "semantic" ? { k: layout.k, minScore: layout.minScore } : null;
}

export function graphLayoutRequest(input: unknown): GraphLayoutRequest {
  const { kind, k, minScore, ...extra } = object(input);
  if (!Object.keys(extra).length) {
    if (kind === "structural" && Object.keys(object(input)).length === 1) return { kind };
    if (kind === "semantic" && typeof k === "number" && Number.isInteger(k) && k >= 1 && k <= 20
      && typeof minScore === "number" && Number.isFinite(minScore) && minScore >= 0 && minScore <= 1) return { kind, k, minScore };
  }
  throw new Error("graph layout is invalid; choose structural or semantic with k 1..20 and minScore 0..1");
}

const validRevision = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}(?![\s\S])/.test(value);
const coordinate = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= MAX_POSITION_MAGNITUDE;
function parsePositions(input: unknown): Positions {
  const { id, x, y } = object(input);
  if (!Array.isArray(id) || !Array.isArray(x) || !Array.isArray(y) || id.length !== x.length || id.length !== y.length || id.length > MAX_LAYOUT_NODES)
    throw new Error("graph layout columns are invalid; send equal-length id, x and y arrays with at most 10000 entries");
  const ids = new Set<string>(), positions: Positions = { id: [], x: [], y: [] };
  for (let i = 0; i < id.length; i++) {
    const node: unknown = id[i], left: unknown = x[i], top: unknown = y[i];
    if (typeof node !== "string" || node.length === 0 || ids.has(node))
      throw new Error("graph layout contains empty or duplicate node ids; send one position per graph node id");
    if (!coordinate(left) || !coordinate(top))
      throw new Error("graph layout contains invalid coordinates; send finite x and y values between -1000000 and 1000000");
    ids.add(node); positions.id.push(node); positions.x.push(left); positions.y.push(top);
  }
  return positions;
}

const inspect = (cause?: unknown) => new Error("graph layout cache is linked, changed, unreadable or not private; inspect VMEM_HOME/graph-layouts and retry", { cause });
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const owned = (stat: Stats) => (stat.mode & 0o077) === 0 && (typeof process.getuid !== "function" || stat.uid === process.getuid());
const identity = (stat: Stats) => `${stat.dev}:${stat.ino}`;
function statPath(path: string) {
  try { return lstatSync(path); } catch (error) { if (missing(error)) return undefined; throw inspect(error); }
}
function inside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
}

function location(home: string, vault: VaultSpec, config: VmemConfig, layout: GraphLayoutRequest) {
  if (!/^[a-z][a-z0-9-]{0,31}(?![\s\S])/.test(vault.id))
    throw new Error("graph layout vault id is invalid; select a registered vault");
  const configured = resolve(home);
  let root: string, roots: string[];
  try { root = realpathSync(configured); }
  catch (cause) { throw new Error("graph layout home is unavailable; restore VMEM_HOME and retry", { cause }); }
  const homeStat = statPath(root);
  if (!homeStat?.isDirectory()) throw new Error("graph layout home is not a directory; restore VMEM_HOME and retry");
  try { roots = config.vaults.map(item => realpathSync(item.path)); }
  catch (cause) { throw new Error("graph layout cannot resolve a registered vault root; restore the vault or unregister it and retry", { cause }); }
  const vaultStat = statPath(vault.path);
  if (!vaultStat?.isDirectory() || realpathSync(vault.path) !== vault.path)
    throw new Error("graph layout vault root is linked or changed; inspect the registered vault path");
  const binding = JSON.stringify([vault.path, identity(vaultStat)]);
  const parent = join(root, "graph-layouts"), dir = join(parent, vault.id);
  const filename = layout.kind === "semantic" ? `${layout.kind}-k${layout.k}-s${layout.minScore}.json` : `${layout.kind}.json`;
  const file = join(dir, filename);
  const denyPaths = config.denyPaths ?? [];
  if ([configured, root, parent, dir, file, vault.path].some(path => isDenied(path, denyPaths)) || roots.some(path => inside(path, root) || inside(path, dir) || inside(parent, path)))
    throw new Error("graph layout cache path is denied or overlaps a vault; use an allowed VMEM_HOME outside registered vaults");
  const checkRoot = () => {
    const current = statPath(root);
    if (!current?.isDirectory() || identity(current) !== identity(homeStat)) throw inspect();
  };
  return { root, parent, dir, file, denyPaths, checkRoot, binding };
}

function privateDirectories(loc: ReturnType<typeof location>, create: boolean) {
  loc.checkRoot();
  const bindings = new Map<string, string>();
  for (const directory of [loc.parent, loc.dir]) {
    let stat = statPath(directory);
    if (!stat && create) {
      try { mkdirSync(directory, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw inspect(error); }
      stat = statPath(directory);
    }
    if (!stat && !create) return undefined;
    if (!stat?.isDirectory() || !owned(stat)) throw inspect();
    bindings.set(directory, identity(stat));
  }
  return () => {
    loc.checkRoot();
    for (const [directory, expected] of bindings) {
      const stat = statPath(directory);
      if (!stat?.isDirectory() || !owned(stat) || identity(stat) !== expected) throw inspect();
    }
  };
}

export function readGraphLayout(home: string, vault: VaultSpec, config: VmemConfig, layout: GraphLayoutRequest): SavedGraphLayout | undefined {
  const loc = location(home, vault, config, layout), check = privateDirectories(loc, false);
  if (!check) return undefined;
  const named = statPath(loc.file);
  if (!named) return undefined;
  if (!named.isFile() || !owned(named) || named.nlink !== 1 || named.size > MAX_BYTES) throw inspect();
  try {
    const fd = openSync(loc.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || !owned(stat) || stat.nlink !== 1 || stat.size > MAX_BYTES || identity(named) !== identity(stat)) throw inspect();
      const bytes = Buffer.alloc(stat.size);
      for (let offset = 0; offset < bytes.length;) {
        const length = readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (!length) throw inspect();
        offset += length;
      }
      const after = fstatSync(fd);
      if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) throw inspect();
      check();
      const { schema, binding, savedRevision, savedAt, positions } = object(JSON.parse(bytes.toString("utf8")));
      if (schema !== 1 || !validRevision(savedRevision) || typeof savedAt !== "string" || !Number.isFinite(Date.parse(savedAt))) throw inspect();
      if (binding !== loc.binding) return undefined;
      return { savedRevision, savedAt, positions: parsePositions(positions) };
    } finally { closeSync(fd); }
  } catch (error) { throw inspect(error); }
}

export function saveGraphLayout(home: string, vault: VaultSpec, config: VmemConfig, input: unknown): void {
  const { revision, layout, params, positions: columns } = object(input);
  if (!validRevision(revision)) throw new Error("graph layout revision is invalid; send the revision from the graph snapshot");
  if (layout === "structural" && params !== null) throw new Error("graph layout structural parameters are invalid; send params as null");
  const { k, minScore, ...extra } = object(params);
  if (layout === "semantic" && Object.keys(extra).length) throw new Error("graph layout semantic parameters are invalid; send only k and minScore");
  const request = graphLayoutRequest(layout === "semantic" ? { kind: layout, k, minScore } : { kind: layout });
  const positions = parsePositions(columns);
  const loc = location(home, vault, config, request);
  const data = JSON.stringify({ schema: 1, binding: loc.binding, savedRevision: revision, savedAt: new Date().toISOString(), positions });
  if (Buffer.byteLength(data) > MAX_BYTES) throw new Error("graph layout exceeds 16 MiB; send fewer positions and retry");
  const temp = join(loc.dir, `.${randomUUID()}.tmp`);
  if (isDenied(temp, loc.denyPaths)) throw new Error("graph layout temporary file is denied; inspect configured deny paths and retry");
  const check = privateDirectories(loc, true)!;
  const validateTarget = () => {
    check();
    const target = statPath(loc.file);
    if (target && (!target.isFile() || !owned(target) || target.nlink !== 1)) throw inspect();
  };
  let fd: number | undefined, published = false;
  try {
    validateTarget();
    const path = capturePublicationPath(loc.root, loc.file);
    fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    writeFileSync(fd, data);
    fsyncSync(fd);
    validateTarget();
    publishFile(path, { kind: "rename", temp }, () => { published = true; });
  } catch (cause) {
    if (published) throw new Error("graph layout was published but its path changed; inspect VMEM_HOME/graph-layouts before retrying", { cause });
    throw inspect(cause);
  } finally {
    if (fd !== undefined) {
      try {
        if (!published) { check(); cleanupOwnedFile(temp, fd); }
      } catch { /* Preserve a replacement or a temporary file in a moved directory. */ }
      finally { closeSync(fd); }
    }
  }
}
