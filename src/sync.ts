import { runtimeEnv } from "./runtime.ts";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import type { SpawnSyncReturns } from "node:child_process";
import { loadRegistry } from "./registry.ts";
import { isDenied, memoryGitArgv, memoryGitEnv } from "./platform.ts";
import type { WriteIssue } from "./write-types.ts";

/** Paths sync may stage; everything else in the clone is left alone (and reported). */
const STAGE_PREFIXES = ["notes/", "reports/"];
/**
 * The assertion journal's segments, `assertions/<16 lowercase hex>.jsonl` directly under `assertions/`. A prefix
 * would stage the journal's `assertions.lock` and any stray or nested path with it, so the file's shape decides.
 */
const ASSERTION_SEGMENT = /^assertions\/[0-9a-f]{16}\.jsonl$/;
const STAGE_PATTERNS = ["assertions/<segment>.jsonl"];
const STAGE_FILES = ["log"];
const GIT_TIMEOUT_MS = 60_000;
export interface SyncResult {
  ok: boolean;
  applied: boolean;
  preview?: boolean;
  vault: string;
  remote: { configured: string | null; origin: string | null; push?: string[]; matches: boolean };
  branch: string | null;
  /** Planned changed paths that will be staged and committed. */
  paths: string[];
  /** Changed paths outside the staged prefixes, patterns and files: never staged. */
  ignored: string[];
  ahead: number;
  behind: number;
  fingerprint?: string;
  commit?: string;
  pushed?: boolean;
  issues: WriteIssue[];
}
/** A git call; `cause` names why a failed call failed (timeout, signal or the last stderr line). */
type Git = (args: string[], options?: { allowFail?: boolean }) => SpawnSyncReturns<string> & { cause: string };
const issue = (code: string, message: string): WriteIssue => ({ code, severity: "error", message });
/** Compare remotes after removing transport noise: scheme, credentials, trailing .git and slash. Host remotes compare case-insensitively without a trailing .git; local and file: paths keep their case and their .git suffix. */
export function sameRemote(a: string, b: string): boolean {
  const norm = (url: string) => {
    let value = url.trim();
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
      try { const parsed = new URL(value); if (parsed.protocol === "file:") return decodeURIComponent(parsed.pathname).replace(/\/+$/, ""); value = `${parsed.hostname}${parsed.port && !["22", "443"].includes(parsed.port) ? `:${parsed.port}` : ""}${parsed.pathname}`; }
      catch { return value; }
    } else if (value.startsWith("/")) return value.replace(/\/+$/, ""); // local: `x` and `x.git` are different repositories
    else if (/^[^/@:]+@[^:]+:/.test(value) || /^[^/:]+:[^/]/.test(value)) value = value.replace(/^[^@]+@/, "").replace(":", "/");
    return value.replace(/\/+$/, "").replace(/\.git$/, "").toLowerCase();
  };
  return norm(a) === norm(b);
}
/** Time budget of the console's local sync check. */
const GIT_TIMEOUT_BUDGET_MS = 1000;
/** The paths `vmem sync` stages (STAGE_PREFIXES, STAGE_PATTERNS, then STAGE_FILES), as people read them. */
export const STAGED_DESCRIPTION = ((items: string[]) => items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : items.join(""))([...STAGE_PREFIXES, ...STAGE_PATTERNS, ...STAGE_FILES]);
type SpawnResult = { exitCode: number | null; signalCode?: string | number | null; exitedDueToTimeout?: boolean; stderr: { toString(): string } };
/** Why a git call failed: its timeout or signal when it left no exit code, else the last stderr line. */
function failureCause(result: SpawnResult, budgetMs: number): string {
  if (result.exitedDueToTimeout) return `timed out after ${budgetMs / 1000} s`;
  if (result.exitCode === null) return `killed by ${result.signalCode ?? "a signal"}`;
  return result.stderr.toString().trim().split("\n").at(-1)?.slice(0, 300) || "error";
}
const NEXT_STEP = { console: "inspect the vault Git state in System and retry", sync: "check `git -C <vault> status`, then rerun vmem sync", doctor: "check `git -C <vault> status`, then rerun vmem doctor" } as const;
function gitIn(cwd: string, env: NodeJS.ProcessEnv, deadline?: number, context: keyof typeof NEXT_STEP = "sync"): Git {
  return (args, options = {}) => {
    const timeout = deadline === undefined ? GIT_TIMEOUT_MS : deadline - Date.now();
    if (timeout <= 0) throw new Error(`git ${args[0]} not started: the ${GIT_TIMEOUT_BUDGET_MS / 1000} s budget is used up; ${NEXT_STEP[context]}`);
    const argv = memoryGitArgv(["-C", cwd, ...args]);
    const result = Bun.spawnSync(argv, { env: memoryGitEnv({ ...env, GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" }, { repositoryIsolation: true }), stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout });
    // A timeout or signal leaves no exit code and usually no stderr, so `cause` names it instead.
    const cause = result.exitCode === 0 ? "" : failureCause(result, deadline === undefined ? GIT_TIMEOUT_MS : GIT_TIMEOUT_BUDGET_MS);
    const out = { status: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString(), pid: result.pid, output: [], signal: null, cause } as unknown as ReturnType<Git>;
    if (!options.allowFail && result.exitCode !== 0) throw Object.assign(new Error(`git ${args[0]} failed: ${cause}${result.exitCode === null ? `; ${NEXT_STEP[context]}` : ""}`), { git: true });
    return out;
  };
}
/** Find the winning rewrite that would move a configured URL away from the registry remote. */
function applicableRewrites(git: Git, remote: string): string[] {
  const config = (args: string[]) => {
    const out = git(["config", "--null", ...args], { allowFail: true });
    return out.status === 0 ? out.stdout.slice(0, -1).split("\0") : [];
  };
  const insteadOf = new Map<string, string[]>(), pushInsteadOf = new Map<string, string[]>();
  for (const entry of config(["--get-regexp", "^url\\..*\\.(insteadof|pushinsteadof)$"])) {
    const separator = entry.indexOf("\n");
    const key = separator < 0 ? entry : entry.slice(0, separator);
    const prefix = separator < 0 ? "" : entry.slice(separator + 1);
    if (!prefix) return [key];
    const suffix = key.endsWith(".pushinsteadof") ? ".pushinsteadof" : ".insteadof";
    const rules = suffix === ".pushinsteadof" ? pushInsteadOf : insteadOf;
    const base = key.slice("url.".length, -suffix.length);
    const prefixes = rules.get(base) ?? [];
    prefixes.push(prefix);
    rules.set(base, prefixes);
  }

  // Git groups rules by replacement base and keeps the first match when lengths tie.
  const match = (url: string, rules: Map<string, string[]>, suffix: string) => {
    let winner: { base: string; prefix: string; suffix: string } | undefined;
    for (const [base, prefixes] of rules) {
      for (const prefix of prefixes) {
        if (prefix.length > (winner?.prefix.length ?? 0) && url.startsWith(prefix)) winner = { base, prefix, suffix };
      }
    }
    return winner;
  };
  const fetchUrls = config(["--get-all", "remote.origin.url"]);
  const explicitPushUrls = config(["--get-all", "remote.origin.pushurl"]);
  const checks = [
    ...[remote, ...fetchUrls, ...explicitPushUrls].map(url => ({ url, push: false })),
    ...[remote, ...(explicitPushUrls.length ? [] : fetchUrls)].map(url => ({ url, push: true })),
  ];
  for (const { url, push } of checks) {
    const rule = (push ? match(url, pushInsteadOf, "pushinsteadof") : undefined) ?? match(url, insteadOf, "insteadof");
    if (rule && !sameRemote(rule.base + url.slice(rule.prefix.length), remote)) {
      return [`url.${rule.base}.${rule.suffix} ${rule.prefix}`];
    }
  }
  return [];
}
/** Local-only origin validation shared by doctor and sync; never fetches or pushes. */
export function originCheck(root: string, remote: string, env: NodeJS.ProcessEnv = runtimeEnv(), context: "sync" | "doctor" = "sync"): { ok: boolean; origin: string | null; fetchUrls: string[]; pushUrls: string[]; issue?: string } {
  const git = gitIn(root, env, undefined, context);
  if (realpathSync(git(["rev-parse", "--show-toplevel"]).stdout.trim()) !== root) throw new Error("vault path is not the root of its git repository");
  const origin = git(["remote", "get-url", "origin"], { allowFail: true });
  const originUrl = origin.status === 0 ? origin.stdout.trim() : null;
  // Every effective fetch and push URL must be the configured remote, and each applicable rewrite must preserve that destination.
  const lines = (args: string[]) => { const out = git(args, { allowFail: true }); return out.status === 0 ? out.stdout.split("\n").map(line => line.trim()).filter(Boolean) : []; };
  const fetchUrls = lines(["remote", "get-url", "--all", "origin"]), pushUrls = lines(["remote", "get-url", "--push", "--all", "origin"]);
  const rewrites = applicableRewrites(git, remote);
  const ok = originUrl !== null && rewrites.length === 0 && fetchUrls.length > 0 && pushUrls.length > 0 && [...fetchUrls, ...pushUrls].every(url => sameRemote(url, remote));
  return { ok, origin: originUrl, fetchUrls, pushUrls, ...(!ok ? { issue: originUrl === null ? "repository has no origin remote" : rewrites.length ? `git url rewrite ${rewrites[0]} applies to the vault remote; refusing because the push destination cannot be verified` : "an origin fetch or push URL does not match the configured remote; nothing was fetched or pushed" } : {}) };
}
function planned(path: string): boolean { return STAGE_FILES.includes(path) || STAGE_PREFIXES.some(prefix => path.startsWith(prefix)) || ASSERTION_SEGMENT.test(path); }
/** Parse `status --porcelain=v1 -z` into one entry per change; a rename or copy is one entry with both sides. */
function changedEntries(git: Git): string[][] {
  const parts = git(["status", "--porcelain=v1", "-z", "--untracked-files=all"]).stdout.split("\0").filter(Boolean), entries: string[][] = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i]!, code = entry.slice(0, 2);
    entries.push(code.includes("R") || code.includes("C") ? [entry.slice(3), parts[++i]!] : [entry.slice(3)]);
  }
  return entries;
}
/** Changed paths, both sides of a rename included, sorted and unique. */
function changed(git: Git): string[] { return [...new Set(changedEntries(git).flat())].sort(); }

/** Shared local history counts; no fetch is needed to compare stored refs. */
function aheadBehind(git: Git, upstream: string): { behind: number; ahead: number } {
  const [behind, ahead] = git(["rev-list", "--left-right", "--count", `${upstream}...HEAD`]).stdout.trim().split(/\s+/).map(Number);
  if (!Number.isSafeInteger(behind) || !Number.isSafeInteger(ahead) || behind! < 0 || ahead! < 0) throw new Error("git rev-list returned invalid counts; inspect the vault Git state in System and retry");
  return { behind: behind!, ahead: ahead! };
}
/** Local-only inbox state: dirty paths plus commits ahead of the configured tracking ref. */
export function localSyncPending(root: string, env: NodeJS.ProcessEnv = runtimeEnv()): { changed: number; ignored: number; ahead: number; upstream: boolean } {
  const git = gitIn(root, { ...env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never", GIT_NO_LAZY_FETCH: "1" }, Date.now() + GIT_TIMEOUT_BUDGET_MS, "console");
  if (realpathSync(root) !== root || realpathSync(git(["rev-parse", "--show-toplevel"]).stdout.trim()) !== root) throw new Error("sync pending requires the registered Git worktree root; check the vault path in System");
  // Only changes sync would stage count; a rename counts once. Other dirty paths are reported separately.
  const entries = changedEntries(git), dirty = entries.filter(paths => paths.some(planned)).length, ignored = entries.length - dirty;
  const none = { changed: dirty, ignored, ahead: 0, upstream: false };
  // `symbolic-ref` exits 1 only for a detached HEAD, which has no branch and so no upstream. An unborn branch
  // passes here, but its branch ref does not exist yet, so `for-each-ref` below finds no upstream.
  const branch = git(["symbolic-ref", "--quiet", "HEAD"], { allowFail: true });
  if (branch.status === 1) return none;
  if (branch.status !== 0) throw new Error("sync pending cannot read the current branch; inspect the vault Git state in System and retry");
  const upstream = git(["for-each-ref", "--format=%(upstream)", branch.stdout.trim()]).stdout.trim();
  if (!upstream) return none;
  const tracking = git(["rev-parse", "--verify", "--quiet", upstream], { allowFail: true });
  if (tracking.status === 1) return none;
  if (tracking.status !== 0) throw new Error("sync pending cannot verify the tracking ref; inspect the vault Git state in System and retry");
  return { changed: dirty, ignored, ahead: aheadBehind(git, upstream).ahead, upstream: true };
}

/**
 * Explicit, never scheduled publication of one vault clone. Without `confirm` it fetches, checks the
 * configured remote against `origin`, and previews what would be staged; nothing is committed or pushed.
 * With `confirm` and the current fingerprint it stages only notes/, reports/, assertion journal segments
 * and log, commits, rebases on the upstream and pushes. Any failure (remote mismatch, divergence that
 * cannot rebase, push refused, missing credentials) is reported with `ok: false`; it never reports
 * success it did not observe.
 */
export function syncVault(home: string, request: { vault: string; confirm?: boolean; fingerprint?: string; message?: string }, options: { env?: NodeJS.ProcessEnv } = {}): SyncResult {
  const config = loadRegistry(home), spec = config.vaults.find(v => v.id === request.vault);
  const result: SyncResult = { ok: false, applied: false, vault: request.vault, remote: { configured: spec?.remote ?? null, origin: null, matches: false }, branch: null, paths: [], ignored: [], ahead: 0, behind: 0, issues: [] };
  if (!spec) return { ...result, issues: [issue("V04", "unknown vault id")] };
  if (!spec.remote) return { ...result, issues: [issue("SYNC", "vault has no configured remote; register it with --remote")] };
  if (spec.write === "none") return { ...result, issues: [issue("POLICY", "vault write policy refuses sync")] };
  const root = realpathSync(spec.path);
  if (root !== spec.path) return { ...result, issues: [issue("V04", "registered vault path changed")] };
  // Same rule as applyWrite: a denied vault root is never synced.
  if (isDenied(root, config.denyPaths)) return { ...result, issues: [issue("V06", "vault path is denied; nothing was synced")] };
  const git = gitIn(root, options.env ?? runtimeEnv());
  try {
    const checked = originCheck(root, spec.remote, options.env ?? runtimeEnv());
    const { fetchUrls, pushUrls } = checked;
    result.remote.origin = checked.origin;
    result.remote.push = pushUrls;
    result.remote.matches = checked.ok;
    if (!checked.ok) return { ...result, issues: [issue("REMOTE", checked.issue!)] };
    const lines = (args: string[]) => { const out = git(args, { allowFail: true }); return out.status === 0 ? out.stdout.split("\n").map(line => line.trim()).filter(Boolean) : []; };
    const branch = git(["symbolic-ref", "--quiet", "--short", "HEAD"], { allowFail: true });
    if (branch.status !== 0) return { ...result, issues: [issue("SYNC", "detached HEAD; check out a branch first")] };
    result.branch = branch.stdout.trim();
    if (git(["rev-parse", "--verify", "--quiet", "REBASE_HEAD"], { allowFail: true }).status === 0 || git(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], { allowFail: true }).status === 0) return { ...result, issues: [issue("SYNC", "a rebase or merge is in progress; resolve it first")] };
    const fetch = git(["fetch", "--quiet", "--no-tags", "origin", result.branch], { allowFail: true });
    if (fetch.status !== 0) return { ...result, issues: [issue("FETCH", `fetch failed: ${fetch.cause}; check the network and credentials for origin, then rerun vmem sync`)] };
    const upstream = `origin/${result.branch}`;
    const hasUpstream = git(["rev-parse", "--verify", "--quiet", `refs/remotes/${upstream}`], { allowFail: true }).status === 0;
    if (hasUpstream) {
      const counts = aheadBehind(git, upstream);
      result.behind = counts.behind; result.ahead = counts.ahead;
    }
    const all = changed(git);
    result.paths = all.filter(planned); result.ignored = all.filter(path => !planned(path));
    // Denied files are never hashed, staged, committed or pushed: the whole sync refuses before any of that.
    const denied = result.paths.filter(path => isDenied(join(root, path), config.denyPaths));
    if (denied.length) return { ...result, paths: result.paths.filter(path => !denied.includes(path)), issues: [issue("V06", `${denied.length} changed path${denied.length === 1 ? " is" : "s are"} denied by policy; remove or revert ${denied.length === 1 ? "it" : "them"} before syncing`)] };
    const head = git(["rev-parse", "HEAD"], { allowFail: true }).stdout.trim();
    const remoteHead = hasUpstream ? git(["rev-parse", upstream]).stdout.trim() : null;
    const contents = result.paths.map(path => [path, git(["hash-object", "--", path], { allowFail: true }).stdout.trim()]);
    result.fingerprint = createHash("sha256").update(JSON.stringify({ vault: spec.id, remote: spec.remote, fetchUrls, pushUrls, branch: result.branch, head, remoteHead, contents })).digest("hex");
    if (request.confirm !== true) return { ...result, ok: true, preview: true };
    if (request.fingerprint !== result.fingerprint) return { ...result, issues: [issue("V09", "stale or missing preview fingerprint")] };
    if (result.paths.length) {
      git(["add", "--", ...result.paths]);
      const message = request.message ?? `vmem sync: ${result.paths.length} path${result.paths.length === 1 ? "" : "s"}`;
      git(["-c", "user.useConfigOnly=false", "commit", "--quiet", "--no-verify", "-m", message, "--", ...result.paths]);
      result.commit = git(["rev-parse", "HEAD"]).stdout.trim();
    }
    if (hasUpstream && result.behind > 0) {
      const rebase = git(["rebase", "--quiet", upstream], { allowFail: true });
      if (rebase.status !== 0) {
        git(["rebase", "--abort"], { allowFail: true });
        return { ...result, applied: Boolean(result.commit), issues: [issue("DIVERGED", "local and remote histories conflict; the local commit was kept and nothing was pushed. Resolve with git, then sync again")] };
      }
    }
    if (!result.commit && (!hasUpstream ? false : git(["rev-list", "--count", `${upstream}..HEAD`]).stdout.trim() === "0")) return { ...result, ok: true, applied: false, pushed: false };
    const pushNow = lines(["remote", "get-url", "--push", "--all", "origin"]);
    if (pushNow.some(url => !sameRemote(url, spec.remote!)) || applicableRewrites(git, spec.remote).length) return { ...result, applied: Boolean(result.commit), pushed: false, issues: [issue("REMOTE", "push destination changed before push; nothing was pushed")] };
    const push = git(["push", "--quiet", "--porcelain", "origin", `HEAD:refs/heads/${result.branch}`], { allowFail: true });
    if (push.status !== 0) return { ...result, applied: Boolean(result.commit), pushed: false, issues: [issue("PUSH", `push failed: ${push.cause}; the local commit was kept; check the network and push access for origin, then rerun vmem sync`)] };
    // Verify the remote really has our head before reporting success.
    git(["fetch", "--quiet", "--no-tags", "origin", result.branch]);
    const pushedHead = git(["rev-parse", upstream]).stdout.trim(), localHead = git(["rev-parse", "HEAD"]).stdout.trim();
    if (pushedHead !== localHead) return { ...result, applied: true, pushed: false, issues: [issue("PUSH", "remote head does not match the pushed commit")] };
    return { ...result, ok: true, applied: true, pushed: true, commit: localHead };
  } catch (error) {
    return { ...result, issues: [issue("SYNC", error instanceof Error ? error.message.slice(0, 400) : "git failed")] };
  }
}
