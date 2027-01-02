import { canonRowsForVault, matchCanonRows, type CanonRowIndex, type CanonRowMatch } from "./canon-tables.ts";
import { localDate } from "./local-date.ts";
import { createHash } from "node:crypto";
import { unenforceablePii, type VaultSpec } from "./config.ts";
import { emitFrontmatter, parseFrontmatter } from "./frontmatter.ts";
import { loadRegistry } from "./registry.ts";
import { VaultIndex } from "./vault-index.ts";
import { applyWrite } from "./writer.ts";
import { notePath, planOperation, stampContentChanges } from "./write-operations.ts";
import type { WriteIssue, WriteReceipt } from "./write-types.ts";
import type { AmemCandidate, AmemSeam, AmemOptions, SkippedProject } from "./amem/seam.ts";

/** Explicit metadata that overrides the prefill from the agent-mem entry. */
export interface PromoteMetadata { stem?: string; type?: string; domain?: string; topics?: string[]; description?: string; title?: string; body?: string; logProject?: string }
export interface PromoteRequest extends PromoteMetadata {
  vault: string;
  id: string;
  /** Link the candidate to an existing note instead of creating one. */
  linkTo?: string;
  confirm?: boolean;
  fingerprint?: string;
  channel?: "cli" | "mcp";
}
export interface PromoteResult {
  ok: boolean;
  action: "create" | "link";
  /** `null`: a link-only confirm could not tell whether agent-mem saved the link. */
  applied: boolean | null;
  preview?: boolean;
  id: string;
  path: string | null;
  text?: string;
  fingerprint?: string;
  issues: WriteIssue[];
  possibleDuplicates?: string[];
  /** Advisory canonical table rows; never part of a fingerprint or a write refusal. */
  canonRowMatches?: CanonRowMatch[];
  canonTableWarnings?: string[];
  /** Choices offered when the note may already exist in the vault. */
  choices?: string[];
  note?: WriteReceipt;
  linked?: string | null;
  alreadyLinked?: boolean;
}
export interface SeamFactory { (options: AmemOptions): Promise<AmemSeam> }
const defaultSeam: SeamFactory = async options => (await import("./amem/seam.ts")).openAmem(options);
const ID = /^[a-f0-9]{32}$/;
const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const issue = (code: string, message: string, path?: string): WriteIssue => ({ code, severity: "error", message, ...(path ? { path } : {}) });

export function stemFor(title: string): string {
  const stem = title.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80).replace(/-+$/, "");
  return /^[a-z0-9]/.test(stem) ? stem : "";
}
/** The vault log's project field: an explicit value, else the last segment of the agent-mem project key. */
export function logProjectFor(project: string, explicit?: string): string {
  if (explicit !== undefined) return explicit;
  const slug = (project.split(/[/:]/).filter(Boolean).at(-1) ?? "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  return /^[a-z0-9][a-z0-9-]*$/.test(slug) ? slug : "-";
}
function firstSentence(text: string): string {
  const line = text.replace(/\s+/g, " ").trim(), cut = /^(.{20,200}?[.!?])(?:\s|$)/.exec(line)?.[1] ?? line.slice(0, 200);
  return cut.trim();
}
const FAIL_LABELS = ["Approach", "Symptom", "Cause", "Evidence", "Retry when"] as const;
/**
 * Record-shaped amem text as titled sections (#222): a `fix:`-titled finding `<cause> -> <fix>` (agent-mem 0.25 maps a
 * `fix` Record to it), or the five labelled lines of an amem fail note with the empty ones dropped.
 */
function recordSections(entry: AmemCandidate): [string, string][] | undefined {
  const text = entry.text.trim();
  if (entry.kind === "finding" && entry.title?.startsWith("fix: ")) {
    const at = text.indexOf(" -> ");
    return at > 0 ? [["Cause", text.slice(0, at).trim()], ["Fix", text.slice(at + 4).trim()]] : undefined;
  }
  const lines = entry.kind === "fail" ? text.split("\n") : [];
  if (lines.length !== FAIL_LABELS.length || !lines.every((line, i) => line.startsWith(`${FAIL_LABELS[i]}:`))) return undefined;
  const fields = lines.map((line, i): [string, string] => [FAIL_LABELS[i]!, line.slice(FAIL_LABELS[i]!.length + 1).trim()]).filter(([, value]) => value);
  return fields.length ? fields : undefined;
}
/**
 * About nodes as repository anchors: `path:p` is `p`, `symbol:s@p` is `p#s`; other nodes stay as they are. Paths and
 * symbols may hold `@`, so a symbol is split at the longest `path:` node of the same entry it ends with (amem emits both).
 */
function anchors(about: string[]): string[] {
  const paths = about.filter(node => node.startsWith("path:")).map(node => node.slice(5)).sort((a, b) => b.length - a.length);
  return about.map(node => {
    if (node.startsWith("path:")) return node.slice(5);
    const path = node.startsWith("symbol:") ? paths.find(p => node.length > 8 + p.length && node.endsWith(`@${p}`)) : undefined;
    return path === undefined ? node : `${path}#${node.slice("symbol:".length, node.length - path.length - 1)}`;
  });
}
const bullets = (items: string[]) => items.map(item => `- ${item.replace(/[\r\n[\]]/g, " ")}`).join("\n");
/** Prefilled note text: H1 from the title, body from the entry text, about[] as hints, provenance in frontmatter. */
export function draftNote(entry: AmemCandidate, meta: PromoteMetadata, now = new Date()): { stem: string; frontmatter: Record<string, unknown>; text: string } {
  const title = meta.title ?? entry.title ?? firstSentence(entry.text);
  const stem = meta.stem ?? stemFor(title);
  const topics = (meta.topics ?? []).map(value => value.startsWith("[[") ? value : `[[${value}]]`);
  const sections = recordSections(entry), about = entry.about.slice(0, 20);
  const frontmatter: Record<string, unknown> = {
    title, description: meta.description ?? firstSentence(sections?.[0]?.[1] ?? entry.text),
    type: meta.type ?? (sections || entry.kind === "fail" ? "method" : entry.kind === "decision" ? "decision" : "insight"),
    ...(meta.domain ? { domain: meta.domain } : {}), topics, promoted_from: `mem:${entry.id}`, promoted_at: localDate(now),
  };
  // A Record-derived fail note's Evidence already lists its anchors (amem joins them with ", "), so Anchors skips those.
  const evidence = new Set(sections?.find(([label]) => label === "Evidence")?.[1].split(", ") ?? []);
  // A path is implied by its own `path#symbol` anchor, so only the symbol line is kept.
  const all = sections ? anchors(about) : [], covered = [...evidence, ...all];
  const listed = all.filter(item => !evidence.has(item) && !covered.some(other => other.startsWith(`${item}#`)));
  const anchorSection = listed.length ? `## Anchors\n\n${bullets(listed)}\n\n` : "";
  const content = sections ? `${sections.map(([label, value]) => `## ${label}\n\n${value}\n\n`).join("")}${anchorSection}` : `${entry.text.trim()}\n\n`;
  const hints = !sections && about.length ? `${bullets(about)}\n` : "";
  const body = meta.body ?? `# ${title}\n\n${content}## Relevant Notes\n\n${hints}\n## Topics\n\n${topics.map(topic => `- ${topic}`).join("\n")}\n`;
  return { stem, frontmatter, text: emitFrontmatter(parseFrontmatter(body), frontmatter) };
}
function vaultSpec(home: string, id: string): { spec: VaultSpec; all: VaultSpec[]; denyPaths: string[] } {
  const config = loadRegistry(home), all = config.vaults, spec = all.find(v => v.id === id);
  if (!spec) throw new Error("promote: unknown vault id");
  return { spec, all, denyPaths: config.denyPaths ?? [] };
}
const reason = (error: unknown) => error instanceof Error ? error.message.slice(0, 200) : "error";
const fold = (value: string) => value.normalize("NFKC").toLowerCase().replace(/[-_\s]+/g, " ").trim();
/** Existing notes with the same stem or title, plus close FTS title matches: the link-existing choices. */
function similar(home: string, spec: VaultSpec, all: VaultSpec[], title: string, stem: string): string[] {
  const index = new VaultIndex(home, spec, all.map(v => v.path));
  try {
    index.scan();
    const words = title.normalize("NFKC").split(/[^\p{L}\p{N}]+/u).filter(word => word.length > 2).slice(0, 8);
    const hits = words.length ? index.search(words.join(" "), { limit: 5 }) : [];
    const exact = hits.filter(hit => fold(hit.title) === fold(title) || hit.path === `${stem}.md`);
    return [...exact, ...hits].map(hit => `notes/${hit.path}`).filter((path, i, list) => list.indexOf(path) === i).slice(0, 5);
  } catch { return []; } finally { index.close(); }
}
function lookup(home: string, spec: VaultSpec, all: VaultSpec[], id: string, linkTo?: string, denyPaths: string[] = []): { promoted: string[]; target?: string; canon?: CanonRowIndex } {
  const index = new VaultIndex(home, spec, all.map(v => v.path));
  try {
    index.scan();
    const promoted = index.promotedFrom(`mem:${id}`).map(path => `notes/${path}`);
    let target: string | undefined;
    if (linkTo !== undefined) target = `notes/${index.resolve(linkTo)}`;
    return { promoted, ...(target ? { target } : {}), ...(spec.canonTables !== undefined ? { canon: canonRowsForVault(index, spec, denyPaths) } : {}) };
  } finally { index.close(); }
}

/** One refusal for a missing, withheld, superseded or non-durable entry, so it does not reveal which. */
const unavailable = () => issue("AMEM", "entry is not promotable: it is missing from this project, superseded, withheld by policy or not a durable entry; run vmem promote-from-amem <vault> without an id to list the entries that are");
/**
 * Two-step promotion of one agent-mem entry. Without `confirm` nothing is written and the result carries
 * the full note text (or the link to record) and a fingerprint. With `confirm` the fingerprint must match
 * the recomputed preview; then the note is created through applyWrite, one LEARN event is appended, and
 * the vault link is recorded last. If that last step fails the candidate stays listed, and a rerun finds
 * the note through `promoted_from` and offers link-only instead of a second note.
 */
export async function promoteFromAmem(home: string, request: PromoteRequest, options: { env?: NodeJS.ProcessEnv; project?: string; cwd?: string; seam?: SeamFactory; now?: Date } = {}): Promise<PromoteResult> {
  const now = options.now ?? new Date();
  const base: PromoteResult = { ok: false, action: "create", applied: false, id: request.id, path: null, issues: [] };
  if (!ID.test(request.id)) return { ...base, issues: [issue("AMEM", "expected a 32-hex agent-mem entry id")] };
  const { spec, all, denyPaths } = vaultSpec(home, request.vault);
  if (spec.write === "none" || (request.channel === "mcp" && spec.write !== "mcp")) return { ...base, issues: [issue("POLICY", "vault write policy refuses this channel")] };
  // A create is refused by applyWrite; a link writes no note, so it is asked here for both.
  const unenforceable = unenforceablePii(spec);
  if (unenforceable) return { ...base, issues: [issue("PII_POLICY", unenforceable)] };
  const open = (bound?: AmemSeam) => (options.seam ?? defaultSeam)({ env: options.env, ...(bound ? { ...(bound.home ? { home: bound.home } : {}), project: bound.project } : options.project ? { project: options.project } : {}), ...(options.cwd ? { cwd: options.cwd } : {}), piiPatterns: loadRegistry(home).piiPatterns });
  const seam = await open();
  // An open store answers from its last index while another process holds the index lock. Opening one reads the log or throws.
  const reread = async <T>(read: (fresh: AmemSeam) => T | Promise<T>): Promise<T> => {
    const fresh = await open(seam);
    try { return await read(fresh); } finally { fresh.close(); }
  };
  /** Records the link; returns what went wrong, or undefined once it is saved. agent-mem can fail after the link is on disk, so the outcome can stay unknown. */
  const recordLink = async (path: string): Promise<{ unknown: boolean; text: string } | undefined> => {
    try { await seam.recordLink(request.id, path); return undefined; } catch (error) {
      try { return await reread(fresh => fresh.linkedPath(request.id, path)) === path ? undefined : { unknown: false, text: `was not recorded (${reason(error)})` }; }
      catch { return { unknown: true, text: `could not be confirmed and may have been recorded (${reason(error)})` }; }
    }
  };
  /** agent-mem screens the note path as well as the entry, so a path it refuses could never be linked. */
  const linkRefusal = async (path: string, advice: string): Promise<WriteIssue | undefined> => {
    // A caller's own seam may predate checkLink; that is not a refused path.
    if (typeof seam.checkLink !== "function") throw new Error("promote: this AmemSeam has no checkLink; update the adapter to implement checkLink(id, path)");
    try { await seam.checkLink(request.id, path); return undefined; }
    catch (error) { return issue("AMEM", `agent-mem refuses to link this note path (${reason(error)}); nothing was written; ${advice}`, path); }
  };
  try {
    const entry = await seam.entry(request.id);
    if (!entry) return { ...base, issues: [unavailable()] };
    const linked = seam.linkedPath(request.id) ?? null;
    const { promoted, target, canon } = lookup(home, spec, all, request.id, request.linkTo, denyPaths);
    if (canon?.warnings.length) base.canonTableWarnings = [...canon.warnings];
    // Link-only: an earlier promotion already created the note, or the caller chose an existing note.
    const existing = target ?? promoted[0];
    if (existing) {
      // The fingerprint keeps the entry's first link; whether this note is linked is a question about the exact path.
      const alreadyLinked = seam.linkedPath(request.id, existing) === existing;
      // Also for a saved link: the policy may have changed since, and agent-mem would refuse to record it again.
      const refused = await linkRefusal(existing, "rename the note to another stem or link another note");
      if (refused) return { ...base, action: "link", path: existing, linked, issues: [refused] };
      const fingerprint = sha({ action: "link", id: request.id, path: existing, linked, vault: spec.id });
      const result: PromoteResult = { ...base, action: "link", path: existing, fingerprint, linked: alreadyLinked ? existing : linked, alreadyLinked, ok: true,
        ...(promoted.length && !target ? { choices: [`link-only ${existing}`] } : {}) };
      if (request.confirm !== true) return { ...result, preview: true };
      if (request.fingerprint !== fingerprint) return { ...result, ok: false, issues: [issue("V09", "stale or missing preview fingerprint")] };
      if (alreadyLinked) return { ...result, applied: false };
      const failed = await recordLink(existing);
      if (failed) return { ...result, ok: false, applied: failed.unknown ? null : false, issues: [issue("LINK", `the agent-mem link ${failed.text}; no note was changed; preview again to see whether the link exists`)] };
      return { ...result, applied: true, linked: existing };
    }
    const draft = draftNote(entry, request, now);
    if (!draft.stem) return { ...base, issues: [issue("V04", "cannot derive an ASCII stem from the title; pass --stem")] };
    let path: string;
    try { path = notePath(draft.stem); } catch { return { ...base, issues: [issue("V04", "expected a flat lowercase ASCII stem")] }; }
    const refused = await linkRefusal(path, "choose another stem");
    if (refused) return { ...base, path, issues: [refused] };
    const operation = { op: "create" as const, path: draft.stem, frontmatter: {}, body: draft.text };
    const planned = applyWrite(home, { vault: spec.id, operation, channel: request.channel ?? "cli", dryRun: true }, { env: options.env, now });
    const v08 = planned.issues.some(i => i.code === "V08") || (planned.possibleDuplicates?.length ?? 0) > 0;
    const possibleDuplicates = v08 ? [...new Set([...(planned.possibleDuplicates ?? []), ...similar(home, spec, all, String(draft.frontmatter.title), draft.stem)])].filter(p => p !== path) : [];
    const fingerprint = sha({ action: "create", id: request.id, write: planned.fingerprint, text: draft.text, linked, vault: spec.id });
    const text = planned.ok ? stampContentChanges(operation, planOperation(operation, new Map()), localDate(now))[0]!.after! : draft.text;
    const result: PromoteResult = { ...base, ok: planned.ok, path, text, fingerprint, issues: planned.issues, linked,
      ...(possibleDuplicates.length ? { possibleDuplicates, choices: ["create", ...possibleDuplicates.map(p => `link-existing ${p}`)] } : {}) };
    if (canon !== undefined) {
      const matches = planned.ok ? matchCanonRows(canon, `${String(draft.frontmatter.title ?? "")}\n${parseFrontmatter(text).body}`) : [];
      result.canonRowMatches = matches;
      if (matches.length) result.choices = [...new Set([...(result.choices ?? ["create"]), ...matches.map(row => `link-existing ${row.path}`)])];
    }
    if (request.confirm !== true || !planned.ok) return { ...result, preview: request.confirm !== true };
    if (request.fingerprint !== fingerprint) return { ...result, ok: false, issues: [issue("V09", "stale or missing preview fingerprint")] };
    // Planning takes time and the two stores share no lock: ask again right before the write. Later changes end in LINK.
    let current: unknown;
    try { current = await reread(fresh => fresh.entry(request.id)); }
    catch (error) { return { ...base, issues: [issue("AMEM", `the entry could not be read again before the write (${reason(error)}); nothing was written; run the same confirm again`)] }; }
    if (!current) return { ...base, issues: [unavailable()] };
    const note = applyWrite(home, { vault: spec.id, operation, channel: request.channel ?? "cli",
      log: { type: "LEARN", project: logProjectFor(seam.project, request.logProject), source: `mem:${request.id}`, dest: path, note: `promoted: ${entry.kind}` } }, { env: options.env, now });
    if (!note.ok || !note.applied) return { ...result, ok: false, applied: note.applied, note, issues: note.issues };
    const failed = await recordLink(path);
    if (failed) return { ...result, ok: false, applied: true, note, linked: null, choices: [`link-only ${path}`],
      issues: [issue("LINK", `note created but the agent-mem link ${failed.text}; preview again and record the link only if this note is offered; if the entry is refused, keep the note and reconcile it by hand`)] };
    return { ...result, ok: note.log?.ok !== false, applied: true, note, linked: path, issues: note.log?.ok === false ? note.log.issues : [] };
  } finally { seam.close(); }
}
export interface PromotionCandidates {
  projects: { project: string; candidates: { id: string; project: string; kind: string; title: string | null; at: string }[] }[];
  /** Only with `allProjects`: projects that could not be read, with agent-mem's cause and remedy. */
  skipped?: SkippedProject[];
}
/** Candidate table: one project (default: the current one) or every readable project. */
export async function listPromotionCandidates(options: { env?: NodeJS.ProcessEnv; project?: string; cwd?: string; allProjects?: boolean; limit?: number; piiPatterns?: string[]; seam?: SeamFactory }): Promise<PromotionCandidates> {
  const limit = options.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error("limit: expected integer 1..200");
  const brief = (c: AmemCandidate) => ({ id: c.id, project: c.project, kind: c.kind, title: c.title ?? firstSentence(c.text), at: c.at });
  if (options.allProjects) {
    const { allProjectCandidates } = await import("./amem/seam.ts");
    const { projects, skipped } = await allProjectCandidates({ env: options.env, limit, piiPatterns: options.piiPatterns });
    return { projects: projects.map(p => ({ project: p.project, candidates: p.candidates.map(brief) })), ...(skipped.length ? { skipped } : {}) };
  }
  const seam = await (options.seam ?? defaultSeam)({ env: options.env, ...(options.project ? { project: options.project } : {}), ...(options.cwd ? { cwd: options.cwd } : {}), piiPatterns: options.piiPatterns });
  try { return { projects: [{ project: seam.project, candidates: (await seam.candidates(limit)).map(brief) }] }; }
  finally { seam.close(); }
}
/** The console's list over all projects. It also serves people who do not use agent-mem, so without a memory home it is empty. */
export async function consoleCandidates(options: { limit: number; piiPatterns?: string[]; env?: NodeJS.ProcessEnv }): Promise<PromotionCandidates> {
  try { return await listPromotionCandidates({ ...options, allProjects: true }); }
  catch (error) { if ((error as { code?: unknown } | null)?.code === "AMEM_HOME_MISSING") return { projects: [] }; throw error; }
}
