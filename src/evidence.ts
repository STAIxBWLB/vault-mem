import { createHash } from "node:crypto";
import fs, { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { unenforceablePii, type VaultSpec, type VmemConfig } from "./config.ts";
import { loosenedCells, piiPolicy } from "./pii.ts";
import { screenContent } from "./write-validation.ts";
import { parseFrontmatter } from "./frontmatter.ts";
import { canonicalPath, isDenied } from "./platform.ts";
import { sameVaultSourceDenied, sourceReferences, sourceWorkspaceRoot, vaultSourceTarget, type SourceReference } from "./source.ts";
import { MAX_NOTE_BYTES, h2Sections } from "./vault-index.ts";

/** Version-1 evidence entry: quoted bytes that occur in one version of one source. Not a claim of truth. */
export interface EvidenceEntry { source: string; sha256: string; quote: string; section?: string }
export const EVIDENCE_SCHEMA_VERSION = 1;
export const MAX_EVIDENCE_ENTRIES = 16, MAX_EVIDENCE_BYTES = 16 * 1024, MAX_QUOTE_BYTES = 2048, MAX_SECTION_BYTES = 1024;
export type EvidenceStatus = "verified" | "stale" | "missing" | "ambiguous" | "unverified_external" | "unsupported" | "verified_amem" | "mismatch_amem" | "verified_sibling_vault";
export type EvidenceReason = "sha_mismatch" | "source_not_found" | "quote_not_found" | "section_not_found" | "section_ambiguous" | "quote_ambiguous"
  | "outside_vault" | "denied" | "oversized" | "invalid_utf8" | "not_a_file" | "unresolved_source_root" | "invalid_metadata" | "external_reference" | "read_budget" | "pii_screen"
  | "amem_entry_absent" | "amem_index_incomplete" | "amem_lookup_unsupported" | "changed_during_read";
export interface EvidenceResult {
  index: number;
  source: string | null;
  kind: SourceReference["kind"] | null;
  section?: string;
  expectedSha256: string | null;
  observedSha256?: string;
  status: EvidenceStatus;
  reason?: EvidenceReason;
  /** Zero-based UTF-8 byte offsets of the single match in the full source file. */
  match?: { start: number; end: number };
  matches?: number;
}
export interface EvidenceReport {
  schemaVersion: 1;
  vault: string;
  note: { path: string; sha256: string };
  evidence: EvidenceResult[];
  truncated: false;
}

const KEYS = new Set(["source", "sha256", "quote", "section"]);
const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const bytes = (text: string) => Buffer.byteLength(text);

/** One entry's problem, or the entry. `sources` are the note's normalized source references. */
function entryProblem(value: unknown, sources: Set<string>): string | EvidenceEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "entry must be an object";
  const entry = value as Record<string, unknown>;
  for (const key of Object.keys(entry)) if (!KEYS.has(key)) return `unknown key ${key.slice(0, 32)}`;
  if (typeof entry.source !== "string") return "source must be a string";
  let ref: SourceReference;
  try { [ref] = sourceReferences(entry.source) as [SourceReference]; } catch { return "source must be one valid source reference"; }
  if (!sources.has(ref.value)) return "source must also be listed in the note source field";
  if (typeof entry.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(entry.sha256)) return "sha256 must be 64 lowercase hex characters";
  if (typeof entry.quote === "string" && !entry.quote.isWellFormed()) return "quote must be well-formed Unicode (no unpaired surrogates)";
  if (typeof entry.section === "string" && !entry.section.isWellFormed()) return "section must be well-formed Unicode (no unpaired surrogates)";
  if (typeof entry.quote !== "string" || !entry.quote || bytes(entry.quote) > MAX_QUOTE_BYTES) return `quote must be 1..${MAX_QUOTE_BYTES} UTF-8 bytes`;
  if (entry.section !== undefined && (typeof entry.section !== "string" || !entry.section.trim() || /[\r\n]/.test(entry.section) || bytes(entry.section) > MAX_SECTION_BYTES)) return `section must be one exact H2 heading <=${MAX_SECTION_BYTES} bytes`;
  return { source: ref.value, sha256: entry.sha256, quote: entry.quote, ...(entry.section !== undefined ? { section: entry.section as string } : {}) };
}
function noteSources(source: unknown): Set<string> {
  try { return new Set(source === undefined ? [] : sourceReferences(source).map(ref => ref.value)); } catch { return new Set(); }
}
/** The first schema problem of an `evidence` field, or undefined when valid. Used by write validation. */
export function evidenceProblem(value: unknown, source: unknown): string | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_EVIDENCE_ENTRIES) return `evidence must be a list of 1..${MAX_EVIDENCE_ENTRIES} entries`;
  if (bytes(JSON.stringify(value)) > MAX_EVIDENCE_BYTES) return `evidence must serialize to at most ${MAX_EVIDENCE_BYTES} bytes`;
  const sources = noteSources(source);
  for (const [index, item] of value.entries()) {
    const found = entryProblem(item, sources);
    if (typeof found === "string") return `evidence[${index}]: ${found}`;
  }
  return undefined;
}
/** Parse evidence leniently: valid entries, or the problem per entry. A non-list or oversized field is one problem. */
export function parseEvidence(value: unknown, source: unknown): { entries: (EvidenceEntry | { problem: string })[]; problem?: string } {
  if (value === undefined) return { entries: [] };
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_EVIDENCE_ENTRIES || bytes(JSON.stringify(value)) > MAX_EVIDENCE_BYTES)
    return { entries: [], problem: `evidence must be a list of 1..${MAX_EVIDENCE_ENTRIES} entries within ${MAX_EVIDENCE_BYTES} bytes` };
  const sources = noteSources(source);
  return { entries: value.map(item => { const found = entryProblem(item, sources); return typeof found === "string" ? { problem: found } : found; }) };
}

export interface EvidenceReadBudget { remainingBytes: number; remainingFiles: number }
/** Workspace reads use absolute paths. Same-vault assertion reads use separate, versioned keys. */
export type EvidenceReads = Map<string, ReturnType<typeof boundedRead>>;
type PageMemo = { reads: EvidenceReads; ids: readonly string[] };

// A server's ctime can lag the reader's clock. Only use local timestamps for
// cache admission. Unknown mounts still get normal, budgeted verification.
// Linux magic.h: ext, XFS, Btrfs, tmpfs and overlayfs.
const localLinuxTypes = new Set([0xef53, 0x58465342, 0x9123683e, 0x01021994, 0x794c7630]);
function localClock(file: string, fd: number): boolean {
  try {
    if (process.platform === "linux") return localLinuxTypes.has(fs.statfsSync(`/proc/self/fd/${fd}`).type);
    // Darwin assigns type numbers at boot. Compare with the system volume.
    return process.platform === "darwin" && fs.statfsSync(file).type === fs.statfsSync("/").type;
  } catch { return false; }
}

// A write and a same-size overwrite can share a kernel timestamp tick. Never admit
// bytes read in that window, even if the *next* lookup happens much later.
const waitedForTick = new WeakSet<EvidenceReads>();
function stableForReuse(ctimeNs: bigint, reads: EvidenceReads): boolean {
  const changed = Number(ctimeNs / 1000000n);
  const age = Date.now() - changed;
  if (ctimeNs % 1000000000n === 0n) return age >= 2000;
  const guardMs = 20;
  if (age >= guardMs) return true;
  // Allow the first freshly created source one bounded wait before reading it.
  // Later fresh sources and clocks ahead of ours use normal budgeted reads.
  if (age < 0 || waitedForTick.has(reads)) return false;
  waitedForTick.add(reads);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, guardMs - age);
  return Date.now() - changed >= guardMs;
}

/** Reopen on every URI reference so even a hit must pass the current file and path checks. */
function boundedRead(file: string, budget?: EvidenceReadBudget, bound?: (fd: FileId) => boolean, memo?: PageMemo): Buffer | "not_a_file" | "oversized" | "read_budget" | "drift" | "changed_during_read" {
  if (!memo && budget && budget.remainingBytes <= 0) return "read_budget";
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile()) return "not_a_file";
    if (stat.size > MAX_NOTE_BYTES) return "oversized";
    const size = Number(stat.size);
    const key = memo && localClock(file, fd) && stableForReuse(stat.ctimeNs, memo.reads)
      ? JSON.stringify([file, memo.ids, size, String(stat.mtimeNs), String(stat.ctimeNs)]) : undefined;
    const cached = key && memo?.reads.get(key);
    let data: Buffer;
    if (Buffer.isBuffer(cached)) data = cached;
    else {
      if (budget && (budget.remainingBytes <= 0 || size > budget.remainingBytes)) return "read_budget";
      if (budget) budget.remainingBytes -= size;
      const buffer = Buffer.alloc(size); let read = 0;
      while (read < size) { const n = readSync(fd, buffer, read, size - read, null); if (!n) break; read += n; }
      data = buffer.subarray(0, read);
    }
    if (bound && !bound(stat)) return "drift";
    const after = fstatSync(fd, { bigint: true });
    if (memo) {
      if (data.length !== size || after.size !== stat.size || after.mtimeNs !== stat.mtimeNs || after.ctimeNs !== stat.ctimeNs) return "changed_during_read";
      if (key && !cached) memo.reads.set(key, data);
    } else if (after.size !== stat.size) return "oversized";
    return data;
  } finally { closeSync(fd); }
}
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Resolve a workspace-relative path reference to a flat `notes/*.md` of `vault`, or the reason it is not one. */
type Resolved = { ok: true; path: string } | { ok: false; reason: EvidenceReason };
function resolveVaultNote(vault: VaultSpec, root: string, value: string, denyPaths: readonly string[]): Resolved {
  const lexical = resolve(root, value);
  if (isDenied(canonicalPath(lexical), [...denyPaths]) || isDenied(value, [...denyPaths])) return { ok: false, reason: "denied" };
  let real: string, vaultReal: string;
  try { vaultReal = realpathSync(vault.path); } catch { return { ok: false, reason: "source_not_found" }; }
  try { real = realpathSync(lexical); } catch { return { ok: false, reason: "source_not_found" }; }
  const notes = join(vaultReal, "notes") + sep;
  if (!real.startsWith(notes) || real.slice(notes.length).includes(sep) || !/^[^/\\]+\.md$/.test(real.slice(notes.length))) return { ok: false, reason: "outside_vault" };
  if (isDenied(real, [...denyPaths])) return { ok: false, reason: "denied" };
  try { if (lstatSync(real).isSymbolicLink()) return { ok: false, reason: "outside_vault" }; } catch { return { ok: false, reason: "source_not_found" }; }
  return { ok: true, path: real };
}
/** Literal occurrence count (overlapping) and the first index, capped at two. */
function occurrences(haystack: string, needle: string): { count: number; first: number } {
  const first = haystack.indexOf(needle);
  if (first < 0) return { count: 0, first };
  return { count: haystack.indexOf(needle, first + 1) < 0 ? 1 : 2, first };
}

/** Verify one parsed entry. Only a budgeted assertion page shares same-vault URI reads. */
export function verifyEvidenceEntry(vault: VaultSpec, entry: EvidenceEntry, index: number, denyPaths: readonly string[] = [], reads?: EvidenceReads, budget?: EvidenceReadBudget): EvidenceResult {
  const ref = sourceReferences(entry.source)[0]!;
  const base: EvidenceResult = { index, source: ref.value, kind: ref.kind, ...(entry.section !== undefined ? { section: entry.section } : {}), expectedSha256: entry.sha256, status: "unsupported" };
  const target = ref.kind === "url" ? vaultSourceTarget(ref.value) : undefined;
  if (target?.vault === vault.id) {
    const local = { ...base, kind: "path" as const };
    if (sameVaultSourceDenied(vault, ref.value, [...denyPaths])) return { ...local, reason: "denied" };
    const data = siblingNote(vault, target.stem, denyPaths, budget ?? { remainingFiles: 1, remainingBytes: MAX_NOTE_BYTES }, undefined, budget && reads);
    if (typeof data === "string") return data === "source_not_found"
      ? { ...local, status: "missing", reason: data } : { ...local, reason: data };
    let text: string;
    try { text = utf8.decode(data); } catch { return { ...local, reason: "invalid_utf8" }; }
    return matchSource(local, data, text, entry);
  }
  if (ref.kind !== "path") return { ...base, status: "unverified_external", reason: "external_reference" };
  if (budget) {
    if (budget.remainingFiles <= 0 || budget.remainingBytes <= 0) return { ...base, reason: "read_budget" };
    budget.remainingFiles--;
  }
  const root = sourceWorkspaceRoot(vault);
  if (!root) return { ...base, reason: "unresolved_source_root" };
  const located = resolveVaultNote(vault, root, ref.value, denyPaths);
  if (!located.ok) return located.reason === "source_not_found" ? { ...base, status: "missing", reason: located.reason } : { ...base, reason: located.reason };
  let data: ReturnType<typeof boundedRead>;
  try {
    const cached = reads?.get(located.path);
    data = cached ?? boundedRead(located.path, budget);
    if (!cached) reads?.set(located.path, data);
  } catch { return { ...base, status: "missing", reason: "source_not_found" }; }
  if (data === "drift") return { ...base, reason: "outside_vault" };
  if (typeof data === "string") return { ...base, reason: data };
  let text: string;
  try { text = utf8.decode(data); } catch { return { ...base, reason: "invalid_utf8" }; }
  return matchSource(base, data, text, entry);
}
/** Hash, section and quote checks of one entry against one source's bytes. */
function matchSource(base: EvidenceResult, data: Buffer, text: string, entry: EvidenceEntry): EvidenceResult {
  const observed = sha256(data), seen = { ...base, observedSha256: observed };
  let start = 0, end = text.length;
  if (entry.section !== undefined) {
    let body: string;
    try { body = parseFrontmatter(text).body; } catch { body = text; }
    const offset = text.length - body.length, found = h2Sections(body).filter(s => s.name === entry.section);
    if (!found.length) return { ...seen, status: "missing", reason: "section_not_found" };
    if (found.length > 1) return { ...seen, status: "ambiguous", reason: "section_ambiguous" };
    start = offset + found[0]!.start; end = offset + found[0]!.end;
  }
  const { count, first } = occurrences(text.slice(start, end), entry.quote);
  if (count === 0) return { ...seen, status: observed === entry.sha256 ? "missing" : "stale", reason: observed === entry.sha256 ? "quote_not_found" : "sha_mismatch", matches: 0 };
  if (count > 1) return { ...seen, status: observed === entry.sha256 ? "ambiguous" : "stale", reason: observed === entry.sha256 ? "quote_ambiguous" : "sha_mismatch", matches: count };
  const byteStart = bytes(text.slice(0, start + first)), match = { start: byteStart, end: byteStart + bytes(entry.quote) };
  if (observed !== entry.sha256) return { ...seen, status: "stale", reason: "sha_mismatch", matches: 1, match };
  return { ...seen, status: "verified", matches: 1, match };
}
/** Verify every evidence entry of a parsed note's frontmatter, in order. Malformed entries are `unsupported`/`invalid_metadata`. */
export function verifyNoteEvidence(vault: VaultSpec, data: Record<string, unknown>, denyPaths: readonly string[] = [], reads?: EvidenceReads): EvidenceResult[] {
  const parsed = parseEvidence(data.evidence, data.source);
  if (parsed.problem) return [{ index: 0, source: null, kind: null, expectedSha256: null, status: "unsupported", reason: "invalid_metadata" }];
  return parsed.entries.map((entry, index) => "problem" in entry
    ? { index, source: null, kind: null, expectedSha256: null, status: "unsupported", reason: "invalid_metadata" }
    : verifyEvidenceEntry(vault, entry, index, denyPaths, reads));
}

/** Locate a flat note of `vault` by stem or `notes/<stem>.md` without the index, refusing links and denied paths. */
type FileId = { dev: bigint; ino: bigint };
const fileId = (st: FileId) => `${st.dev}:${st.ino}`;
/**
 * Node has no openat: bind a read to the identities of `parts` (root, notes directory, leaf) recorded by lstat before the
 * open. The returned check, passed to boundedRead, re-reads them after the read, requires the leaf to be the opened
 * descriptor and the leaf's realpath to be unchanged. `missing` or `symlink` names the first part that fails the lstat check.
 */
function bindParts(parts: readonly string[], afterRead?: () => void): { ids: string[]; bound: (opened: FileId) => boolean } | { missing: string } | { symlink: string } {
  const ids: string[] = [];
  for (const part of parts) {
    let st;
    try { st = lstatSync(part, { bigint: true }); } catch { return { missing: part }; }
    if (st.isSymbolicLink()) return { symlink: part };
    ids.push(fileId(st));
  }
  const leaf = parts[parts.length - 1]!;
  return { ids, bound: opened => (afterRead?.(), true) && ids[ids.length - 1] === fileId(opened) && parts.every((part, i) => {
    try { const st = lstatSync(part, { bigint: true }); return !st.isSymbolicLink() && ids[i] === fileId(st); } catch { return false; }
  }) && (() => { try { return realpathSync(leaf) === leaf; } catch { return false; } })() };
}
function noteFile(vault: VaultSpec, target: string, denyPaths: readonly string[], afterRead?: () => void): { file: string; bound: (opened: FileId) => boolean } {
  const stem = target.replace(/^notes\//, "").replace(/\.md$/, "");
  if (!stem || Buffer.byteLength(stem) > 200 || /[/\\\0]/.test(stem) || stem.startsWith(".")) throw Object.assign(new Error("note: expected a flat note stem or notes/<stem>.md"), { code: "V04" });
  const root = realpathSync(vault.path);
  if (root !== resolve(vault.path)) throw Object.assign(new Error(`vault ${vault.id}: registered path changed; re-register it with vmem vaults add and reconnect the MCP session (or restart vmem mcp)`), { code: "V04" });
  const file = join(root, "notes", `${stem}.md`);
  if (isDenied(file, [...denyPaths])) throw Object.assign(new Error("note: denied by the denyPaths setting or built-in secret rules; check the policy with vmem status"), { code: "V06" });
  const binding = bindParts([root, join(root, "notes"), file], afterRead);
  if ("missing" in binding) throw Object.assign(new Error(`note: unknown target; find the note stem with vmem search ${vault.id} <query>`), { code: "V04" });
  if ("symlink" in binding) throw Object.assign(new Error("note: symlinked paths are refused; replace the link with the note file itself"), { code: "V04" });
  return { file, bound: binding.bound };
}

/**
 * Shared read provider for `vmem evidence` and `vmem_evidence`. Pass the vault spec freshly loaded from the registry:
 * the source root is rebound on every call. Writes nothing, takes no lock and keeps no cache.
 */
/** One read of the report's note: its bytes, path and parsed frontmatter. Both reports derive from this one snapshot. */
/** @internal `afterRead` runs between the read and the identity re-check; tests use it to replace an ancestor mid-read. */
export function noteSnapshot(vault: VaultSpec, target: string, denyPaths: readonly string[], afterRead?: () => void): { path: string; data: Buffer; fm: Record<string, unknown> } {
  const { file, bound } = noteFile(vault, target, denyPaths, afterRead), data = boundedRead(file, undefined, bound);
  if (data === "drift") throw Object.assign(new Error(`vault ${vault.id}: the note path changed during the read; stop concurrent moves and retry`), { code: "V04" });
  if (typeof data === "string") throw Object.assign(new Error(`note: ${data === "oversized" ? "exceeds the 2 MiB read bound; split the note" : "not a regular file"}`), { code: "V09" });
  let text: string;
  try { text = utf8.decode(data); } catch { throw Object.assign(new Error(`note: not valid UTF-8; validate it with vmem check ${vault.id} <file>`), { code: "V01" }); }
  let fm: Record<string, unknown>;
  try { fm = parseFrontmatter(text).data; } catch { throw Object.assign(new Error(`note: frontmatter is not parseable; validate it with vmem check ${vault.id} <file>`), { code: "V01" }); }
  return { path: `notes/${file.slice(file.lastIndexOf(sep) + 1)}`, data, fm };
}
export function evidenceReport(vault: VaultSpec, target: string, denyPaths: readonly string[] = []): EvidenceReport {
  const { path, data, fm } = noteSnapshot(vault, target, denyPaths);
  return { schemaVersion: 1, vault: vault.id, note: { path, sha256: sha256(data) }, evidence: verifyNoteEvidence(vault, fm, denyPaths), truncated: false };
}

/**
 * Org promotion screen: keep only entries whose source stays meaningful at `target`. URLs stay unverified external;
 * memory ids and paths that do not resolve to a target-vault note are removed. Removal reasons carry no path or quote.
 */
export function screenEvidenceForTarget(value: unknown, source: unknown, target: VaultSpec, denyPaths: readonly string[] = []): { kept: EvidenceEntry[] | undefined; removed: { index: number; reason: string }[] } {
  if (value === undefined) return { kept: undefined, removed: [] };
  const parsed = parseEvidence(value, source);
  if (parsed.problem) return { kept: undefined, removed: [{ index: 0, reason: "invalid_metadata" }] };
  const root = sourceWorkspaceRoot(target), kept: EvidenceEntry[] = [], removed: { index: number; reason: string }[] = [];
  for (const [index, entry] of parsed.entries.entries()) {
    if ("problem" in entry) { removed.push({ index, reason: "invalid_metadata" }); continue; }
    const ref = sourceReferences(entry.source)[0]!;
    if (ref.kind === "url") { kept.push(entry); continue; }
    if (ref.kind === "memory") { removed.push({ index, reason: "memory_not_retained" }); continue; }
    if (!root) { removed.push({ index, reason: "unresolved_source_root" }); continue; }
    const located = resolveVaultNote(target, root, ref.value, denyPaths);
    if (located.ok) kept.push(entry);
    else removed.push({ index, reason: located.reason === "denied" ? "denied" : "not_in_destination" });
  }
  return { kept: kept.length ? kept : undefined, removed };
}

/** Cross-store reference forms (#329): `amem:<32 hex>` or `mem:<32 hex>` for a curated agent-mem entry, `vault:<id>/<stem>` for a registered vault's flat note. */
export function crossStoreTarget(source: string): { kind: "amem"; id: string } | { kind: "vault"; vault: string; stem: string } | undefined {
  const amem = /^a?mem:([a-f0-9]{32})$/.exec(source);
  if (amem) return { kind: "amem", id: amem[1]! };
  return vaultSourceTarget(source);
}
/** Text from a looser-policy store may reach a stricter vault's report only after it passes that vault's screen. */
function screened(text: string, source: VaultSpec | "amem", target: VaultSpec, config: VmemConfig): boolean {
  // A policy this vmem cannot enforce is never relied on, on either side. Agent memory counts as personal.
  if (unenforceablePii(target) || (source !== "amem" && unenforceablePii(source))) return false;
  const looser = source === "amem" ? target.kind === "org" : (source.kind === "personal" && target.kind === "org") || loosenedCells(piiPolicy(target), piiPolicy(source)).length > 0;
  return !looser || !screenContent(text, target, config, "promotion").some(issue => issue.severity !== "warning");
}
/** One sibling-vault note's bytes, under the same flat-stem, deny-path, no-symlink and size rules as the report's own note. */
/** @internal `afterRead` runs between the read and the identity re-check; tests use it to replace an ancestor mid-read. */
export function siblingNote(vault: VaultSpec, stem: string, denyPaths: readonly string[], budget: EvidenceReadBudget, afterRead?: () => void, reads?: EvidenceReads): Buffer | EvidenceReason {
  let root: string;
  try { root = realpathSync(vault.path); } catch { return "source_not_found"; }
  // The same guard as the report's own note: a registered root replaced by a symlink is refused, not followed.
  if (root !== resolve(vault.path)) return "outside_vault";
  const file = join(root, "notes", `${stem}.md`);
  if (isDenied(file, [...denyPaths])) return "denied";
  const binding = bindParts([root, join(root, "notes"), file], afterRead);
  if ("missing" in binding) return "source_not_found";
  if ("symlink" in binding) return "outside_vault";
  if (budget.remainingFiles <= 0) return "read_budget";
  budget.remainingFiles--;
  let read: ReturnType<typeof boundedRead>;
  try { read = boundedRead(file, budget, binding.bound, reads && { reads, ids: binding.ids }); } catch { return "source_not_found"; }
  return read === "drift" ? "outside_vault" : read;
}
/** The seam's read-only curated lookup (`readAmemCuratedTexts`), injected so this module never loads the agent-mem root. */
export type AmemCuratedReader = (ids: string[]) => Promise<{ texts: Map<string, string>; incomplete: boolean; supported: boolean }>;
/**
 * `vmem evidence --cross-store` and `vmem_evidence` with crossStore: the same report, with `amem:`/`mem:` entries checked
 * against agent-mem's read-only curated lookup (`verified_amem`, `mismatch_amem`, or `missing`/`amem_entry_absent` on a complete
 * answer) and `vault:<id>/<stem>` entries against a registered vault's flat note (`verified_sibling_vault`). An incomplete answer
 * or an agent-mem without the lookup keeps `unverified_external`. Text from a looser-policy source is used for a stricter vault
 * only after that vault's PII screen (else `unsupported`/`pii_screen`). Offline, with no network I/O. Nothing is written to a vault or
 * the agent-mem home; agent-mem may read a WAL-pending index through a private temporary copy that it removes.
 */
export async function crossStoreEvidenceReport(vault: VaultSpec, target: string, config: VmemConfig, readAmem?: AmemCuratedReader): Promise<EvidenceReport> {
  const denyPaths = config.denyPaths ?? [], { path, data, fm } = noteSnapshot(vault, target, denyPaths);
  const report: EvidenceReport = { schemaVersion: 1, vault: vault.id, note: { path, sha256: sha256(data) }, evidence: verifyNoteEvidence(vault, fm, denyPaths), truncated: false };
  const parsed = parseEvidence(fm.evidence, fm.source);
  if (parsed.problem) return report;
  const targets = parsed.entries.map(entry => "problem" in entry ? undefined : crossStoreTarget(entry.source));
  const ids = [...new Set(targets.flatMap(t => t?.kind === "amem" ? [t.id] : []))];
  const amem = ids.length && readAmem ? await readAmem(ids) : { texts: new Map<string, string>(), incomplete: true, supported: false };
  const budget: EvidenceReadBudget = { remainingBytes: 16 * MAX_NOTE_BYTES, remainingFiles: MAX_EVIDENCE_ENTRIES };
  const evidence = report.evidence.map((result, index) => {
    const entry = parsed.entries[index], found = targets[index];
    if (!entry || "problem" in entry || !found || (found.kind === "vault" && found.vault === vault.id)) return result;
    const base: EvidenceResult = { ...result, status: "unsupported" };
    delete base.reason;
    let bytes: Buffer, source: VaultSpec | "amem";
    if (found.kind === "amem") {
      const text = amem.texts.get(found.id);
      if (text === undefined) {
        // Absent on a complete answer is missing (policy-withheld looks the same); a partial or unavailable answer claims nothing.
        if (!amem.supported) return { ...result, status: "unverified_external" as const, reason: "amem_lookup_unsupported" as const };
        if (amem.incomplete) return { ...result, status: "unverified_external" as const, reason: "amem_index_incomplete" as const };
        return { ...base, status: "missing" as const, reason: "amem_entry_absent" as const };
      }
      bytes = Buffer.from(text); source = "amem";
    } else {
      const sibling = config.vaults.find(v => v.id === found.vault);
      if (!sibling) return result;
      const read = siblingNote(sibling, found.stem, denyPaths, budget);
      if (typeof read === "string") return read === "source_not_found" ? { ...base, status: "missing" as const, reason: read } : { ...base, reason: read };
      bytes = read; source = sibling;
    }
    let text: string;
    try { text = utf8.decode(bytes); } catch { return { ...base, reason: "invalid_utf8" as const }; }
    if (!screened(text, source, vault, config)) return { ...base, reason: "pii_screen" as const };
    const matched = matchSource(base, bytes, text, entry);
    if (found.kind === "amem") return { ...matched, status: matched.status === "verified" ? "verified_amem" as const : "mismatch_amem" as const };
    return matched.status === "verified" ? { ...matched, status: "verified_sibling_vault" as const } : matched;
  });
  return { ...report, evidence };
}
