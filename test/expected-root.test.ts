import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../src/cli.ts";
import { createVaultMcp } from "../src/mcp-vault.ts";
import { withExpectedRoot } from "../src/expected-root.ts";
import { addVault, loadRegistry, LOCK_FILE, removeVault } from "../src/registry.ts";

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vmem-expected-root-")));
  const home = join(root, "home"), vault = join(root, "vault"), other = join(root, "other"), alias = join(root, "alias");
  for (const path of [vault, other]) mkdirSync(join(path, "notes"), { recursive: true });
  symlinkSync(vault, alias, "dir");
  writeFileSync(join(vault, "notes/research.md"), "---\ntype: moc\ndescription: Synthetic directory.\n---\n# Research\n");
  const registration = { id: "mine", kind: "personal", write: "mcp" };
  addVault(home, { ...registration, path: alias });
  const env = { VMEM_HOME: home, HOME: root };
  return { root, home, vault, other, alias, env, registration, close: () => rmSync(root, { recursive: true, force: true }) };
}
const tree = (path: string): unknown => readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
  .map(entry => [entry.name, entry.isDirectory() ? tree(join(path, entry.name)) : readFileSync(join(path, entry.name), "base64")]);

const createArgs = ["new", "mine", "alpha", "--type", "insight", "--domain", "research", "--topics", "research", "--description", "Synthetic finding."];
const appendArgs = ["append", "mine", "alpha", "--section", "Findings", "--markdown", "A synthetic result"];
const patchArgs = ["patch", "mine", "alpha", "--old", "A synthetic result", "--new", "Updated finding"];

test("new, append and patch verify canonical roots and refuse mismatches without changes", () => {
  const f = fixture();
  try {
    expect(loadRegistry(f.home).vaults[0]?.path).toBe(f.vault);
    const snapshot = () => [tree(f.home), tree(f.vault), tree(f.other)];
    for (const args of [createArgs, appendArgs, patchArgs]) {
      const before = snapshot();
      const failed = run([...args, "--expected-root", f.other, "--json"], f.env);
      expect(failed.code).toBe(1);
      expect(JSON.parse(failed.text)).toMatchObject({ ok: false, applied: false, issues: [{ code: "VAULT_DRIFT", message: expect.stringContaining("check vmem vaults list, then preview again") }] });
      expect(() => run([...args, "--expected-root", "relative", "--json"], f.env)).toThrow("absolute vault directory");
      expect(snapshot()).toEqual(before);
      const matched = run([...args, "--expected-root", f.alias, "--json"], f.env);
      expect(JSON.parse(matched.text)).toMatchObject({ ok: true, applied: true });
      expect(matched.code).toBe(0);
    }
    expect(readFileSync(join(f.vault, "notes/alpha.md"), "utf8")).toContain("Updated finding");
  } finally { f.close(); }
});

test("MCP guarded writes use the live binding even after re-registration", async () => {
  const f = fixture();
  try {
    const mcp = createVaultMcp(f.home, f.env);
    expect(mcp.tools.find(tool => tool.name === "vmem_create")?.inputSchema.properties).toHaveProperty("expectedRoot");
    expect(mcp.tools.find(tool => tool.name === "vmem_read")?.inputSchema.properties).not.toHaveProperty("expectedRoot");
    const create = { vault: "mine", stem: "alpha", type: "insight", domain: "research", topics: ["research"], description: "Synthetic finding." };
    expect(await mcp.handlers.vmem_create!({ ...create, expectedRoot: f.alias })).toMatchObject({ ok: true, applied: true });
    const append = { vault: "mine", path: "alpha", section: "Findings", markdown: "A second lantern." };
    expect(await mcp.handlers.vmem_append!({ ...append, expectedRoot: f.alias })).toMatchObject({ ok: true, applied: true });
    const patch = { vault: "mine", path: "alpha", oldString: "A second lantern.", newString: "A third lantern." };
    expect(await mcp.handlers.vmem_patch!({ ...patch, expectedRoot: "relative" })).toMatchObject({ refused: true, issues: [{ code: "V01" }] });
    expect(await mcp.handlers.vmem_patch!({ ...patch, expectedRoot: f.alias })).toMatchObject({ ok: true, applied: true });
    removeVault(f.home, "mine", true);
    addVault(f.home, { ...f.registration, path: f.other });
    const before = [tree(f.home), tree(f.vault), tree(f.other)];
    for (const [name, args] of [["vmem_create", create], ["vmem_append", append], ["vmem_patch", patch]] as const) {
      expect(await mcp.handlers[name]!({ ...args, expectedRoot: f.alias })).toMatchObject({ refused: true, issues: [{ code: "VAULT_DRIFT" }] });
    }
    expect([tree(f.home), tree(f.vault), tree(f.other)]).toEqual(before);
  } finally { f.close(); }
});

test("guard keeps the registration lock through asynchronous work and preserves existing locks", async () => {
  const f = fixture();
  try {
    await withExpectedRoot(f.home, "mine", f.alias, async () => {
      await Promise.resolve();
      const child = Bun.spawnSync([process.execPath, "bin/vmem.js", "vaults", "remove", "mine", "--confirm"], { env: { ...process.env, ...f.env } });
      expect(child.exitCode).toBe(1);
      expect(child.stderr.toString()).toContain("registry is locked");
      expect(loadRegistry(f.home).vaults[0]?.path).toBe(f.vault);
      const refused = run([...createArgs, "--expected-root", f.alias, "--json"], f.env);
      expect(JSON.parse(refused.text)).toMatchObject({ issues: [{ code: "LOCKED" }] });
      expect(readdirSync(f.home)).toContain(LOCK_FILE);
    });
    expect(readdirSync(f.home)).not.toContain(LOCK_FILE);
    expect(removeVault(f.home, "mine", true).applied).toBe(true);
  } finally { f.close(); }
});


test("registered vault commands borrow the guard and keep the root on a generated confirmation", () => {
  const f = fixture();
  try {
    const args = ["vaults", "remove", "mine", "--expected-root", f.alias];
    const preview = run(args, f.env);
    expect(preview.code).toBe(0);
    expect(preview.text).toContain(`--expected-root ${f.alias}`);
    expect(run([...args, "--confirm", "--json"], f.env).code).toBe(0);
    expect(loadRegistry(f.home).vaults).toEqual([]);
    expect(readFileSync(join(f.vault, "notes/research.md"), "utf8")).toContain("# Research");
    expect(readdirSync(f.home)).not.toContain(LOCK_FILE);
  } finally { f.close(); }
});

test("proposal submission and confirmation reuse the guarded registry lock", async () => {
  const f = fixture();
  try {
    const mcp = createVaultMcp(f.home, f.env);
    const vault = "mine", expectedRoot = f.alias;
    const operation = {
      op: "create", path: "candidate",
      frontmatter: { type: "insight", domain: "research", description: "Synthetic finding.", topics: ["[[research]]"] },
      body: "# Candidate\n\nSynthetic finding.\n\n## Topics\n\n- [[research]]\n",
    };
    const submitted = await mcp.handlers.vmem_proposal_submit!({ vault, expectedRoot, operation }) as { id: string; ok: boolean };
    expect(submitted.ok).toBe(true);
    const args = { vault, expectedRoot, id: submitted.id };
    const preview = await mcp.handlers.vmem_proposal_apply!(args) as { fingerprint: string };
    expect(preview.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(await mcp.handlers.vmem_proposal_apply!({ ...args, confirm: true, fingerprint: preview.fingerprint })).toMatchObject({ applied: true, state: "applied" });
    expect(readFileSync(join(f.vault, "notes/candidate.md"), "utf8")).toContain("Synthetic finding.");
    expect(readdirSync(f.home)).not.toContain(LOCK_FILE);
  } finally { f.close(); }
});
