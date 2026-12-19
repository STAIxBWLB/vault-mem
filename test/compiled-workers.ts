// From the repo, compile both entries and move the binaries into an empty directory:
// bun build --compile --aot bin/vmem.js src/ui/inbox-worker.ts --asset skills --outfile <stage>/vmem
// bun build --compile --aot test/compiled-workers.ts src/ui/inbox-worker.ts --outfile <stage>/probe
// Run ./probe ./vmem there. The console plugin needs a separate caller.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addSpec } from "../src/registry.ts";
import { specGit } from "../src/spec-git.ts";
import { runInboxSource } from "../src/ui/inbox.ts";

assert(Bun.isStandaloneExecutable && process.argv[2], "run the compiled probe with the moved vmem executable");
const binary = realpathSync(process.argv[2]);
const root = realpathSync(mkdtempSync(join(tmpdir(), "vmem-compiled-")));
try {
  const repo = join(root, "repo"), home = join(root, "state");
  const env = { HOME: root, VMEM_HOME: home, AMEM_HOME: join(root, "memory"), AGENTHUB_HOME: join(root, "hub"), PATH: "/usr/bin:/bin" };
  Object.assign(process.env, env);
  const pkg = join(root, "package"), tools = join(root, "tools");
  mkdirSync(join(pkg, "bin"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@staix/vault-mem", version: "1.0.0" }));
  writeFileSync(join(pkg, "bin/vmem.js"), "");
  mkdirSync(tools);
  const preview = () => spawnSync(binary, ["setup", "jcode", "--root", pkg, "--json"],
    { env: { ...env, PATH: tools }, encoding: "utf8", timeout: 5000 });
  assert.notEqual(preview().status, 0);
  writeFileSync(join(tools, "bun"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  const selected = preview();
  assert.equal(selected.status, 0, selected.stderr);
  assert.deepEqual(JSON.parse(selected.stdout).entry, { command: join(tools, "bun"), args: ["--smol", join(pkg, "bin/vmem.js"), "mcp"] });
  mkdirSync(repo);
  const git = (...args: string[]) => specGit(repo, ["-c", "user.name=Synthetic", "-c", "user.email=test@example.invalid", ...args], { env });
  git("-c", "init.templateDir=", "init", "-q");
  writeFileSync(join(repo, "SPEC.md"), "---\nid: root\ntype: goal\ntitle: Root\n---\n# Root\n");
  git("add", "SPEC.md");
  git("commit", "-qm", "Synthetic root");
  addSpec(home, { id: "fixture", path: repo, write: "cli", pii: "allow" }, env);
  for (const input of ["not JSON", "[]", '"../outside"', JSON.stringify("x".repeat(4097))]) {
    const refused = spawnSync(binary, ["--vmem-spec-gitlinks", repo], { input, env, encoding: "utf8", timeout: 5000 });
    assert.equal(refused.status, 1);
    assert.equal(JSON.parse(refused.stdout).code, "IO");
  }
  const create = (parent: string) => spawnSync(binary,
    ["spec", "create", parent + "/child.md", "--id", "child", "--type", "module", "--title", "Child", "--parent", "root", "--json"],
    { cwd: root, env, encoding: "utf8", timeout: 20000 });
  git("update-index", "--add", "--cacheinfo", "160000", git("rev-parse", "HEAD").stdout.toString().trim(), "sub");
  const blocked = create("sub");
  assert.equal(blocked.status, 1);
  assert.match(blocked.stdout + blocked.stderr, /crosses or aliases a submodule gitlink/);
  const allowed = create("local");
  assert.equal(allowed.status, 0, allowed.stdout + allowed.stderr);
  assert.equal(JSON.parse(allowed.stdout).changed, true);
  const rows = await runInboxSource(home, { kind: "candidates" }).result;
  assert.deepEqual(rows.items, []);
  assert.equal(rows.more, 0);
  // Require an error from inside the worker as a control for the empty result.
  writeFileSync(join(home, "vmem.config.json"), "{");
  await assert.rejects(runInboxSource(home, { kind: "candidates" }).result, /invalid JSON/);
  console.log("compiled gitlink and inbox workers: ok");
} finally {
  rmSync(root, { recursive: true, force: true });
}
