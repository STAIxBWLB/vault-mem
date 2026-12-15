import { borrowExpectedRootLock } from "./expected-root.ts";
/** Bounded, vault-bound local enrichment storage. No model is called here. */
import { closeSync, constants, fstatSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync, opendirSync, readSync, realpathSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { canonicalPath, isDenied } from "./platform.ts";
import { loadRegistry, LOCK_FILE, syncDirectory } from "./registry.ts";
import { MUTATION_LOCK } from "./writer.ts";
import { logBinding, matchesBinding } from "./vault-log.ts";
import { capturePublicationPath, cleanupOwnedFile, publishFile } from "./write-files.ts";
import type { VaultSpec, VmemConfig } from "./config.ts";

export const MAX_ENRICHMENT_STORE_BYTES = 128 * 1024 * 1024;
const DELTA_BYTES = 16 * 1024 * 1024;
const DELTA_FRAMES = 4096;
const FRAME_HEADER = 36; // uint32 length followed by the SHA-256 of the payload
export const MAX_ENRICHMENT_RECORDS = 50000;
export const MAX_EMBEDDING_DIMENSION = 4096;
export type EnrichmentKind = "embedding" | "summary" | "community-label" | "inferred-link" | "fact";
export interface EnrichmentProducer { skill: string; version: string; model: string }
export interface EnrichmentRecord { path: string; contentHash: string; kind: EnrichmentKind; producer: EnrichmentProducer; createdAt: string; value: unknown; valueDigest?: string }
export interface EnrichmentStore { schemaVersion: 1; binding: string; model?: string; dimension?: number; records: EnrichmentRecord[] }
function fail(message: string): never { throw new Error(`enrichment: ${message}`); }
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const within = (root: string, target: string) => { const r = relative(root, target); return r === "" || (!isAbsolute(r) && r !== ".." && !r.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)); };
const digest = /^[a-f0-9]{64}$/;
const kinds = new Set(["embedding", "summary", "community-label", "inferred-link", "fact"]);
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const text = (v: unknown, maximum: number) => typeof v === "string" && !!v.trim() && Buffer.byteLength(v) <= maximum && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(v);
function validVector(value: unknown, dimension: number): value is number[] {
  return Array.isArray(value) && value.length === dimension && value.every(n => typeof n === "number" && Number.isFinite(n)) && value.some(n => n !== 0);
}
/** Float32 encoding keeps a 1536-dimensional vector to exactly 8192 base64 bytes. */
function encodeVector(value: unknown, dimension: number): { encoding: "float32le"; data: string } {
  if (!validVector(value, dimension)) fail("embedding vector is invalid; supply finite nonzero values within the dimension limit");
  const bytes = Buffer.alloc(dimension * 4); let nonzero = false;
  for (let i = 0; i < dimension; i++) {
    const rounded = Math.fround(value[i]!);
    if (!Number.isFinite(rounded)) fail("embedding value overflows Float32; use finite Float32-range values");
    if (rounded !== 0) nonzero = true;
    bytes.writeFloatLE(rounded, i * 4);
  }
  if (!nonzero) fail("embedding becomes zero in Float32; provide a nonzero representable vector");
  return { encoding: "float32le", data: bytes.toString("base64") };
}
function decodeVector(value: unknown, dimension: number): number[] {
  if (Array.isArray(value)) { encodeVector(value, dimension); return value; } // unpublished v1 data
  if (!object(value) || Object.keys(value).sort().join(",") !== "data,encoding" || value.encoding !== "float32le" || typeof value.data !== "string" || value.data.length !== Math.ceil(dimension * 4 / 3) * 4) fail("sidecar vector encoding is invalid; inspect the local enrichment store");
  const bytes = Buffer.from(value.data, "base64");
  if (bytes.length !== dimension * 4 || bytes.toString("base64") !== value.data) fail("sidecar vector encoding is invalid; inspect the local enrichment store");
  const vector = Array.from({ length: dimension }, (_, i) => bytes.readFloatLE(i * 4));
  if (!validVector(vector, dimension)) fail("sidecar vector is invalid; inspect the local enrichment store");
  return vector;
}
export function isIntakeKind(kind: EnrichmentKind): kind is "fact" | "inferred-link" {
  return kind === "fact" || kind === "inferred-link";
}
function parseStore(value: unknown, binding: string, onRecord?: (record: EnrichmentRecord, bytes: number) => void): EnrichmentStore {
  if (!object(value) || Object.keys(value).some(k => !["schemaVersion", "binding", "model", "dimension", "records"].includes(k)) || value.schemaVersion !== 1 || value.binding !== binding || !Array.isArray(value.records) || value.records.length > MAX_ENRICHMENT_RECORDS) fail("sidecar metadata is invalid or bound to another vault; inspect the local enrichment store");
  if ((value.model === undefined) !== (value.dimension === undefined) || (value.model !== undefined && (!text(value.model, 256) || !Number.isSafeInteger(value.dimension) || (value.dimension as number) < 1 || (value.dimension as number) > MAX_EMBEDDING_DIMENSION))) fail("sidecar model metadata is invalid; inspect the local enrichment store");
  const seen = new Set<string>();
  for (const item of value.records) {
    if (!object(item) || Object.keys(item).some(k => !["path", "contentHash", "kind", "producer", "createdAt", "value", "valueDigest"].includes(k)) || typeof item.path !== "string" || !/^notes\/(?!\.)[^/\\\p{Cc}]+\.md$/u.test(item.path) || Buffer.byteLength(item.path) > 1024 || typeof item.contentHash !== "string" || !digest.test(item.contentHash) || typeof item.kind !== "string" || !kinds.has(item.kind) || !object(item.producer) || Object.keys(item.producer).sort().join(",") !== "model,skill,version" || !text(item.producer.skill, 128) || !text(item.producer.version, 128) || !text(item.producer.model, 256) || typeof item.createdAt !== "string" || Number.isNaN(Date.parse(item.createdAt)) || new Date(item.createdAt).toISOString() !== item.createdAt || !("value" in item)) fail("sidecar record is invalid; inspect the local enrichment store");
    const record = item as unknown as EnrichmentRecord;
    if (item.valueDigest !== undefined && (!isIntakeKind(record.kind) || typeof item.valueDigest !== "string" || !digest.test(item.valueDigest)))
      fail("sidecar value digest is invalid; inspect the local enrichment store");
    const key = recordKey(record);
    if (seen.has(key)) fail("sidecar contains duplicate records; inspect the local enrichment store");
    seen.add(key);
    if (item.kind === "embedding") {
      if (item.producer.model !== value.model || typeof value.dimension !== "number") fail("sidecar vector has a different model or dimension; inspect the local enrichment store");
      const decoded = decodeVector(item.value, value.dimension);
      if (onRecord) {
        const encoded = Array.isArray(item.value) ? { ...item, value: encodeVector(decoded, value.dimension) } : item;
        onRecord(item as unknown as EnrichmentRecord, Buffer.byteLength(JSON.stringify(encoded)));
      }
      item.value = decoded;
    } else if (onRecord) onRecord(item as unknown as EnrichmentRecord, Buffer.byteLength(JSON.stringify(item)));
  }
  return value as unknown as EnrichmentStore;
}
/** The canonical home, refused when denied or inside a registered vault root. */
function homeRoot(home: string, roots: VaultSpec[], denyPaths: string[], allowMissingRoots: boolean): string {
  const configured = resolve(home);
  if (isDenied(configured, denyPaths)) fail("home is denied; choose an allowed VMEM_HOME");
  let root: string;
  try { root = realpathSync(configured); } catch { return fail("home is unavailable; restore the configured VMEM_HOME and retry"); }
  let protectedRoots: string[];
  try {
    protectedRoots = roots.flatMap(v => {
      try { return [v.path, realpathSync(v.path)]; }
      catch (error) {
        if (allowMissingRoots && missing(error)) return [v.path, canonicalPath(v.path)];
        throw error;
      }
    });
  } catch { return fail("a registered vault root is unavailable; restore it or unregister it before using enrichment"); }
  if (isDenied(root, denyPaths) || protectedRoots.some(path => within(path, root))) fail("home is denied or inside a vault; choose an allowed VMEM_HOME outside all vaults");
  return root;
}
function location(home: string, vault: VaultSpec, roots: VaultSpec[], denyPaths: string[], create: boolean, allowMissingRoots = false) {
  const root = homeRoot(home, roots, denyPaths, allowMissingRoots);
  let stat: ReturnType<typeof lstatSync>;
  try { stat = lstatSync(vault.path); } catch { return fail("vault root is unavailable; inspect the registry and restore the vault"); }
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(vault.path) !== vault.path || isDenied(vault.path, denyPaths)) fail("vault root is linked, changed or denied; inspect the registry and policy");
  const binding = hash(JSON.stringify([vault.id, vault.path, stat.dev, stat.ino]));
  const dir = join(root, "enrichment"), stem = join(dir, binding);
  const legacy = `${stem}.json`, base = `${stem}.base`, delta = `${stem}.delta`, owner = `${stem}.owner`;
  if ([dir, legacy, base, delta, owner].some(file => isDenied(file, denyPaths))) fail("sidecar is denied; inspect configured deny paths");
  if (create) {
    try { mkdirSync(dir, { mode: 0o700 }); syncDirectory(root); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  checkSidecarDir(dir, create);
  return { root, dir, legacy, base, delta, owner, binding };
}
/** Returns false when the directory is absent and allowed to be. */
function checkSidecarDir(dir: string, required: boolean): boolean {
  try {
    const d = lstatSync(dir);
    if (!d.isDirectory() || d.isSymbolicLink() || (d.mode & 0o077) !== 0 || (typeof process.getuid === "function" && d.uid !== process.getuid())) fail("sidecar directory is linked or not private; inspect VMEM_HOME/enrichment");
    return true;
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT" || required) throw error; return false; }
}
type Location = ReturnType<typeof location>;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const identity = (stat: ReturnType<typeof fstatSync>): string => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
function stamp(file: string): string {
  try {
    const stat = lstatSync(file, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch (error) {
    if (missing(error)) return "missing";
    throw new Error("enrichment: sidecar identity cannot be read; inspect the local enrichment store", { cause: error });
  }
}
function checkSegment(fd: number, file: string, maximum: number) {
  const stat = fstatSync(fd), named = lstatSync(file);
  if (!stat.isFile() || !named.isFile() || stat.dev !== named.dev || stat.ino !== named.ino || stat.nlink !== 1 ||
      (stat.mode & 0o077) !== 0 || (typeof process.getuid === "function" && stat.uid !== process.getuid()) || stat.size > maximum) {
    fail("sidecar is linked, not private, changed or exceeds its byte limit; inspect the local enrichment store");
  }
  return stat;
}
function readSegment(loc: Location, file: string, maximum: number): Buffer | undefined {
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (missing(error)) return undefined; throw new Error("enrichment: sidecar cannot be read; inspect VMEM_HOME/enrichment", { cause: error }); }
  try {
    const captured = capturePublicationPath(loc.root, file);
    const before = checkSegment(fd, file, maximum);
    const bytes = Buffer.alloc(before.size + 1);
    let count = 0;
    while (count < bytes.length) {
      const n = readSync(fd, bytes, count, bytes.length - count, null);
      if (!n) break;
      count += n;
    }
    const after = checkSegment(fd, file, maximum);
    if (count !== before.size || identity(before) !== identity(after) || JSON.stringify(captured.parents) !== JSON.stringify(capturePublicationPath(loc.root, file).parents)) fail("sidecar changed during read; stop concurrent edits and retry");
    return bytes.subarray(0, count);
  } finally { closeSync(fd); }
}
function parseJson(raw: Buffer): unknown {
  const content = raw.toString("utf8");
  if (!Buffer.from(content).equals(raw)) fail("sidecar is not UTF-8; inspect the local enrichment store");
  try { return JSON.parse(content); } catch { return fail("sidecar is not valid JSON; inspect the local enrichment store"); }
}

const recordKey = (record: Pick<EnrichmentRecord, "path" | "kind" | "contentHash" | "valueDigest">) => JSON.stringify([record.path, record.kind, record.contentHash, record.valueDigest]);
interface DeltaFrame {
  binding: string;
  sequence: number;
  tombstones: string[]; // content hashes at record.path and record.kind
  dimension?: number;
  record: EnrichmentRecord;
}
function applyFrame(store: EnrichmentStore, records: Map<string, EnrichmentRecord>, sizes: Map<string, number>, frame: DeltaFrame): void {
  for (const contentHash of frame.tombstones) {
    const key = recordKey({ ...frame.record, contentHash });
    records.delete(key);
    sizes.delete(key);
  }
  const key = recordKey(frame.record);
  records.delete(key);
  records.set(key, frame.record);
  if (frame.dimension !== undefined) {
    store.model = frame.record.producer.model;
    store.dimension = frame.dimension;
  }
}
function liveBytes(store: EnrichmentStore, sizes: Map<string, number>, checkpoint?: number): number {
  let bytes = Buffer.byteLength(JSON.stringify({ ...store, records: [], checkpoint })) + Math.max(0, sizes.size - 1);
  for (const size of sizes.values()) bytes += size;
  return bytes;
}
function segmentStamps(loc: Location) {
  const baseStamp = stamp(loc.base), legacyStamp = stamp(loc.legacy), deltaStamp = stamp(loc.delta);
  if (legacyStamp !== "missing" && (baseStamp !== "missing" || deltaStamp !== "missing")) {
    fail("legacy and segmented sidecars coexist; stop older vmem installs, upgrade them, and inspect both stores before retrying");
  }
  return { baseStamp, legacyStamp, deltaStamp };
}
function readFile(loc: Location) {
  const { baseStamp, legacyStamp, deltaStamp } = segmentStamps(loc);
  const legacy = legacyStamp !== "missing";
  const base = readSegment(loc, legacy ? loc.legacy : loc.base, MAX_ENRICHMENT_STORE_BYTES);
  const raw = base ? parseJson(base) : { schemaVersion: 1, binding: loc.binding, records: [] };
  let checkpoint = 0;
  if (!legacy && object(raw) && Object.hasOwn(raw, "checkpoint")) {
    if (typeof raw.checkpoint !== "number" || !Number.isSafeInteger(raw.checkpoint) || raw.checkpoint < 0) fail("base checkpoint is invalid; inspect the local enrichment store");
    checkpoint = raw.checkpoint;
    delete raw.checkpoint;
  }
  const sizes = new Map<string, number>();
  const store = parseStore(raw, loc.binding, (record, bytes) => sizes.set(recordKey(record), bytes));
  const records = new Map(store.records.map(record => [recordKey(record), record]));
  if (liveBytes(store, sizes) > MAX_ENRICHMENT_STORE_BYTES) fail("sidecar exceeds the aggregate byte limit; reduce stored records before retrying");

  let sequence = checkpoint, previous: number | undefined, validBytes = 0, frames = 0;
  const delta = readSegment(loc, loc.delta, DELTA_BYTES) ?? Buffer.alloc(0);
  while (validBytes + FRAME_HEADER <= delta.length && frames < DELTA_FRAMES) {
    const length = delta.readUInt32BE(validBytes), end = validBytes + FRAME_HEADER + length;
    if (!length || end > delta.length) break;
    const payload = delta.subarray(validBytes + FRAME_HEADER, end);
    if (!createHash("sha256").update(payload).digest().equals(delta.subarray(validBytes + 4, validBytes + FRAME_HEADER))) break;
    const value = parseJson(payload);
    if (!object(value) || Object.keys(value).some(key => !["binding", "sequence", "tombstones", "dimension", "record"].includes(key)) ||
        value.binding !== loc.binding || !Number.isSafeInteger(value.sequence) || typeof value.sequence !== "number" || value.sequence < 1 ||
        !Array.isArray(value.tombstones) || !value.tombstones.every(key => typeof key === "string" && digest.test(key)) || !object(value.record)) {
      fail("checksummed delta frame metadata is invalid or bound to another vault; inspect the local enrichment store before retrying");
    }
    if (previous === undefined && value.sequence > checkpoint + 1) fail("delta is missing its base checkpoint; inspect the local enrichment store");
    if (previous !== undefined && value.sequence !== previous + 1) fail("checksummed delta frames are out of sequence; inspect the local enrichment store before retrying");
    const dimension = value.dimension, model = (value.record.producer as EnrichmentProducer | undefined)?.model;
    if ((value.record.kind === "embedding" && (typeof dimension !== "number" || (store.model !== undefined && (store.dimension !== dimension || model !== store.model)))) ||
        (value.record.kind !== "embedding" && dimension !== undefined)) {
      fail("checksummed delta frame model or dimension metadata differs from the store; inspect the local enrichment store before retrying");
    }
    const partial = { schemaVersion: 1, binding: loc.binding, records: [value.record], ...(dimension === undefined ? {} : { model, dimension }) };
    let size = 0;
    const record = parseStore(partial, loc.binding, (_, bytes) => { size = bytes; }).records[0]!;
    if (value.sequence > checkpoint) {
      const frame: DeltaFrame = { binding: loc.binding, sequence: value.sequence, tombstones: value.tombstones, dimension: dimension as number | undefined, record };
      applyFrame(store, records, sizes, frame);
      sizes.set(recordKey(record), size);
      sequence = value.sequence;
      if (records.size > MAX_ENRICHMENT_RECORDS) fail("sidecar exceeds the live record limit; inspect the local enrichment store");
    }
    previous = value.sequence;
    validBytes = end;
    frames++;
  }
  if (liveBytes(store, sizes) > MAX_ENRICHMENT_STORE_BYTES) fail("sidecar exceeds the aggregate byte limit; reduce stored records before retrying");
  if (stamp(loc.base) !== baseStamp || stamp(loc.legacy) !== legacyStamp || stamp(loc.delta) !== deltaStamp) fail("sidecar changed during read; stop concurrent edits and retry");
  store.records = [...records.values()];
  return { store, records, sizes, sequence, checkpoint, validBytes, frames, baseStamp, legacyStamp, deltaStamp, legacy };
}
export function readEnrichmentStore(home: string, vault: VaultSpec, roots: VaultSpec[], denyPaths: string[]): EnrichmentStore {
  return readFile(location(home, vault, roots, denyPaths, false)).store;
}
/** Metadata-only identity for invalidating in-process views after either segment changes. */
export function enrichmentStoreStamp(home: string, vault: VaultSpec, roots: VaultSpec[], denyPaths: string[]): string {
  const { baseStamp, legacyStamp, deltaStamp } = segmentStamps(location(home, vault, roots, denyPaths, false));
  return `${baseStamp}:${legacyStamp}:${deltaStamp}`;
}

function encodeRecord(record: EnrichmentRecord, dimension: number | undefined): EnrichmentRecord {
  return dimension === undefined ? record : { ...record, value: encodeVector(record.value, dimension) };
}
function encodeFrame(frame: DeltaFrame): Buffer {
  const payload = Buffer.from(JSON.stringify(frame));
  if (payload.length + FRAME_HEADER > DELTA_BYTES) fail("intake frame exceeds the delta byte limit; reduce the stored result before retrying");
  const bytes = Buffer.allocUnsafe(FRAME_HEADER + payload.length);
  bytes.writeUInt32BE(payload.length);
  createHash("sha256").update(payload).digest().copy(bytes, 4);
  payload.copy(bytes, FRAME_HEADER);
  return bytes;
}
function compact(loc: Location, store: EnrichmentStore, checkpoint: number, denyPaths: string[], kind: "rename" | "link" = "rename", verify: () => void = () => {}): void {
  const records = store.records.map(record => encodeRecord(record, record.kind === "embedding" ? store.dimension : undefined));
  const bytes = Buffer.from(JSON.stringify({ ...store, records, checkpoint }));
  if (bytes.length > MAX_ENRICHMENT_STORE_BYTES) fail("compacted sidecar exceeds the byte limit; reduce stored records before retrying");
  const captured = capturePublicationPath(loc.root, loc.base), temp = join(loc.dir, `.enrichment-${randomUUID()}.tmp`);
  if (isDenied(temp, denyPaths)) fail("temporary sidecar is denied; inspect configured deny paths");
  const out = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(out, bytes);
    fsyncSync(out);
    verify();
    publishFile(captured, { kind, temp }, () => {});
    // The checkpoint must be durable before the caller can discard the replayed prefix.
    syncDirectory(loc.dir);
  } finally {
    try { cleanupOwnedFile(temp, out); } catch (error) { if (!missing(error)) throw error; }
    finally { closeSync(out); }
  }
}
function openDelta(loc: Location, expected: string): number {
  const captured = capturePublicationPath(loc.root, loc.delta);
  if (stamp(loc.delta) !== expected) fail("delta changed before writing; stop concurrent edits and retry");
  const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const fd = openSync(loc.delta, flags | (expected === "missing" ? constants.O_CREAT | constants.O_EXCL : 0), 0o600);
  try {
    checkSegment(fd, loc.delta, DELTA_BYTES);
    if (JSON.stringify(captured.parents) !== JSON.stringify(capturePublicationPath(loc.root, loc.delta).parents) ||
        (expected !== "missing" && stamp(loc.delta) !== expected)) fail("delta changed before writing; stop concurrent edits and retry");
    return fd;
  } catch (error) { closeSync(fd); throw error; }
}

/** Validate complete metadata and vector shape before any side effects. */
export function validateEnrichmentRecord(record: EnrichmentRecord): void {
  if (!record || typeof record !== "object") fail("intake record is missing; supply a complete result");
  const provisional: EnrichmentStore = { schemaVersion: 1, binding: "0".repeat(64), records: [record] };
  if (record.kind === "embedding") {
    if (!object(record.producer) || !Array.isArray(record.value) || !validVector(record.value, record.value.length) || record.value.length < 1 || record.value.length > MAX_EMBEDDING_DIMENSION) fail("embedding is invalid; supply a producer and a finite nonzero vector");
    encodeVector(record.value, record.value.length);
    provisional.model = record.producer.model; provisional.dimension = record.value.length;
  }
  parseStore(provisional, provisional.binding);
}
/** Batch replay state, valid only while its caller holds both mutation and registry locks. */
export interface EnrichmentWriteSession {
  mutationFd: number;
  binding: string;
  valid: boolean;
  state: ReturnType<typeof readFile>;
  location: Location;
}

export function openEnrichmentWriteSession(home: string, vault: VaultSpec, config: VmemConfig, mutationFd: number): EnrichmentWriteSession {
  if (borrowExpectedRootLock(home) === undefined) fail("batch needs a registry lock; retry the intake batch");
  const loc = location(home, vault, config.vaults, config.denyPaths ?? [], false);
  return { mutationFd, binding: loc.binding, state: readFile(loc), location: loc, valid: true };
}

export function enrichmentSessionStore(session: EnrichmentWriteSession): EnrichmentStore {
  if (!session.valid) fail("batch sidecar state is uncertain; inspect the receipts before retrying remaining items");
  const { location: loc, state } = session;
  if (stamp(loc.base) !== state.baseStamp || stamp(loc.legacy) !== state.legacyStamp || stamp(loc.delta) !== state.deltaStamp)
    fail("batch sidecar changed after reservation; inspect the receipts and retry after concurrent changes stop");
  return state.store;
}

/** Serialize under the registry lock; callers must recheck the note hash before returning their receipt. */
export function writeEnrichmentRecord(home: string, vault: VaultSpec, record: EnrichmentRecord, validateCurrent: () => void, validateStore: (store: EnrichmentStore) => void = () => {}, heldMutation?: number, session?: EnrichmentWriteSession): { applied: true; issues: string[] } {
  validateEnrichmentRecord(record);
  heldMutation ??= session?.mutationFd;
  const config = loadRegistry(home), currentVault = config.vaults.find(v => v.id === vault.id);
  if (!currentVault || JSON.stringify(currentVault) !== JSON.stringify(vault)) fail("vault registration changed; reload settings and retry");
  if (!vault.enrichment?.enabled) fail("enrichment is disabled for this vault; enable it in settings first");
  location(home, vault, config.vaults, config.denyPaths ?? [], false);
  const binding = logBinding(vault, config), lock = join(resolve(home), LOCK_FILE);
  if (isDenied(lock, config.denyPaths ?? [])) fail("registry lock is denied; inspect configured deny paths");
  const mutation = join(vault.path, MUTATION_LOCK);
  if (isDenied(mutation, config.denyPaths ?? [])) fail("vault mutation lock is denied; inspect configured deny paths");
  let mutationFd: number;
  if (heldMutation !== undefined) mutationFd = heldMutation;
  else {
    try { mutationFd = openSync(mutation, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
    catch (error) { throw new Error("enrichment: vault mutation lock is unavailable; stop concurrent writers and inspect the lock", { cause: error }); }
  }
  const verifyMutation = () => {
    const held = fstatSync(mutationFd), named = lstatSync(mutation);
    if (!held.isFile() || named.isSymbolicLink() || held.dev !== named.dev || held.ino !== named.ino) fail("vault mutation lock ownership changed; inspect the lock before retrying");
  };
  let fd: number | undefined, borrowed: number | undefined, published = false, failure: unknown;
  const issues: string[] = [];
  try {
    if (heldMutation === undefined) { writeFileSync(mutationFd, JSON.stringify({ pid: process.pid, host: hostname(), created: new Date().toISOString() }) + "\n"); fsyncSync(mutationFd); }
    verifyMutation();
    borrowed = borrowExpectedRootLock(home);
    fd = borrowed;
    if (fd === undefined) {
      try { fd = openSync(lock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
      catch (error) { throw new Error("enrichment: registry lock is unavailable; stop concurrent writers and inspect the lock", { cause: error }); }
      writeFileSync(fd, JSON.stringify({ pid: process.pid, host: hostname(), created: new Date().toISOString() }) + "\n"); fsyncSync(fd);
    }
    const current = loadRegistry(home);
    if (!matchesBinding(current, vault.id, binding)) fail("vault binding or policy changed; reload settings and retry");
    validateCurrent();
    const denyPaths = current.denyPaths ?? [];
    const loc = location(home, vault, current.vaults, denyPaths, true);
    if (session && (borrowed === undefined || session.binding !== loc.binding || !session.valid))
      fail("batch sidecar binding or state changed; inspect the receipts before retrying");
    const state = session?.state ?? readFile(loc), { store } = state;
    if (stamp(loc.base) !== state.baseStamp || stamp(loc.legacy) !== state.legacyStamp || stamp(loc.delta) !== state.deltaStamp)
      fail("sidecar changed during intake; stop concurrent edits and retry");
    const records = session ? new Map(state.records) : state.records;
    const sizes = session ? new Map(state.sizes) : state.sizes;
    validateStore(store);
    const dimension = record.kind === "embedding" ? (record.value as number[]).length : undefined;
    if (dimension !== undefined && store.model !== undefined &&
        (store.model !== record.producer.model || store.dimension !== dimension)) fail("embedding model or dimension differs from this vault's sidecar; use the recorded model and dimension");
    if (state.sequence >= Number.MAX_SAFE_INTEGER) fail("delta sequence is exhausted; inspect the local enrichment store");
    const tombstones = isIntakeKind(record.kind) ? [] : store.records.filter(r => r.path === record.path && r.kind === record.kind).map(r => r.contentHash);
    const frame: DeltaFrame = { binding: loc.binding, sequence: state.sequence + 1, tombstones, dimension, record: encodeRecord(record, dimension) };
    const bytes = encodeFrame(frame), next = { ...store };
    const decoded = dimension === undefined ? record : { ...record, value: decodeVector(frame.record.value, dimension) };
    applyFrame(next, records, sizes, { ...frame, record: decoded });
    sizes.set(recordKey(record), Buffer.byteLength(JSON.stringify(frame.record)));
    if (records.size > MAX_ENRICHMENT_RECORDS) fail(`sidecar exceeds the live record limit; run vmem enrichment prune ${vault.id} before retrying`);
    if (liveBytes(next, sizes, frame.sequence) > MAX_ENRICHMENT_STORE_BYTES) fail(`sidecar exceeds the aggregate byte limit; run vmem enrichment prune ${vault.id} before retrying`);
    validateCurrent(); verifyMutation();
    if (stamp(loc.base) !== state.baseStamp || stamp(loc.legacy) !== state.legacyStamp) fail("base changed before writing; stop concurrent edits and retry");
    if (session) session.valid = false; // Never reuse cached state after an incomplete publication.
    if (state.legacy) {
      // Adopt the old file without rewriting its payload. Both names are valid as a zero-checkpoint base.
      publishFile(capturePublicationPath(loc.root, loc.base), { kind: "rename", temp: loc.legacy }, () => {});
      syncDirectory(loc.dir);
    }

    recordOwner(loc, vault.id, denyPaths);
    const delta = openDelta(loc, state.deltaStamp);
    try {
      let { validBytes, frames, checkpoint } = state;
      if (state.checkpoint > 0 && state.sequence === state.checkpoint) {
        // A crash may leave any prefix of the compacted delta. It is fully represented by the base.
        validBytes = frames = 0;
      } else if (validBytes + bytes.length > DELTA_BYTES || frames >= DELTA_FRAMES) {
        compact(loc, store, state.sequence, denyPaths);
        checkpoint = state.sequence;
        validBytes = frames = 0;
      }
      if (fstatSync(delta).size !== validBytes) {
        if (state.checkpoint > 0) syncDirectory(loc.dir);
        ftruncateSync(delta, validBytes);
      }
      writeFileSync(delta, bytes);
      published = true;
      fsyncSync(delta);
      if (state.deltaStamp === "missing") syncDirectory(loc.dir);
      validBytes += bytes.length;
      frames++;
      if (validBytes >= DELTA_BYTES || frames >= DELTA_FRAMES) {
        compact(loc, { ...next, records: [...records.values()] }, frame.sequence, denyPaths);
        ftruncateSync(delta, 0);
        fsyncSync(delta);
        checkpoint = frame.sequence;
        validBytes = frames = 0;
      }
      if (session) {
        session.state = { store: { ...next, records: [...records.values()] }, records, sizes, sequence: frame.sequence, checkpoint,
          validBytes, frames, ...segmentStamps(loc), legacy: false };
      }
    } finally { closeSync(delta); }
    if (session) session.valid = true;
    try { validateCurrent(); } catch { issues.push("source changed after the sidecar was published; inspect the note and regenerate the result"); }
    if (!matchesBinding(loadRegistry(home), vault.id, binding)) issues.push("vault binding or policy changed after publication; inspect the registry and sidecar before retrying");
  } catch (error) { failure = error; }
  finally {
    if (fd !== undefined && fd !== borrowed) {
      try { cleanupOwnedFile(lock, fd); } catch { issues.push("registry lock cleanup failed; inspect the lock before retrying"); }
      try { closeSync(fd); } catch { issues.push("registry lock close failed; inspect the lock before retrying"); }
    }
    if (heldMutation === undefined) {
      try { cleanupOwnedFile(mutation, mutationFd); } catch { issues.push("vault mutation lock cleanup failed; inspect the lock before retrying"); }
      try { closeSync(mutationFd); } catch { issues.push("vault mutation lock close failed; inspect the lock before retrying"); }
    }
  }
  if (!published && failure) {
    if (issues.length) throw new Error(`enrichment: sidecar was not published; ${issues.join("; ")}`, { cause: failure });
    throw failure;
  }
  if (!published) fail("sidecar was not published; inspect the local store before retrying");
  if (failure) issues.push("sidecar was published but finalization failed; inspect the local store before retrying");
  return { applied: true, issues };
}

function boundLocation(current: Location, binding: string, deny: string[]): Location {
  if (!digest.test(binding)) fail("invalid sidecar binding; use a digest from vmem doctor");
  const stem = join(current.dir, binding);
  const paths = { legacy: `${stem}.json`, base: `${stem}.base`, delta: `${stem}.delta`, owner: `${stem}.owner` };
  if (Object.values(paths).some(path => isDenied(path, deny))) fail("sidecar binding is denied; inspect the configured deny paths");
  return { ...current, ...paths, binding };
}

function ownerOf(loc: Location): string | undefined {
  const raw = readSegment(loc, loc.owner, 4096);
  if (!raw) return undefined;
  const record = parseJson(raw);
  if (!object(record) || Object.keys(record).sort().join(",") !== "binding,vault" ||
      record.binding !== loc.binding || typeof record.vault !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(record.vault))
    fail("sidecar owner metadata is invalid; inspect the local enrichment store");
  return record.vault;
}

function recordOwner(loc: Location, vault: string, deny: string[]): void {
  const owner = ownerOf(loc);
  if (owner === vault) return;
  if (owner !== undefined) fail("sidecar belongs to another vault; inspect the local enrichment store");
  const captured = capturePublicationPath(loc.root, loc.owner), temp = join(loc.dir, `.enrichment-${randomUUID()}.tmp`);
  if (isDenied(temp, deny)) fail("temporary sidecar is denied; inspect configured deny paths");
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(fd, JSON.stringify({ binding: loc.binding, vault }));
    fsyncSync(fd);
    publishFile(captured, { kind: "link", temp }, () => {});
    syncDirectory(loc.dir);
  } finally { try { cleanupOwnedFile(temp, fd); } finally { closeSync(fd); } }
}

export function enrichmentBindings(home: string, vault: VaultSpec, roots: VaultSpec[], deny: string[]) {
  const target = location(home, vault, roots, deny, false, true), bindings = new Set<string>();
  const targetOwner = ownerOf(target);
  if (targetOwner !== undefined && targetOwner !== vault.id) fail("current sidecar belongs to another vault; inspect the local enrichment store");
  return { target, sources: sidecarSources(target, deny) };
}

function sidecarSources(at: Location, deny: string[]): { binding: string; owner: string | undefined }[] {
  return sidecarStems(at).map(binding => ({ binding, owner: ownerOf(boundLocation(at, binding, deny)) }));
}

function sidecarStems(at: Location): string[] {
  const bindings = new Set<string>();
  let entries;
  try { entries = opendirSync(at.dir); } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
  try {
    for (let item = entries.readSync(), count = 0; item; item = entries.readSync()) {
      if (++count > 2048) fail("too many sidecar entries to inspect; inspect the local enrichment store");
      const match = /^([a-f0-9]{64})\.(base|delta|json)$/.exec(item.name);
      if (match) bindings.add(match[1]!);
    }
  } finally { entries.closeSync(); }
  return [...bindings].sort();
}

/** Sidecar bindings with no owner record, read from VMEM_HOME/enrichment without a registered vault. */
export function unownedEnrichmentBindings(home: string, roots: VaultSpec[], deny: string[]): { unowned: string[]; unverified: string[] } {
  const none = { unowned: [], unverified: [] };
  try { lstatSync(resolve(home)); } catch (error) { if (missing(error)) return none; throw error; }
  const root = homeRoot(home, roots, deny, true);
  const dir = join(root, "enrichment");
  if (isDenied(dir, deny)) fail("sidecar directory is denied; inspect configured deny paths");
  if (!checkSidecarDir(dir, false)) return none;
  const at: Location = { root, dir, legacy: "", base: "", delta: "", owner: "", binding: "" };
  const unowned: string[] = [], unverified: string[] = [];
  for (const binding of sidecarStems(at)) {
    // A denied binding refuses the whole inventory without naming it; unreadable owner metadata marks only its own binding.
    const loc = boundLocation(at, binding, deny);
    try { if (ownerOf(loc) === undefined) unowned.push(binding); }
    catch { unverified.push(binding); }
  }
  return { unowned, unverified };
}

export function snapshotEnrichmentRebind(target: Location, from: string, deny: string[]) {
  const source = boundLocation(target, from, deny);
  const state = readFile(source);
  const paths = [source.base, source.legacy, source.delta, source.owner].filter(path => stamp(path) !== "missing");
  if (!paths.length) fail("orphan sidecar is missing; inspect the local enrichment store");
  const fingerprint = hash(JSON.stringify([state.baseStamp, state.legacyStamp, state.deltaStamp, stamp(source.owner)]));
  return { paths, fingerprint, count: state.store.records.length };
}

export function stageEnrichmentRebind(target: Location, from: string, stage: string, deny: string[]): void {
  const source = boundLocation(target, from, deny), state = readFile(source);
  compact({ ...target, dir: dirname(stage), base: stage }, { ...state.store, binding: target.binding }, 0, deny, "link");
}

export function recordEnrichmentRebindOwner(target: Location, vault: string, deny: string[]): void {
  recordOwner(target, vault, deny);
}

export function readEnrichmentRebindTarget(target: Location): EnrichmentStore {
  return readFile(target).store;
}

export function enrichmentUsage(home: string, vault: VaultSpec, config: VmemConfig) {
  try {
    const { store, sizes, sequence } = readFile(location(home, vault, config.vaults, config.denyPaths ?? [], false));
    return { records: store.records.length, liveBytes: liveBytes(store, sizes, sequence), maxRecords: MAX_ENRICHMENT_RECORDS, maxBytes: MAX_ENRICHMENT_STORE_BYTES };
  } catch (error) {
    const system = (error as NodeJS.ErrnoException | undefined)?.code;
    const code = typeof system === "string" && /^E[A-Z0-9]+$/.test(system) ? system : "STORE_VALIDATION";
    return { issue: { code, message: error instanceof Error ? error.message : "unknown sidecar read failure" } };
  }
}

export type PruneReason = "missing" | "superseded" | "released";
interface PrunePage { reasons: (PruneReason | undefined)[]; deferredPaths: number }

export function pruneEnrichmentStore(home: string, vault: VaultSpec, config: VmemConfig,
  classify: (records: readonly EnrichmentRecord[], start: number) => PrunePage, check: () => void, expected?: string, cursor?: string) {
  const deny = config.denyPaths ?? [], loc = location(home, vault, config.vaults, deny, false);
  const state = readFile(loc), { store, sizes, sequence } = state;
  const generation = ({ baseStamp, legacyStamp, deltaStamp }: ReturnType<typeof segmentStamps>) =>
    hash(JSON.stringify([config, loc.binding, baseStamp, legacyStamp, deltaStamp]));
  const current = generation(state);
  // Only a path ordinal and a generation-bound digest leave the process.
  const cursorFor = (stamp: string, offset: number) => `p1.${offset}.${hash(JSON.stringify(["prune", stamp, offset]))}`;
  let start = 0;
  if (cursor !== undefined) {
    const match = /^p1\.([0-9]{1,5})\.[a-f0-9]{64}$/.exec(cursor);
    if (!match || cursor !== cursorFor(current, Number(match[1])))
      fail("prune cursor is invalid or stale; restart the preview without --cursor");
    start = Number(match[1]);
  }
  const page = classify(store.records, start);
  const fingerprintFor = (plan: PrunePage) => hash(JSON.stringify([current, start, plan.deferredPaths, plan.reasons]));
  const fingerprint = fingerprintFor(page), removed = { missing: 0, superseded: 0, released: 0 };
  const keptSizes = new Map(sizes);
  const kept = store.records.filter((record, i) => {
    const reason = page.reasons[i];
    if (!reason) return true;
    removed[reason]++;
    keptSizes.delete(recordKey(record));
    return false;
  });
  const before = { records: store.records.length, liveBytes: liveBytes(store, sizes, sequence) };
  const after = { records: kept.length, liveBytes: liveBytes(store, keptSizes, sequence) };
  const coverage = { budgetExhausted: page.deferredPaths > 0, deferredPaths: page.deferredPaths };
  const result = (applied: boolean, stamp: string) => {
    // Untouched paths form the same suffix after a checkpoint, even when the entire page disappears.
    const nextCursor = coverage.budgetExhausted && (applied || kept.length === store.records.length)
      ? cursorFor(stamp, new Set(kept.map(record => record.path)).size - page.deferredPaths) : null;
    return { vault: vault.id, fingerprint, applied, before, after, removed, coverage, nextCursor };
  };
  check();
  if (expected === undefined) return result(false, current);
  if (borrowExpectedRootLock(home) === undefined) fail("prune needs the registry lock; retry through vmem enrichment prune");
  if (expected !== fingerprint) fail("prune fingerprint is stale; request a new prune preview");
  if (before.records === after.records) return result(true, current);
  let baseStamp = state.baseStamp, legacyStamp = state.legacyStamp;
  const verify = () => {
    check();
    if (stamp(loc.base) !== baseStamp || stamp(loc.legacy) !== legacyStamp || stamp(loc.delta) !== state.deltaStamp ||
        fingerprintFor(classify(store.records, start)) !== fingerprint)
      fail("sidecar or note retention changed before prune publication; request a new preview");
  };
  if (state.legacy) {
    verify();
    publishFile(capturePublicationPath(loc.root, loc.base), { kind: "rename", temp: loc.legacy }, () => {});
    syncDirectory(loc.dir);
    baseStamp = stamp(loc.base);
    legacyStamp = "missing";
  }
  // Keep the old delta as a replayable prefix until this checkpoint is durable.
  // The next normal intake discards that prefix before appending new work.
  compact(loc, { ...store, records: kept }, sequence, deny, "rename", verify);
  return result(true, coverage.budgetExhausted ? generation(segmentStamps(loc)) : current);
}
