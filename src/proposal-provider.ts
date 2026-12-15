import { borrowExpectedRootLock, withExpectedRoot } from "./expected-root.ts";
/** Shared proposal submission, review, decision and reconciliation provider. */
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { closeSync, constants, fsyncSync, openSync, realpathSync, writeFileSync } from "node:fs";
import { REPLY_ID_BYTES, STATELESS_RESULT } from "./assertions.ts";
import { hostname } from "node:os";
import { join } from "node:path";
import { loadRegistry, LOCK_FILE } from "./registry.ts";
import { logBinding, matchesBinding } from "./vault-log.ts";
import { applyProposalWrite, applyWrite, proposalRejectionPlan, proposalTargetDigest, proposalTargetFrontmatter, reconcileProposalWrite, rejectProposalWrite, type ProposalReconcileReceipt, type ProposalRejectReceipt } from "./writer.ts";
import { verifyNoteEvidence } from "./evidence.ts";
import { screenMetadata } from "./write-validation.ts";
import { archiveDecidedProposals, planProposalArchive, checkStoredBinding, createStoredProposal, listStoredProposalIds, proposalDirectoryStamp, readStoredEvidence, readStoredProposal, readStoredReason } from "./proposal-storage.ts";
import { encodeProposalRecord, parseProposalOperation, prepareRejectedProposal, proposalDecisionFingerprint, proposalEvidenceDigest, proposalPayloadDigest, proposalReconcileFingerprint, proposalRecordDigest, type ProposalRecord } from "./proposals.ts";
import type { ChangeReceipt, WriteIssue } from "./write-types.ts";
import type { LogBinding } from "./log-types.ts";
import { unenforceablePii, type VaultSpec } from "./config.ts";
import { canonicalPath, isDenied } from "./platform.ts";
import { cleanupOwnedFile } from "./write-files.ts";

export interface ProposalSubmitRequest { vault: string; operation: unknown; agentLabel?: string }
export interface ProposalContext { channel: "cli" | "mcp"; env?: NodeJS.ProcessEnv; now?: Date; expectedVault?: VaultSpec; expectedBinding?: LogBinding | null; validateBeforeStore?: () => void; proposalId?: string }
export interface ProposalSubmitted { ok: boolean; stored: boolean | null; id: string; vault: string; path: string | null; state: "pending" | null; createdAt: string; payloadDigest: string | null; issues: WriteIssue[] }
export interface ProposalSummary { id: string; vault: string; path: string; state: ProposalRecord["state"]; createdAt: string }
export interface ProposalListRequest { vault: string; state?: ProposalRecord["state"]; limit?: number; after?: string; recovery?: boolean }
export interface ProposalPage { items: ProposalSummary[]; nextCursor: string | null; issues: WriteIssue[] }
export interface ProposalShowRequest { vault: string; id: string; offset?: number; maxBytes?: number }
export interface ProposalView { id: string; vault: string; state: ProposalRecord["state"]; path: string; createdAt: string; payloadDigest: string; agentLabelUnverified?: string; decisionReason?: string; content: string; offset: number; nextOffset: number | null; truncated: boolean; issues: WriteIssue[] }
export interface ProposalApplyPreview { id: string; vault: string; state: "pending"; fingerprint: string; changes: ChangeReceipt[]; issues: WriteIssue[] }
export interface ProposalApplyResult { ok: boolean; applied: boolean | null; state: "pending" | "applied" | "apply_unknown"; logged: boolean | null; issues: WriteIssue[] }
export interface ProposalReconciliation { id: string; vault: string; state: "apply_unknown"; beforeSha: string | null; afterSha: string | null; observedSha: string | null; matchesBefore: boolean; matchesAfter: boolean; receiptEvidence: "available" | "unavailable"; proposedState: "pending" | "applied" | null; fingerprint: string | null; explanation: string; issues: WriteIssue[] }
export interface ProposalRejectPreview { id: string; vault: string; state: "pending"; reason: string; fingerprint: string; issues: WriteIssue[] }
const MAX_SHOW_BYTES = 16 * 1024, MAX_RPC_REPLY_BYTES = 48 * 1024;

/** Conservative complete MCP reply size; MCP limits request IDs to 200 UTF-16 units (at most 1200 encoded bytes). */
export function proposalReplyBytes(result: unknown): number {
  const text = JSON.stringify(result);
  return Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", id: "x".repeat(REPLY_ID_BYTES), result: { ...STATELESS_RESULT, content: [{ type: "text", text }] } }), "utf8") + 1;
}

export function proposalBindingDigest(binding: LogBinding): string {
  return createHash("sha256").update(JSON.stringify([binding.vault.id, binding.vault.path, binding.dev, binding.ino]), "utf8").digest("hex");
}

function currentBinding(home: string, id: string, options: ProposalContext) {
  const channel = options.channel;
  if (channel !== "cli" && channel !== "mcp") throw new Error("proposal: invalid write channel; use CLI or MCP");
  const config = loadRegistry(home), vault = config.vaults.find(item => item.id === id);
  if (!vault) throw new Error("proposal: unknown vault; choose a registered vault");
  if (options.expectedVault && !isDeepStrictEqual(vault, options.expectedVault)) throw new Error("proposal: vault registration changed since MCP startup; reconnect the MCP session (or restart vmem mcp)");
  if (options.expectedBinding === null || (options.expectedBinding && !matchesBinding(config, id, options.expectedBinding))) throw new Error("proposal: vault identity or policy changed since MCP startup; reconnect the MCP session (or restart vmem mcp)");
  if (vault.write === "none" || (channel === "mcp" && vault.write !== "mcp")) throw new Error("proposal: vault write policy refuses this channel; choose an authorized vault or channel");
  let root: string;
  try { root = realpathSync(vault.path); } catch { throw new Error("proposal: vault root is unavailable; inspect the registered vault"); }
  if (root !== vault.path || isDenied(vault.path, config.denyPaths ?? [])) throw new Error("proposal: vault root is denied, changed or linked; inspect the registered vault");
  if (unenforceablePii(vault)) throw new Error("proposal: vault PII policy cannot be enforced; inspect the vault policy");
  const homePath = canonicalPath(home);
  if (isDenied(homePath, config.denyPaths ?? []) || isDenied(join(homePath, "proposals"), config.denyPaths ?? [])) throw new Error("proposal: configured proposal storage is denied; inspect the configured deny paths");
  if (config.vaults.some(item => homePath === item.path || homePath.startsWith(`${item.path}/`))) throw new Error("proposal: configured home is inside a registered vault; move the home outside vaults");
  const binding = logBinding(vault, config);
  const bindingDigest = proposalBindingDigest(binding);
  return { home, config, vault, binding, bindingDigest };
}
function warningsOf(...groups: WriteIssue[][]): WriteIssue[] {
  const seen = new Set<string>(), out: WriteIssue[] = [];
  for (const issue of groups.flat()) if (issue.severity === "warning" && !seen.has(`${issue.code}:${issue.message}`)) {
    seen.add(`${issue.code}:${issue.message}`); out.push({ code: issue.code, severity: "warning", message: issue.message });
  }
  return out;
}
function evidenceWarnings(home: string, operation: ProposalRecord["operation"], context: ReturnType<typeof currentBinding>): WriteIssue[] {
  const data = operation.op === "create" ? operation.frontmatter : proposalTargetFrontmatter(home, context.vault.id, operation.path, context.binding);
  const results = verifyNoteEvidence(context.vault, data, context.config.denyPaths ?? [], new Map());
  return results.filter(item => item.status !== "verified").map(item => ({ code: "EVIDENCE", severity: "warning", message: `proposal evidence entry ${item.index + 1}: ${item.status}${item.reason ? ` (${item.reason})` : ""}; inspect the source and refresh the evidence before applying` }));
}
function screenForRead(record: ProposalRecord, context: ReturnType<typeof currentBinding>): { issues: WriteIssue[]; reason?: string } {
  if (record.vault !== context.vault.id || record.bindingDigest !== context.bindingDigest || isDenied(join(context.vault.path, record.operation.path), context.config.denyPaths ?? []))
    throw new Error("proposal: stored binding or target is denied or changed; inspect the registered vault and policy");
  const reason = record.decisionReasonRef ? readStoredReason(context.home, record.bindingDigest, record.id, record.decisionReasonRef, context.config.denyPaths ?? []) : record.decisionReason;
  const issues = screenMetadata({ operation: record.operation, agentLabel: record.agentLabel, decisionReason: reason }, { vault: context.vault, config: context.config }, record.operation.path);
  if (issues.some(issue => issue.severity === "error")) throw new Error("proposal: current disclosure policy refuses stored content; inspect the vault policy");
  return { issues: warningsOf(issues), ...(reason !== undefined ? { reason } : {}) };
}
function requireCurrentStore(home: string, context: ReturnType<typeof currentBinding>): void {
  const issues: WriteIssue[] = [];
  if (!checkStoredBinding(home, context.vault.id, context.bindingDigest, context.config.denyPaths ?? [], issues)) {
    const orphan = issues.find(issue => issue.code === "PROPOSAL_ORPHANED_BINDING");
    throw new Error(orphan ? `proposal: ${orphan.message}` : "proposal: no proposal store for this vault; use proposal list to find an id");
  }
}
function bindingStillCurrent(home: string, context: ReturnType<typeof currentBinding>): boolean {
  try { return matchesBinding(loadRegistry(home), context.vault.id, context.binding); } catch { return false; }
}
function storageFailure(error: unknown): string {
  let current = error;
  for (let i = 0; i < 3 && current instanceof Error; i++) {
    const code = (current as NodeJS.ErrnoException).code;
    if (code === "ENOSPC") return "storage is full; free space and inspect the proposal store";
    if (code === "EACCES" || code === "EPERM") return "storage permission was denied; inspect directory ownership and permissions";
    if (code === "EMFILE" || code === "ENFILE") return "file descriptors are exhausted; reduce concurrent work and retry";
    if (code === "EEXIST") return "a storage entry already exists; inspect the proposal store";
    if (current.message.startsWith("proposal: ")) return current.message;
    current = current.cause;
  }
  return "storage operation failed; inspect filesystem permissions and available space";
}
/** Screen and validate a proposal before any persistent record is created. */
export function submitProposal(home: string, request: ProposalSubmitRequest, options: ProposalContext): ProposalSubmitted {
  if (!request || typeof request !== "object" || Object.keys(request).some(key => !["vault", "operation", "agentLabel"].includes(key)) || typeof request.vault !== "string")
    throw new Error("proposal: invalid submit request; provide a vault and one operation");
  if (options.channel !== "cli" && options.channel !== "mcp") throw new Error("proposal: invalid write channel; use CLI or MCP");
  if (request.agentLabel !== undefined && (typeof request.agentLabel !== "string" || !request.agentLabel.trim() || Buffer.byteLength(request.agentLabel) > 256 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(request.agentLabel)))
    throw new Error("proposal: agent label must be nonempty text without controls and at most 256 bytes; correct the label");
  const operation = parseProposalOperation(request.operation), context = currentBinding(home, request.vault, options), { config, vault, binding, bindingDigest } = context;
  const screen = screenMetadata({ operation, ...(request.agentLabel !== undefined ? { agentLabel: request.agentLabel } : {}) }, { vault, config }, operation.path);
  if (screen.some(issue => issue.severity === "error")) throw new Error(`proposal: payload screening refused (${[...new Set(screen.filter(issue => issue.severity === "error").map(issue => issue.code))].join(", ")}); remove prohibited content or correct the vault policy`);
  const preview = applyWrite(home, { vault: vault.id, operation, channel: options.channel, dryRun: true }, { env: options.env, binding, now: options.now });
  if (!preview.ok) throw new Error(`proposal: validation refused (${[...new Set(preview.issues.filter(issue => issue.severity === "error").map(issue => issue.code))].join(", ") || "unknown"}); correct the proposal and retry`);
  if (preview.changes.length !== 1 || preview.changes[0]!.beforeSha === preview.changes[0]!.sha256) throw new Error("proposal: operation produces no note change; revise the proposal before submitting");
  const createdAt = (options.now ?? new Date()).toISOString();
  const record: ProposalRecord = { schemaVersion: 1, id: options.proposalId ?? randomUUID(), vault: vault.id, bindingDigest, state: "pending", createdAt, updatedAt: createdAt, operation, payloadDigest: proposalPayloadDigest(operation), ...(request.agentLabel !== undefined ? { agentLabel: request.agentLabel } : {}) };
  encodeProposalRecord(record);
  const placeholder = "0".repeat(64);
  encodeProposalRecord({ ...record, state: "applied", intent: { fingerprint: placeholder, beforeSha: placeholder, afterSha: placeholder }, receipt: { applied: true, logged: false, beforeSha: placeholder, afterSha: placeholder } });
  let evidence: WriteIssue[];
  try { evidence = evidenceWarnings(home, operation, context); }
  catch (error) {
    const message = error instanceof Error ? error.message : "";
    const cause = /denied/i.test(message) ? "the target or evidence path is denied; inspect the vault deny paths" : /binding|policy/i.test(message) ? "the vault binding or policy changed; inspect the registered vault" : /changed during read/i.test(message) ? "the patch target changed while being read; stop concurrent edits and inspect the target note" : /missing|unavailable/i.test(message) ? "the patch target is unavailable; restore or inspect the target note" : "the target evidence could not be read; inspect the target note";
    throw new Error(`proposal submit: ${cause}, then submit again`, { cause: error });
  }
  const issues: WriteIssue[] = warningsOf(screen, preview.issues, evidence);
  const lock = join(home, LOCK_FILE);
  if (isDenied(lock, config.denyPaths ?? [])) throw new Error("proposal: registry lock path is denied; inspect the configured deny paths");
  const borrowed = borrowExpectedRootLock(home);
  let fd = borrowed;
  if (fd === undefined) {
    try { fd = openSync(lock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
    catch { throw new Error("proposal: registry lock is unavailable; stop concurrent registry updates and inspect the lock"); }
  }
  let attempted = false, stored: boolean | null = false, primary: unknown;
  try {
    if (borrowed === undefined) { writeFileSync(fd, JSON.stringify({ pid: process.pid, host: hostname(), created: new Date().toISOString() }) + "\n"); fsyncSync(fd); }
    if (!matchesBinding(loadRegistry(home), vault.id, binding)) throw new Error("proposal: vault binding or policy changed during submit; request a new preview");
    const bindingIssues: WriteIssue[] = [];
    checkStoredBinding(home, vault.id, bindingDigest, config.denyPaths ?? [], bindingIssues);
    issues.push(...warningsOf(bindingIssues));
    options.validateBeforeStore?.();
    attempted = true; stored = null;
    try { createStoredProposal(home, record, config.denyPaths ?? [], fd); stored = true; }
    catch (error) {
      try { stored = proposalRecordDigest(readStoredProposal(home, bindingDigest, record.id, config.denyPaths ?? [])) === proposalRecordDigest(record); }
      catch (readError) { stored = (readError as NodeJS.ErrnoException).code === "ENOENT" ? false : null; }
      primary = error;
    }
    if (stored && !matchesBinding(loadRegistry(home), vault.id, binding)) issues.push({ code: "VAULT_DRIFT", severity: "error", message: "proposal was stored but the vault binding or policy changed; inspect the proposal store and current policy" });
  } catch (error) { primary = error; }
  finally {
    if (borrowed === undefined) {
      try { cleanupOwnedFile(lock, fd); } catch { issues.push({ code: "CLEANUP", severity: "error", message: "proposal registry lock cleanup failed; inspect the lock before retrying" }); }
      finally { try { closeSync(fd); } catch { issues.push({ code: "CLEANUP", severity: "error", message: "proposal registry lock descriptor close failed; inspect the lock before retrying" }); } }
    }
  }
  if (!attempted && primary) throw primary;
  if (primary) issues.push({ code: "PROPOSAL_STORE", severity: "error", message: stored === true ? `proposal was stored but finalization failed: ${storageFailure(primary)}` : stored === false ? `proposal was not stored: ${storageFailure(primary)}` : `proposal storage outcome is unknown: ${storageFailure(primary)}; inspect the proposal store before retrying` });
  let current = false;
  try { current = matchesBinding(loadRegistry(home), vault.id, binding); } catch { /* Unavailable policy cannot authorize disclosure. */ }
  if (!current) issues.push({ code: "VAULT_DRIFT", severity: "error", message: "vault binding or policy changed during submission; inspect the registered vault and proposal store" });
  return { ok: stored === true && issues.every(issue => issue.severity !== "error"), stored, id: record.id, vault: record.vault, path: current ? operation.path : null, state: stored ? "pending" : null, createdAt, payloadDigest: current ? record.payloadDigest : null, issues: current ? issues : issues.filter(issue => issue.severity === "error") };
}

/** Returns screened summaries, examining at most 512 records per call. The cursor is a record id, never a path. */
export function listProposals(home: string, request: ProposalListRequest, options: ProposalContext): ProposalPage {
  if (!request || typeof request !== "object" || Object.keys(request).some(key => !["vault", "state", "limit", "after", "recovery"].includes(key)) || typeof request.vault !== "string") throw new Error("proposal: invalid list request; provide a registered vault");
  if (request.recovery !== undefined && typeof request.recovery !== "boolean") throw new Error("proposal: invalid recovery option; use true or false");
  const limit = request.limit ?? 50, state = request.state ?? "pending";
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !["pending", "applied", "rejected", "apply_unknown"].includes(state) || (request.after !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(request.after)))
    throw new Error("proposal: invalid list state, cursor or limit; use a returned cursor and limit 1..100");
  const context = currentBinding(home, request.vault, options);
  const storageIssues: WriteIssue[] = [];
  if (!checkStoredBinding(home, context.vault.id, context.bindingDigest, context.config.denyPaths ?? [], storageIssues)) {
    if (!matchesBinding(loadRegistry(home), context.vault.id, context.binding)) throw new Error("proposal: vault binding or policy changed during listing; retry with the current policy");
    return { items: [], nextCursor: null, issues: warningsOf(storageIssues) };
  }
  const deny = context.config.denyPaths ?? [];
  const before = request.recovery ? proposalDirectoryStamp(home, context.bindingDigest, deny) : undefined;
  const ids = listStoredProposalIds(home, context.bindingDigest, deny, storageIssues, context.vault.id, request.recovery).filter(id => request.after === undefined || id > request.after);
  const items: ProposalSummary[] = [], warningGroups: WriteIssue[][] = [storageIssues]; let scanned = 0, cursor: string | null = null;
  for (const id of ids) {
    if (scanned >= 512 || items.length >= limit) break;
    scanned++; cursor = id;
    try {
      const record = readStoredProposal(home, context.bindingDigest, id, context.config.denyPaths ?? []);
      if (record.state !== state) continue;
      warningGroups.push(screenForRead(record, context).issues);
      items.push({ id: record.id, vault: record.vault, path: record.operation.path, state: record.state, createdAt: record.createdAt });
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      const cause = /denied|policy refuses/i.test(message) ? "denied by current policy; inspect the proposal policy" : /linked/i.test(message) ? "linked or publication in progress; retry after concurrent writes finish, then inspect the proposal store" : "corrupt or unavailable; inspect the proposal store";
      warningGroups.push([{ code: "PROPOSAL_SKIPPED", severity: "warning", message: `proposal ${id}: ${cause}` }]);
    }
  }
  if (before !== undefined && proposalDirectoryStamp(home, context.bindingDigest, deny) !== before)
    throw new Error("proposal: store changed during recovery; stop concurrent writers and restart listing");
  if (!matchesBinding(loadRegistry(home), context.vault.id, context.binding)) throw new Error("proposal: vault binding or policy changed during listing; retry with the current policy");
  return { items, nextCursor: scanned < ids.length ? cursor : null, issues: warningsOf(...warningGroups) };
}

/** Pages the normalized operation as UTF-8 text without splitting a code point or exceeding the encoded MCP reply cap. */
export function showProposal(home: string, request: ProposalShowRequest, options: ProposalContext): ProposalView {
  if (!request || typeof request !== "object" || Object.keys(request).some(key => !["vault", "id", "offset", "maxBytes"].includes(key)) || typeof request.vault !== "string" || typeof request.id !== "string")
    throw new Error("proposal: invalid show request; provide a vault and proposal id");
  const offset = request.offset ?? 0, maxBytes = request.maxBytes ?? MAX_SHOW_BYTES;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_SHOW_BYTES)
    throw new Error("proposal: invalid show offset or page size; use a returned offset and maxBytes 1..16384");
  const context = currentBinding(home, request.vault, options);
  requireCurrentStore(home, context);
  const record = readStoredProposal(home, context.bindingDigest, request.id, context.config.denyPaths ?? []);
  const screened = screenForRead(record, context), issues = screened.issues;
  const serialized = JSON.stringify(record.operation), bytes = Buffer.from(serialized, "utf8");
  if (offset > bytes.length || !Buffer.from(bytes.subarray(0, offset).toString("utf8"), "utf8").equals(bytes.subarray(0, offset)))
    throw new Error("proposal: offset is outside the payload or splits a UTF-8 character; use the returned nextOffset");
  const chars = Array.from(bytes.subarray(offset).toString("utf8"));
  const view = (count: number): ProposalView => {
    const content = chars.slice(0, count).join(""), end = offset + Buffer.byteLength(content, "utf8"), more = end < bytes.length;
    return { id: record.id, vault: record.vault, state: record.state, path: record.operation.path, createdAt: record.createdAt, payloadDigest: record.payloadDigest,
      ...(record.agentLabel !== undefined ? { agentLabelUnverified: record.agentLabel } : {}), ...(screened.reason !== undefined ? { decisionReason: screened.reason } : {}),
      content, offset, nextOffset: more ? end : null, truncated: more, issues };
  };
  let low = 0, high = chars.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2), candidate = view(middle);
    if (Buffer.byteLength(candidate.content, "utf8") <= maxBytes && proposalReplyBytes(candidate) <= MAX_RPC_REPLY_BYTES) low = middle;
    else high = middle - 1;
  }
  const result = view(low);
  if (proposalReplyBytes(result) > MAX_RPC_REPLY_BYTES || (low === 0 && chars.length > 0)) throw new Error("proposal: page cannot fit the requested bounds; increase maxBytes or inspect the record");
  if (!matchesBinding(loadRegistry(home), context.vault.id, context.binding)) throw new Error("proposal: vault binding or policy changed during read; retry with the current policy");
  return result;
}

/** Produce a read-only preview whose fingerprint binds the current writer plan and exact record. */
export function previewProposalApply(home: string, request: { vault: string; id: string }, options: ProposalContext): ProposalApplyPreview {
  if (!request || typeof request !== "object" || Object.keys(request).some(key => !["vault", "id"].includes(key)) || typeof request.vault !== "string" || typeof request.id !== "string")
    throw new Error("proposal: invalid apply preview request; provide a vault and proposal id");
  const context = currentBinding(home, request.vault, options);
  requireCurrentStore(home, context);
  const record = readStoredProposal(home, context.bindingDigest, request.id, context.config.denyPaths ?? []);
  const warnings = screenForRead(record, context).issues;
  if (record.state !== "pending") throw new Error(`proposal: ${record.state === "apply_unknown" ? "apply outcome is unknown; reconcile before another decision" : "proposal is no longer pending; inspect the proposal"}`);
  const recordDigest = proposalRecordDigest(record);
  const preview = applyWrite(home, { vault: record.vault, operation: record.operation, channel: options.channel, dryRun: true }, { binding: context.binding, env: options.env, now: options.now });
  if (!preview.ok || !preview.fingerprint) throw new Error(`proposal: apply preview refused (${[...new Set(preview.issues.filter(issue => issue.severity === "error").map(issue => issue.code))].join(", ") || "unknown"}); correct the vault or proposal and retry`);
  if (preview.changes.length !== 1) throw new Error("proposal: apply preview is not a single note change; inspect the proposal");
  if (!matchesBinding(loadRegistry(home), context.vault.id, context.binding) || proposalRecordDigest(readStoredProposal(home, context.bindingDigest, record.id, context.config.denyPaths ?? [])) !== recordDigest)
    throw new Error("proposal: record, vault binding or policy changed during preview; request a new preview");
  return { id: record.id, vault: record.vault, state: "pending", fingerprint: proposalDecisionFingerprint(recordDigest, preview.fingerprint, "apply"), changes: preview.changes, issues: [...preview.issues, ...warningsOf(warnings, evidenceWarnings(home, record.operation, context))] };
}

/** Preview a rejection without changing the proposal, notes, graph or log. */
export function previewProposalReject(home: string, request: { vault: string; id: string; reason: string }, options: ProposalContext): ProposalRejectPreview {
  if (!request || typeof request !== "object" || Object.keys(request).some(key => !["vault", "id", "reason"].includes(key)) || typeof request.vault !== "string" || typeof request.id !== "string" || typeof request.reason !== "string" || !request.reason.trim() || Buffer.byteLength(request.reason, "utf8") > 4096)
    throw new Error("proposal: rejection requires a nonempty reason of at most 4096 bytes; provide a reason and preview again");
  const context = currentBinding(home, request.vault, options);
  requireCurrentStore(home, context);
  const record = readStoredProposal(home, context.bindingDigest, request.id, context.config.denyPaths ?? []);
  if (record.vault !== context.vault.id) throw new Error("proposal: stored vault binding is invalid; inspect the proposal store");
  if (record.state !== "pending") throw new Error(`proposal: ${record.state === "apply_unknown" ? "apply outcome is unknown; reconcile before another decision" : "proposal is no longer pending; inspect the proposal"}`);
  const reasonIssues = screenMetadata({ reason: request.reason }, { vault: context.vault, config: context.config }, record.operation.path);
  if (reasonIssues.some(issue => issue.severity === "error"))
    throw new Error("proposal: current policy refuses the rejection reason; remove prohibited content or inspect the vault policy");
  prepareRejectedProposal(record, request.reason, (options.now ?? new Date()).toISOString());
  const recordDigest = proposalRecordDigest(record), plan = proposalRejectionPlan(home, record.vault, options.channel, context.binding, record.operation.path);
  if (!bindingStillCurrent(home, context) || proposalRecordDigest(readStoredProposal(home, context.bindingDigest, record.id, context.config.denyPaths ?? [])) !== recordDigest)
    throw new Error("proposal: record, vault binding or policy changed during preview; request a new preview");
  return { id: record.id, vault: record.vault, state: "pending", reason: request.reason, fingerprint: proposalDecisionFingerprint(recordDigest, plan, "reject", request.reason), issues: warningsOf(reasonIssues) };
}

/** Confirm a rejection using a freshly recomputed plan while holding the vault's mutation lock. */
export function rejectProposal(home: string, request: { vault: string; id: string; reason: string; fingerprint: string }, options: ProposalContext): ProposalRejectReceipt {
  if (!request || typeof request !== "object" || Object.keys(request).some(key => !["vault", "id", "reason", "fingerprint"].includes(key)) || typeof request.vault !== "string" || typeof request.id !== "string" || typeof request.reason !== "string" || !request.reason.trim() || Buffer.byteLength(request.reason, "utf8") > 4096 || typeof request.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(request.fingerprint))
    throw new Error("proposal: invalid rejection confirmation; use the reason and fingerprint from a fresh preview");
  const context = currentBinding(home, request.vault, options);
  requireCurrentStore(home, context);
  const record = readStoredProposal(home, context.bindingDigest, request.id, context.config.denyPaths ?? []);
  if (record.vault !== context.vault.id) throw new Error("proposal: stored vault binding is invalid; inspect the proposal store");
  if (record.state !== "pending") throw new Error(`proposal: ${record.state === "apply_unknown" ? "apply outcome is unknown; reconcile before another decision" : "proposal is no longer pending; inspect the proposal"}`);
  const result = rejectProposalWrite(home, record.vault, options.channel, context.binding, { id: record.id, bindingDigest: context.bindingDigest, recordDigest: proposalRecordDigest(record), fingerprint: request.fingerprint, reason: request.reason }, options.now);
  if (!bindingStillCurrent(home, context)) return { ok: false, rejected: result.rejected, issues: [{ code: "VAULT_DRIFT", severity: "error", message: `vault binding or policy changed${result.rejected ? " after rejection was recorded" : ""}; inspect the registered vault and proposal` }] };
  return result;
}

/** Confirm through the existing writer; an applied note remains applied even if logging or receipt persistence fails. */
export function applyProposal(home: string, request: { vault: string; id: string; fingerprint: string }, options: ProposalContext): ProposalApplyResult {
  if (!request || typeof request !== "object" || Object.keys(request).some(key => !["vault", "id", "fingerprint"].includes(key)) || typeof request.vault !== "string" || typeof request.id !== "string" || typeof request.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(request.fingerprint))
    throw new Error("proposal: invalid apply confirmation; use the fingerprint returned by a fresh preview");
  const context = currentBinding(home, request.vault, options);
  requireCurrentStore(home, context);
  const record = readStoredProposal(home, context.bindingDigest, request.id, context.config.denyPaths ?? []);
  const warnings = screenForRead(record, context).issues;
  if (record.state !== "pending") throw new Error(`proposal: ${record.state === "apply_unknown" ? "apply outcome is unknown; reconcile before another decision" : "proposal is no longer pending; inspect the proposal"}`);
  const receipt = applyProposalWrite(home, { vault: record.vault, operation: record.operation, channel: options.channel }, {
    binding: context.binding, env: options.env, now: options.now,
    proposal: { id: record.id, bindingDigest: context.bindingDigest, recordDigest: proposalRecordDigest(record), fingerprint: request.fingerprint },
  });
  const logged = receipt.logged === true ? true : receipt.logged === false ? false : null;
  const applied = receipt.applied ? true : receipt.proposalState === "apply_unknown" && receipt.proposalPublicationStarted ? null : false;
  if (!bindingStillCurrent(home, context)) return { ok: false, applied, state: receipt.proposalState === "applied" ? "applied" : "apply_unknown", logged, issues: [{ code: "VAULT_DRIFT", severity: "error", message: "vault binding or policy changed after the decision; inspect the registered vault and proposal" }] };
  return { ok: receipt.ok && (!receipt.applied || logged !== false), applied, state: receipt.proposalState, logged, issues: [...receipt.issues, ...(receipt.log?.issues ?? []), ...warnings] };
}

/** Compare recorded intent to the current target without inferring attribution or changing state. */
export function reconcileProposal(home: string, request: { vault: string; id: string }, options: ProposalContext): ProposalReconciliation {
  if (!request || typeof request !== "object" || Object.keys(request).some(key => !["vault", "id"].includes(key)) || typeof request.vault !== "string" || typeof request.id !== "string")
    throw new Error("proposal: invalid reconciliation request; provide a vault and proposal id");
  const context = currentBinding(home, request.vault, options);
  requireCurrentStore(home, context);
  const record = readStoredProposal(home, context.bindingDigest, request.id, context.config.denyPaths ?? []);
  const warnings = screenForRead(record, context).issues;
  if (record.state !== "apply_unknown" || !record.intent) throw new Error("proposal: reconciliation needs an uncertain apply; inspect the proposal state");
  const recordDigest = proposalRecordDigest(record), observedSha = proposalTargetDigest(home, record.vault, record.operation.path, context.binding);
  const evidence = readStoredEvidence(home, context.bindingDigest, record.id, record.intent.fingerprint, context.config.denyPaths ?? []);
  if (evidence && (evidence.beforeSha !== record.intent.beforeSha || evidence.afterSha !== record.intent.afterSha)) throw new Error("proposal: execution evidence does not match the intent; inspect the proposal store");
  const proposedState = evidence?.applied && evidence.publicationStarted && observedSha === record.intent.afterSha ? "applied" : evidence && !evidence.applied && !evidence.publicationStarted && observedSha === record.intent.beforeSha ? "pending" : null;
  const plan = proposedState ? proposalRejectionPlan(home, record.vault, options.channel, context.binding, record.operation.path) : undefined;
  const evidenceDigest = evidence ? proposalEvidenceDigest(evidence) : undefined;
  if (!bindingStillCurrent(home, context) || proposalRecordDigest(readStoredProposal(home, context.bindingDigest, record.id, context.config.denyPaths ?? [])) !== recordDigest)
    throw new Error("proposal: record, vault binding or policy changed during reconciliation; retry with the current policy");
  if (evidenceDigest) {
    const fresh = readStoredEvidence(home, context.bindingDigest, record.id, record.intent.fingerprint, context.config.denyPaths ?? []);
    if (!fresh || proposalEvidenceDigest(fresh) !== evidenceDigest || proposalTargetDigest(home, record.vault, record.operation.path, context.binding) !== observedSha)
      throw new Error("proposal: execution evidence or target changed during reconciliation; request a new preview");
  }
  return { id: record.id, vault: record.vault, state: "apply_unknown", beforeSha: record.intent.beforeSha, afterSha: record.intent.afterSha, observedSha,
    matchesBefore: observedSha === record.intent.beforeSha, matchesAfter: observedSha === record.intent.afterSha, receiptEvidence: evidence ? "available" : "unavailable", proposedState,
    fingerprint: proposedState && evidenceDigest && plan ? proposalReconcileFingerprint(recordDigest, evidenceDigest, plan, proposedState) : null,
    explanation: proposedState ? `A durable writer receipt matches the current target; confirm the fingerprint to record ${proposedState}.` : "Matching content alone does not prove this proposal published it; inspect independent receipt evidence before any manual recovery.", issues: warnings };
}
/** Confirm only a receipt-backed reconciliation preview; matching content alone is never sufficient. */
export function confirmProposalReconciliation(home: string, request: { vault: string; id: string; fingerprint: string }, options: ProposalContext): ProposalReconcileReceipt {
  if (!request || typeof request !== "object" || Object.keys(request).some(key => !["vault", "id", "fingerprint"].includes(key)) || typeof request.vault !== "string" || typeof request.id !== "string" || typeof request.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(request.fingerprint))
    throw new Error("proposal: invalid reconciliation confirmation; use the fingerprint from a fresh preview");
  const preview = reconcileProposal(home, { vault: request.vault, id: request.id }, options);
  if (!preview.fingerprint || preview.fingerprint !== request.fingerprint) throw new Error("proposal: reconciliation evidence is unavailable or changed; inspect the proposal and request a new preview");
  const context = currentBinding(home, request.vault, options);
  requireCurrentStore(home, context);
  const record = readStoredProposal(home, context.bindingDigest, request.id, context.config.denyPaths ?? []);
  const result = reconcileProposalWrite(home, record.vault, options.channel, context.binding, { id: record.id, bindingDigest: context.bindingDigest, recordDigest: proposalRecordDigest(record), fingerprint: request.fingerprint }, options.now);
  if (!bindingStillCurrent(home, context)) return { ok: false, resolved: result.resolved, state: result.resolved ? result.state : "apply_unknown", issues: [{ code: "VAULT_DRIFT", severity: "error", message: "vault binding or policy changed during reconciliation; inspect the registered vault and proposal" }] };
  return { ...result, issues: [...result.issues, ...preview.issues] };
}

export function pruneProposals(home: string, request: { vault: string; days: number; confirm?: boolean; fingerprint?: string }, options: ProposalContext) {
  if (!Number.isSafeInteger(request.days) || request.days < 1 || request.days > 36500)
    throw new Error("proposal prune: --older-than-days must be 1..36500; choose a retention age and preview again");
  if ((request.confirm === true) !== (request.fingerprint !== undefined) ||
      (request.fingerprint !== undefined && !/^[a-f0-9]{64}$/.test(request.fingerprint)))
    throw new Error("proposal prune: confirmation needs --confirm and --fingerprint together; use the SHA from a fresh preview");
  const run = () => {
    const context = currentBinding(home, request.vault, options);
    const { binding, bindingDigest, config, vault } = context, deny = config.denyPaths ?? [], issues: WriteIssue[] = [];
    const check = () => {
      if (!matchesBinding(loadRegistry(home), vault.id, binding)) throw new Error("proposal prune: vault binding or policy changed; inspect the registry and preview again");
    };
    const exists = checkStoredBinding(home, vault.id, bindingDigest, deny, issues);
    if (!exists && issues.some(issue => issue.code === "PROPOSAL_BINDING_UNREADABLE"))
      throw new Error("proposal prune: store ownership is unverified; inspect binding metadata before retrying");
    const cutoff = (options.now ?? new Date()).getTime() - request.days * 86400000;
    const plan = exists ? planProposalArchive(home, vault.id, bindingDigest, cutoff, deny) : undefined;
    check();
    const fingerprint = createHash("sha256").update(JSON.stringify([binding, request.days, plan?.fingerprint])).digest("hex");
    const result = { vault: vault.id, days: request.days, fingerprint, applied: false, proposals: plan?.groups.length ?? 0,
      entries: plan?.entries ?? 0, archiveEntries: plan?.groups.reduce((total, group) => total + group.files.length, 0) ?? 0, issues };
    if (!request.confirm) return result;
    if (request.fingerprint !== fingerprint) throw new Error("proposal prune: store or retention plan changed; request a fresh preview");
    const fd = borrowExpectedRootLock(home);
    if (fd === undefined) throw new Error("proposal prune: registry lock is unavailable; stop concurrent writers and preview again");
    if (plan?.groups.length) archiveDecidedProposals(home, vault.id, bindingDigest, plan, deny, fd, check);
    return { ...result, applied: true };
  };
  if (!request.confirm || borrowExpectedRootLock(home) !== undefined) return run();
  const { vault } = currentBinding(home, request.vault, options);
  return withExpectedRoot(home, vault.id, vault.path, run);
}
