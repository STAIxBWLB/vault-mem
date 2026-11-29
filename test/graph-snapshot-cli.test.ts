import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addVault, changeSettings } from "../src/registry.ts";
import { intakeEnrichment } from "../src/enrichment.ts";
import { run } from "../src/cli.ts";
import { plugin } from "../src/ui/plugin.ts";
import { CONSOLE_ACTIONS, PAGE_RESERVE } from "../src/ui/graph-snapshot.ts";
import { snapshotNextCommand } from "../src/graph-snapshot-command.ts";
import { COMMANDS } from "../src/commands-table.ts";

// #331: `vmem graph snapshot` pages are the console provider's pages plus capabilities.actions.
const roots: string[] = [];
const saved = { VMEM_HOME: process.env.VMEM_HOME, AGENTHUB_HOME: process.env.AGENTHUB_HOME };
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
});
const content = (id: string, body = "") => `---\ntype: insight\ndescription: Synthetic ${id}.\ndomain: research\n---\n# ${id}\n${body}`;
function fixture(count: number, description = "") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vmem-graph-snapshot-"))), home = join(root, "home"), vault = join(root, "vault"), notes = join(vault, "notes");
  roots.push(root); mkdirSync(notes, { recursive: true });
  for (let i = 0; i < count; i++) writeFileSync(join(notes, `n${i}.md`), `---\ntype: insight\ndescription: ${JSON.stringify(`Synthetic ${i}. ${description}`)}\ndomain: research\n---\n# n${i}\n${i ? `[[n${i - 1}]]\n` : ""}`);
  addVault(home, { id: "mine", path: vault, kind: "personal", write: "mcp" });
  process.env.VMEM_HOME = home; process.env.AGENTHUB_HOME = join(root, "family");
  return { root, home, vault, notes, env: { VMEM_HOME: home, LANG: "C" } };
}
const bin = join(import.meta.dir, "..", "bin", "vmem.js");
const vmem = (env: Record<string, string>, ...args: string[]) => Bun.spawnSync([process.execPath, bin, ...args], { env: { ...env, PATH: process.env.PATH ?? "" }, stdout: "pipe", stderr: "pipe" });
const cli = (env: Record<string, string>, ...args: string[]) => run(["graph", "snapshot", ...args], env);
const json = (env: Record<string, string>, ...args: string[]) => { const r = cli(env, ...args, "--json"); expect(r.code).toBe(0); return JSON.parse(r.text); };
async function panel(args: Record<string, unknown>) {
  const provider = await plugin.open({ home: process.env.AGENTHUB_HOME!, log: () => {} });
  try { const { cursor: _cursor, ...page } = await provider.snapshot({ panel: "graph", vault: "mine", after: -1, ...args }) as Record<string, unknown>; return page; }
  finally { await provider.close?.(); }
}

test("single page: --json is the provider page plus capabilities.actions, and the vault defaults like the MCP server", async () => {
  const f = fixture(1);
  const page = json(f.env, "mine");
  expect(page.next).toBeNull();
  expect(page.capabilities).toEqual({ actions: plugin.manifest.capabilities!.actions });
  const { capabilities: _c, ...rest } = page;
  expect(rest).toEqual(await panel({}));
  expect(json(f.env)).toEqual(page);
  const human = cli(f.env, "mine");
  expect(human.code).toBe(0);
  expect(human.text).toContain("graph snapshot");
  expect(human.text).toContain("Nodes");
  expect(human.text).not.toContain("--page");
});

test("multi page: every --page token returns the provider's page byte-for-schema and the human view names the next command", async () => {
  const f = fixture(240, "x".repeat(3000));
  let page = json(f.env, "mine"), pages = 1;
  expect(page.next).toEqual(expect.any(String));
  expect(cli(f.env, "mine").text).toContain(`vmem graph snapshot mine --page ${page.next}`);
  while (page.next) {
    const token = page.next as string;
    page = json(f.env, "mine", "--page", token); pages++;
    const { capabilities: _c, ...rest } = page;
    expect(JSON.stringify(rest)).toBe(JSON.stringify(await panel({ page: token })));
  }
  expect(pages).toBeGreaterThan(1);
  const bad = vmem(f.env, "graph", "snapshot", "mine", "--page", "bogus");
  expect(bad.exitCode).not.toBe(0);
  expect(bad.stderr.toString()).toContain("graph page is invalid or expired; restart from the first page");
});

test("semantic: --semantic-k with --min-score returns the provider's SemanticGraphPage", async () => {
  const f = fixture(0);
  for (const id of ["a", "b", "c"]) writeFileSync(join(f.notes, `${id}.md`), content(id));
  const options = { vault: "mine", changes: { enrichmentEnabled: true } }, preview = changeSettings(f.home, options);
  changeSettings(f.home, { ...options, confirm: true, fingerprint: preview.fingerprint });
  const values: Record<string, number[]> = { a: [1, 0], b: [0.8, 0.6], c: [0, 1] };
  for (const [id, value] of Object.entries(values)) intakeEnrichment(f.home, { vault: "mine", path: `notes/${id}.md`, contentHash: createHash("sha256").update(content(id)).digest("hex"), kind: "embedding", producer: { skill: "fixture", version: "1", model: "synthetic" }, createdAt: "2026-11-21T00:00:00.000Z", value, channel: "mcp" });
  const page = json(f.env, "mine", "--semantic-k", "2", "--min-score", "0.5");
  expect(page.kind).toBe("semantic");
  const { capabilities: _c, ...rest } = page;
  expect(JSON.stringify(rest)).toBe(JSON.stringify(await panel({ semantic: { k: 2, minScore: 0.5 } })));
  expect(rest.semantic.source.length).toBeGreaterThan(0);
});

test("usage errors exit 2 and name the fix", () => {
  const f = fixture(1);
  for (const [args, message] of [
    [["--semantic-k", "3"], "--semantic-k and --min-score must be supplied together"],
    [["--min-score", "0.5"], "--semantic-k and --min-score must be supplied together"],
    [["--semantic-k", "0", "--min-score", "0.5"], "--semantic-k must be an integer 1..20"],
    [["--semantic-k", "21", "--min-score", "0.5"], "--semantic-k must be an integer 1..20"],
    [["--semantic-k", "3", "--min-score", "1.5"], "--min-score must be a number 0..1"],
    [["--semantic-k", "3", "--min-score", "-1"], "--min-score must be a number 0..1"],
    [["--bogus"], "unknown option --bogus"],
    [["a", "b"], "at most one vault id"],
  ] as [string[], string][]) {
    const r = vmem(f.env, "graph", "snapshot", ...args);
    expect(r.exitCode, args.join(" ")).toBe(2);
    expect(r.stderr.toString(), args.join(" ")).toContain(message);
  }
});

test("manifest lists graph snapshot", () => {
  const f = fixture(1);
  expect(COMMANDS.some(c => c.name === "graph snapshot")).toBe(true);
  const r = run(["manifest", "--json"], f.env);
  expect(r.code).toBe(0);
  expect(r.text).toContain("graph snapshot");
});

// OCR P2 on #336: the 1 MiB page budget reserves what `--json` appends, so a full page plus capabilities stays within 1 MiB.
test("the page budget reserves the CLI capabilities field", () => {
  const page = { kind: "nodes", next: null };
  const added = Buffer.byteLength(JSON.stringify({ ...page, capabilities: { actions: [...CONSOLE_ACTIONS] } })) - Buffer.byteLength(JSON.stringify(page));
  expect(PAGE_RESERVE).toBeGreaterThanOrEqual(added);
  expect(PAGE_RESERVE).toBeGreaterThanOrEqual(32);
});

// Review on #192: the semantic continuation repeats the validated --min-score token, so a tiny decimal stays parseable.
test("semantic continuation keeps the --min-score token as typed and parses again", () => {
  const f = fixture(1);
  const next = snapshotNextCommand("mine", "WzEs", ["--semantic-k", "3", "--min-score", "0.0000001"]);
  expect(next).toBe("vmem graph snapshot mine --page WzEs --semantic-k 3 --min-score 0.0000001");
  const args = next.split(" ").slice(3);
  // Parsing passes; the page is then refused for another reason (enrichment is off), never as a usage error.
  expect(() => cli(f.env, ...args)).toThrow("enrichment is disabled");
  expect(() => cli(f.env, "mine", "--semantic-k", "3", "--min-score", String(0.0000001))).toThrow("--min-score must be a number 0..1");
});
