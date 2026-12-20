import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const versionPattern = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/**
 * The compiled release bundles agent-mem from bun.lock, while the npm installation resolves the declared range to
 * the newest published version. A lock older than that newest version ships compiled users an older agent-mem than
 * JIT users get (#469), so the tag waits until the lock is refreshed. `published` returns the versions in the
 * range; a failed lookup refuses rather than passes.
 */
export function lockedAgentMemProblem(cwd: string, published: (range: string) => string[]): string {
  let range: unknown, locked: string | undefined;
  try {
    range = (JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as { dependencies?: Record<string, unknown> } | null)?.dependencies?.["@staix/agent-mem"];
    locked = /"@staix\/agent-mem": \["@staix\/agent-mem@([^"]+)"/.exec(readFileSync(join(cwd, "bun.lock"), "utf8"))?.[1];
  } catch { /* Refused below with the same next step as a missing entry. */ }
  if (typeof range !== "string" || !locked || !versionPattern.test(locked)) {
    return "Cannot read the @staix/agent-mem range from package.json or its locked version from bun.lock. Run bun install, commit bun.lock via a PR, then retry.";
  }
  let versions: string[];
  try {
    versions = published(range).filter(value => versionPattern.test(value));
  } catch (cause) {
    return `Cannot look up the published @staix/agent-mem versions in ${range} (${cause instanceof Error ? cause.message.split("\n")[0] : String(cause)}). Check registry access, then retry.`;
  }
  const newest = versions.sort(Bun.semver.order).at(-1);
  if (!newest) return `No published @staix/agent-mem version matches ${range}. Check the declared range, then retry.`;
  if (Bun.semver.order(locked, newest) < 0) {
    return `bun.lock pins @staix/agent-mem ${locked}, older than ${newest}, the newest published in ${range}, and the compiled release bundles the locked version. Run bun update @staix/agent-mem, merge the refreshed bun.lock via a PR, then retry.`;
  }
  return "";
}

/** Published versions of @staix/agent-mem in `range`, from the npm registry. */
export function npmPublished(range: string): string[] {
  const value: unknown = JSON.parse(execFileSync("npm", ["view", `@staix/agent-mem@${range}`, "version", "--json"], { encoding: "utf8", timeout: 30_000 }) || "[]");
  return (Array.isArray(value) ? value : [value]).filter((item): item is string => typeof item === "string");
}

export function releaseTag(cwd: string, push: boolean): string {
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", timeout: 30_000 }).trim();
  if (git("branch", "--show-current") !== "main") throw new Error("Release tags require main. Run git switch main.");
  if (git("status", "--porcelain", "--untracked-files=all")) throw new Error("Release tags require a clean tree. Commit or stash all changes, including untracked files, then retry.");
  git("fetch", "origin", "+refs/heads/main:refs/remotes/origin/main", "--no-tags");
  const head = git("rev-parse", "HEAD");
  if (head !== git("rev-parse", "refs/remotes/origin/main")) throw new Error("Main must be up to date with origin/main. Run git pull --ff-only; if main has local-only commits, move them to a PR branch first.");
  const { version } = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as { version: string };
  if (typeof version !== "string" || !versionPattern.test(version)) throw new Error("Invalid package version. Bump package.json to a valid release version and add ## [x.y.z] - YYYY-MM-DD to CHANGELOG.md via a release-prep PR first.");
  const tag = `v${version}`;
  if (git("ls-remote", "--tags", "origin", `refs/tags/${tag}`)) {
    throw new Error(`${tag} already exists on origin. Bump package.json and add a dated CHANGELOG entry via a release-prep PR first.`);
  }
  git("fetch", "origin", "--tags");
  const tags = git("tag", "--list", "v*").split("\n").filter(Boolean);
  const reuse = push && tags.includes(tag);
  if (tags.includes(tag) && !push) throw new Error(`${tag} already exists locally. Run bun run release:tag --push to publish it after validation, or bump the version via a release-prep PR.`);
  if (reuse && git("cat-file", "-t", `refs/tags/${tag}`) !== "tag") {
    throw new Error(`${tag} is not an annotated tag. Inspect and delete the unpublished local tag, then recreate it with bun run release:tag --push.`);
  }
  if (reuse && git("rev-parse", `refs/tags/${tag}^{commit}`) !== head) {
    throw new Error(`${tag} points elsewhere, not at HEAD ${head}. Inspect and delete the unpublished local tag, then recreate it with bun run release:tag --push.`);
  }
  const versions = tags.filter(value => !reuse || value !== tag).map(value => value.slice(1)).filter(value => versionPattern.test(value));
  if (versions.some(previous => Bun.semver.order(version, previous) <= 0)) throw new Error("Package version must be bumped above existing release tags. Bump package.json and add ## [x.y.z] - YYYY-MM-DD to CHANGELOG.md via a release-prep PR first.");
  const prefix = `## [${version}] - `;
  if (!readFileSync(join(cwd, "CHANGELOG.md"), "utf8").split("\n")
    .some(line => line.startsWith(prefix) && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(line.slice(prefix.length)))) {
    throw new Error("CHANGELOG needs a dated entry for the package version. Bump package.json and add ## [x.y.z] - YYYY-MM-DD to CHANGELOG.md via a release-prep PR first.");
  }
  if (!reuse) git("tag", "-a", tag, head, "-m", `Release ${tag}`);
  if (push) {
    try {
      git("push", "origin", `refs/tags/${tag}:refs/tags/${tag}`);
    } catch (cause) {
      throw new Error(`Push of ${tag} failed; the local tag is preserved. Check origin access and connectivity, then retry bun run release:tag --push.`, { cause });
    }
  }
  return tag;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.some(arg => arg !== "--push") || args.length > 1) throw new Error("Unknown or repeated release:tag argument. Use bun run release:tag [--push].");
  // Stale documentation stamps refuse the tag; the checker prints each stale document and the restamp step.
  if (Bun.spawnSync([process.execPath, "run", "check-docs", "--require-fresh"], { stdout: "inherit", stderr: "inherit" }).exitCode !== 0) process.exit(1);
  const stale = lockedAgentMemProblem(process.cwd(), npmPublished);
  if (stale) throw new Error(stale);
  const tag = releaseTag(process.cwd(), args.includes("--push"));
  console.log(`${tag} created${args.includes("--push") ? " and pushed" : " locally; use --push explicitly to publish the tag"}`);
}
