import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addVault, loadRegistry } from "../src/registry.ts";
import { appendAlias, MemoryStore } from "@staix/agent-mem";
import { readAmemCuratedTexts } from "../src/amem/seam.ts";
import { crossStoreEvidenceReport, evidenceReport, noteSnapshot, siblingNote } from "../src/evidence.ts";
import { run, runAsync } from "../src/cli.ts";
import { createVaultMcp } from "../src/mcp-vault.ts";
import { evidenceText } from "../src/read-output.ts";
import type { TextOptions } from "../src/text-output.ts";

// #329 T2a: opt-in, read-only cross-store evidence for registered sibling vaults and agent-mem entries.
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const SIBLING = "---\ndescription: Synthetic sibling.\ntype: reference\n---\n# Sibling\n\nLanterns guide the night crew.\n";
const PRIVATE = "---\ndescription: Synthetic private.\ntype: reference\n---\n# Private\n\nReach the crew at crew@example.com today.\n";
const MOC = "---\ntype: moc\ndescription: Synthetic research directory.\n---\n# Research\n";
const AMEM_ID = "a".repeat(32);

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vmem-xstore-"))); roots.push(root);
  const home = join(root, "state");
  const make = (name: string) => { const notes = join(root, name, "notes"); mkdirSync(notes, { recursive: true }); writeFileSync(join(notes, "research.md"), MOC); return notes; };
  const mine = make("mine"), team = make("team"), other = make("other");
  writeFileSync(join(other, "lantern.md"), SIBLING);
  writeFileSync(join(mine, "lantern.md"), SIBLING);
  writeFileSync(join(mine, "contact.md"), PRIVATE);
  addVault(home, { id: "mine", path: join(root, "mine"), kind: "personal", write: "mcp" });
  addVault(home, { id: "other", path: join(root, "other"), kind: "personal", write: "mcp" });
  addVault(home, { id: "team", path: join(root, "team"), kind: "org", write: "cli" });
  // No agent-mem home exists: a cross-store read must not create one.
  const env = { AMEM_HOME: join(root, "memory"), VMEM_HOME: home, HOME: root, AGENTHUB_HOME: join(root, "family"), PATH: process.env.PATH ?? "" };
  const cite = (notes: string, stem: string, entries: { source: string; sha256: string; quote: string }[]) => writeFileSync(join(notes, `${stem}.md`),
    `---\ndescription: Citing note.\ntype: insight\ndomain: research\ntopics: ["[[research]]"]\nsource: ${JSON.stringify(entries.map(e => e.source))}\nevidence: ${JSON.stringify(entries)}\n---\n# ${stem}\n\nBody.\n\n## Topics\n\n- [[research]]\n`);
  const spec = (vault: string) => loadRegistry(home).vaults.find(v => v.id === vault)!;
  return { root, home, env, mine, team, other, cite, spec };
}

test("without --cross-store output is unchanged; with it sibling entries verify and amem ids are looked up", async () => {
  const f = fixture();
  f.cite(f.mine, "c", [
    { source: `amem:${AMEM_ID}`, sha256: sha("x"), quote: "immutable identity" },
    { source: `mem:${AMEM_ID}`, sha256: "0".repeat(64), quote: "immutable identity" },
    { source: "vault:other/lantern", sha256: sha(SIBLING), quote: "Lanterns guide" },
    { source: "https://example.invalid/a", sha256: "1".repeat(64), quote: "anything" },
    { source: "vault:nowhere/lantern", sha256: sha(SIBLING), quote: "Lanterns guide" },
  ]);
  const plain = evidenceReport(f.spec("mine"), "c");
  expect(plain.evidence.map(e => e.status)).toEqual(Array(5).fill("unverified_external"));
  expect(run(["evidence", "mine", "c", "--json"], f.env).text).toBe(JSON.stringify(plain));
  const mcp = createVaultMcp(f.home, f.env);
  expect(await mcp.handlers.vmem_evidence!({ vault: "mine", path: "c" })).toEqual(plain);

  const report = await crossStoreEvidenceReport(f.spec("mine"), "c", loadRegistry(f.home));
  expect(report.evidence.map(e => [e.status, e.reason])).toEqual([
    ["unverified_external", "amem_lookup_unsupported"], ["unverified_external", "amem_lookup_unsupported"], ["verified_sibling_vault", undefined],
    ["unverified_external", "external_reference"], ["unverified_external", "external_reference"],
  ]);
  // The CLI and MCP pass the seam's lookup; with no agent-mem home that answer is complete, so the ids are missing.
  const looked = await crossStoreEvidenceReport(f.spec("mine"), "c", loadRegistry(f.home), ids => readAmemCuratedTexts(ids, { env: f.env }));
  expect(looked.evidence.slice(0, 2).map(e => [e.status, e.reason])).toEqual([["missing", "amem_entry_absent"], ["missing", "amem_entry_absent"]]);
  expect(JSON.stringify(report)).not.toContain("Lanterns guide");
  expect(JSON.parse((await runAsync(["evidence", "mine", "c", "--cross-store", "--json"], f.env)).text)).toEqual(looked);
  expect(await mcp.handlers.vmem_evidence!({ vault: "mine", path: "c", crossStore: true })).toEqual(looked);
  expect((await runAsync(["evidence", "mine", "c", "--cross-store"], f.env)).text).toContain("verified_sibling_vault");
});

test("org target: personal text is used only after the org PII screen", async () => {
  const f = fixture();
  f.cite(f.team, "c", [
    { source: "vault:mine/contact", sha256: sha(PRIVATE), quote: "Reach the crew" },
    { source: "vault:mine/lantern", sha256: sha(SIBLING), quote: "Lanterns guide" },
  ]);
  const report = await crossStoreEvidenceReport(f.spec("team"), "c", loadRegistry(f.home));
  expect(report.evidence.map(e => [e.status, e.reason])).toEqual([["unsupported", "pii_screen"], ["verified_sibling_vault", undefined]]);
  expect(report.evidence[0]!.observedSha256).toBeUndefined();
  expect(JSON.stringify(report)).not.toContain("crew@example.com");
});

test("sibling reads keep deny paths, flat stems and the no-symlink rule", async () => {
  const f = fixture();
  symlinkSync(join(f.other, "lantern.md"), join(f.other, "linked.md"));
  f.cite(f.mine, "c", [
    { source: "vault:other/linked", sha256: sha(SIBLING), quote: "Lanterns guide" },
    { source: "vault:other/absent", sha256: sha(SIBLING), quote: "Lanterns guide" },
    { source: "vault:other/lantern", sha256: sha(SIBLING), quote: "not in the note" },
  ]);
  const report = await crossStoreEvidenceReport(f.spec("mine"), "c", loadRegistry(f.home));
  expect(report.evidence.map(e => [e.status, e.reason])).toEqual([["unsupported", "outside_vault"], ["missing", "source_not_found"], ["missing", "quote_not_found"]]);
});

test("cross-store evidence never reaches the network and creates no agent-mem home", async () => {
  const f = fixture();
  f.cite(f.mine, "c", [
    { source: "https://example.invalid/a", sha256: "1".repeat(64), quote: "anything" },
    { source: `amem:${AMEM_ID}`, sha256: sha("x"), quote: "immutable identity" },
    { source: "vault:other/lantern", sha256: sha(SIBLING), quote: "Lanterns guide" },
  ]);
  const original = globalThis.fetch;
  globalThis.fetch = (() => { throw new Error("network I/O reached"); }) as unknown as typeof fetch;
  try {
    const report = JSON.parse((await runAsync(["evidence", "mine", "c", "--cross-store", "--json"], f.env)).text);
    expect(report.evidence.map((e: { status: string }) => e.status)).toEqual(["unverified_external", "missing", "verified_sibling_vault"]);
  } finally { globalThis.fetch = original; }
  const { existsSync } = await import("node:fs");
  expect(existsSync(f.env.AMEM_HOME)).toBe(false);
});

test("an unenforceable PII policy on either side refuses cross-store text with pii_screen", async () => {
  const f = fixture();
  const file = join(f.home, "vmem.config.json"), config = JSON.parse(readFileSync(file, "utf8"));
  config.version = 99; config.vaults.find((v: { id: string }) => v.id === "other").pii = { email: "deny", futureCell: "deny" };
  writeFileSync(file, JSON.stringify(config));
  f.cite(f.mine, "c", [{ source: "vault:other/lantern", sha256: sha(SIBLING), quote: "Lanterns guide" }]);
  const report = await crossStoreEvidenceReport(f.spec("mine"), "c", loadRegistry(f.home));
  expect(report.evidence.map(e => [e.status, e.reason])).toEqual([["unsupported", "pii_screen"]]);
});

test("a sibling vault whose registered root was replaced by a symlink is refused, not followed", async () => {
  const f = fixture();
  const otherRoot = join(f.root, "other"), moved = join(f.root, "elsewhere");
  renameSync(otherRoot, moved); symlinkSync(moved, otherRoot);
  f.cite(f.mine, "c", [{ source: "vault:other/lantern", sha256: sha(SIBLING), quote: "Lanterns guide" }]);
  const report = await crossStoreEvidenceReport(f.spec("mine"), "c", loadRegistry(f.home));
  expect(report.evidence.map(e => [e.status, e.reason])).toEqual([["unsupported", "outside_vault"]]);
});

test("the report and its cross-store entries come from one note snapshot", async () => {
  const f = fixture();
  const entries = [{ source: "https://example.invalid/a", sha256: "1".repeat(64), quote: "anything" }, { source: "vault:other/lantern", sha256: sha(SIBLING), quote: "Lanterns guide" }];
  f.cite(f.mine, "c", entries);
  const before = readFileSync(join(f.mine, "c.md"));
  // Rewriting the note (entries reordered) during the sibling read must not attach a result to the wrong entry.
  const config = loadRegistry(f.home);
  const vaults = config.vaults.map(v => v.id !== "other" ? v : new Proxy(v, { get(target, key) { if (key === "path") f.cite(f.mine, "c", [...entries].reverse()); return Reflect.get(target, key); } }));
  const report = await crossStoreEvidenceReport(f.spec("mine"), "c", { ...config, vaults });
  expect(report.note.sha256).toBe(sha(before.toString()));
  expect(report.evidence.map(e => [e.source, e.status])).toEqual([["https://example.invalid/a", "unverified_external"], ["vault:other/lantern", "verified_sibling_vault"]]);
});

test("a sibling ancestor replaced during the read is refused: the bytes are bound to the checked root and notes identities", () => {
  for (const ancestor of ["", "notes"]) {
    const f = fixture();
    const target = join(f.root, "other", ancestor), outside = join(f.root, `outside-${ancestor || "root"}`);
    const budget = () => ({ remainingBytes: 1 << 20, remainingFiles: 8 });
    expect(Buffer.isBuffer(siblingNote(f.spec("other"), "lantern", [], budget()))).toBe(true);
    // Swap the ancestor for a same-named copy with the same note: equal pathnames, different directory identity.
    const swap = () => { const copy = `${target}.copy`; mkdirSync(join(copy, ancestor ? "" : "notes"), { recursive: true }); writeFileSync(join(copy, ancestor ? "" : "notes", "lantern.md"), SIBLING); renameSync(target, outside); renameSync(copy, target); };
    expect(siblingNote(f.spec("other"), "lantern", [], budget(), swap)).toBe("outside_vault");
  }
});

test("the report's own note read is bound to the checked root and notes identities too", () => {
  for (const ancestor of ["", "notes"]) {
    const f = fixture();
    f.cite(f.mine, "c", []);
    const notes = f.mine, vaultRoot = join(notes, ".."), target = ancestor ? notes : vaultRoot, outside = join(f.root, `outside-own-${ancestor || "root"}`);
    const body = readFileSync(join(notes, "c.md"));
    expect(noteSnapshot(f.spec("mine"), "c", []).data.equals(body)).toBe(true);
    const swap = () => { const copy = `${target}.copy`; mkdirSync(ancestor ? copy : join(copy, "notes"), { recursive: true }); writeFileSync(join(ancestor ? copy : join(copy, "notes"), "c.md"), body); renameSync(target, outside); renameSync(copy, target); };
    expect(() => noteSnapshot(f.spec("mine"), "c", [], swap)).toThrow("the note path changed during the read");
  }
});

// agent-mem entries through the installed package's read-only readCuratedEntries (agent-mem 0.44.0 or later).
const LESSON = "Explicit generation witnesses keep immutable identity stable across rebuilds.";
function withAmem() {
  const f = fixture(), memoryDir = f.env.AMEM_HOME;
  const store = new MemoryStore({ memoryDir, deferPromotions: true });
  const id = store.note({ op: "note", project: "github.com/synthetic/evidence-lab", scope: "project", tier: "long", kind: "decision", peer: "person", title: "Witnesses", text: LESSON, about: ["path:src/storage.ts"], source: "person" });
  store.close();
  const reader = (ids: string[]) => readAmemCuratedTexts(ids, { env: f.env });
  return { ...f, id, memoryDir, reader };
}
/** Names, sizes and mtimes of every file under the agent-mem home, -wal and -shm included. */
function tree(dir: string, prefix = ""): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const path = join(dir, e.name), stat = lstatSync(path);
    return e.isDirectory() ? [`${prefix}${e.name}/ ${stat.mtimeMs}`, ...tree(path, `${prefix}${e.name}/`)] : [`${prefix}${e.name} ${stat.size} ${stat.mtimeMs}`];
  }).sort();
}

test("amem entries verify, mismatch or are missing, and the agent-mem home is not written", async () => {
  const f = withAmem();
  f.cite(f.mine, "c", [
    { source: `amem:${f.id}`, sha256: sha(LESSON), quote: "immutable identity" },
    { source: `mem:${f.id}`, sha256: "0".repeat(64), quote: "immutable identity" },
    { source: `amem:${"c".repeat(32)}`, sha256: sha(LESSON), quote: "immutable identity" },
  ]);
  // Whether -wal/-shm survive the writer's close varies by platform, so the proof is the unchanged tree, not their presence.
  const before = tree(f.memoryDir);
  expect(before.length).toBeGreaterThan(0);
  const report = await crossStoreEvidenceReport(f.spec("mine"), "c", loadRegistry(f.home), f.reader);
  expect(report.evidence.map(e => [e.status, e.reason])).toEqual([["verified_amem", undefined], ["mismatch_amem", "sha_mismatch"], ["missing", "amem_entry_absent"]]);
  expect(JSON.stringify(report)).not.toContain("immutable identity stable");
  const cli = JSON.parse((await runAsync(["evidence", "mine", "c", "--cross-store", "--json"], f.env)).text);
  expect(cli).toEqual(report);
  expect(await createVaultMcp(f.home, f.env).handlers.vmem_evidence!({ vault: "mine", path: "c", crossStore: true })).toEqual(cli);
  expect(tree(f.memoryDir)).toEqual(before);
});

test("org target refuses personal agent-mem text that fails the org PII screen", async () => {
  const f = fixture(), memoryDir = f.env.AMEM_HOME;
  const text = "Reach the crew at crew@example.com about the witnesses.";
  const store = new MemoryStore({ memoryDir, deferPromotions: true });
  const id = store.note({ op: "note", project: "github.com/synthetic/evidence-lab", scope: "project", tier: "long", kind: "decision", peer: "person", title: "Contact", text, about: ["path:src/storage.ts"], source: "person" });
  store.close();
  // A stub stands in for the lookup so the org vault's screen, not agent-mem's own policy, is what refuses.
  f.cite(f.team, "c", [{ source: `amem:${id}`, sha256: sha(text), quote: "Reach the crew" }]);
  const report = await crossStoreEvidenceReport(f.spec("team"), "c", loadRegistry(f.home), async () => ({ texts: new Map([[id, text]]), incomplete: false, supported: true }));
  expect(report.evidence.map(e => [e.status, e.reason])).toEqual([["unsupported", "pii_screen"]]);
  expect(report.evidence[0]!.observedSha256).toBeUndefined();
  expect(JSON.stringify(report)).not.toContain("crew@example.com");
});

test("an incomplete index or an agent-mem without the lookup keeps unverified_external, never missing", async () => {
  const f = withAmem();
  f.cite(f.mine, "c", [{ source: `amem:${f.id}`, sha256: sha(LESSON), quote: "immutable identity" }, { source: `amem:${"c".repeat(32)}`, sha256: sha(LESSON), quote: "x" }]);
  for (const name of readdirSync(f.memoryDir)) if (name.startsWith("index-")) rmSync(join(f.memoryDir, name));
  const before = tree(f.memoryDir);
  const incomplete = await crossStoreEvidenceReport(f.spec("mine"), "c", loadRegistry(f.home), f.reader);
  expect(incomplete.evidence.map(e => [e.status, e.reason])).toEqual([["unverified_external", "amem_index_incomplete"], ["unverified_external", "amem_index_incomplete"]]);
  expect(tree(f.memoryDir)).toEqual(before);
  const unsupported = await crossStoreEvidenceReport(f.spec("mine"), "c", loadRegistry(f.home), async () => ({ texts: new Map(), incomplete: true, supported: false }));
  expect(unsupported.evidence.map(e => [e.status, e.reason])).toEqual([["unverified_external", "amem_lookup_unsupported"], ["unverified_external", "amem_lookup_unsupported"]]);
  expect(existsSync(join(f.memoryDir, "index-v6.db"))).toBe(false);
});

test("a freshness scan over agent-mem's read budget is incomplete through the CLI and MCP, never missing", async () => {
  const f = withAmem();
  f.cite(f.mine, "c", [{ source: `amem:${f.id}`, sha256: sha(LESSON), quote: "immutable identity" }, { source: `amem:${"c".repeat(32)}`, sha256: sha(LESSON), quote: "x" }]);
  const segments = ["log", "local"].flatMap(dir => { const path = join(f.memoryDir, dir); return existsSync(path) ? readdirSync(path).filter(name => name.endsWith(".jsonl")).map(name => join(path, name)) : []; });
  const segment = segments.find(file => readFileSync(file, "utf8").includes(LESSON))!;
  const statuses = async () => {
    const before = tree(f.memoryDir);
    const cli = JSON.parse((await runAsync(["evidence", "mine", "c", "--cross-store", "--json"], f.env)).text);
    expect(await createVaultMcp(f.home, f.env).handlers.vmem_evidence!({ vault: "mine", path: "c", crossStore: true })).toEqual(cli);
    expect(tree(f.memoryDir)).toEqual(before);
    return cli.evidence.map((e: { status: string; reason?: string }) => [e.status, e.reason]);
  };
  // Control: a short partial line is not indexable, so the index stays fresh. Without a budget the long one would give the same answer.
  appendFileSync(segment, "x");
  expect(await statuses()).toEqual([["verified_amem", undefined], ["missing", "amem_entry_absent"]]);
  // One source: the byte above plus 32 MiB exceeds agent-mem's lookup limit in both tested releases (16 MiB in 0.44.0, 32 MiB from 0.62.2).
  appendFileSync(segment, Buffer.alloc(32 * 1024 * 1024, "x"));
  expect(await statuses()).toEqual(Array(2).fill(["unverified_external", "amem_index_incomplete"]));
});

test("an agent-mem below the minimum version or a prerelease is not looked up even with the export: unverified_external/amem_lookup_unsupported", async () => {
  const f = withAmem();
  f.cite(f.mine, "c", [{ source: `amem:${f.id}`, sha256: sha(LESSON), quote: "immutable identity" }]);
  const before = tree(f.memoryDir);
  for (const version of ["0.43.9", "0.44.0-rc.1", "0.45.0-rc.1"]) {
    const report = await crossStoreEvidenceReport(f.spec("mine"), "c", loadRegistry(f.home), ids => readAmemCuratedTexts(ids, { env: f.env, version }));
    expect(report.evidence.map(e => [e.status, e.reason])).toEqual([["unverified_external", "amem_lookup_unsupported"]]);
  }
  expect(tree(f.memoryDir)).toEqual(before);
});

test("an entry that matches the home's policy or a configured regular expression is withheld from the lookup (#498, #499)", async () => {
  const f = withAmem(), config = join(f.env.AMEM_HOME, "amem.config.json"), word = LESSON.match(/[A-Za-z]{6,}/)![0];
  const found = async (piiPatterns: string[]) => (await readAmemCuratedTexts([f.id], { env: f.env, piiPatterns })).texts.size;
  expect(await found(["no such [0-9]+ text"])).toBe(1);
  expect(await found([`${word.slice(0, 4)}[a-z]+`])).toBe(0);
  appendAlias(f.env.AMEM_HOME, { alias: "github.com/synthetic/evidence-lab", key: "github.com/synthetic/renamed-evidence", actor: "person", machine: "synthetic" });
  expect(await found(["renamed-evid[a-z]+"])).toBe(0);
  expect(await found([])).toBe(1);
  writeFileSync(config, JSON.stringify({ piiPatterns: [word.toUpperCase()] }));
  expect(await found([])).toBe(0);
  // agent-mem asks its own check about the stored key only, so this answer comes from the policy that vmem passes on.
  writeFileSync(config, JSON.stringify({ piiPatterns: ["renamed-evidence"] }));
  expect(await found([])).toBe(0);
  writeFileSync(config, "{");
  await expect(found([])).rejects.toThrow();
});

test("a log of renamed projects that cannot be read verifies nothing (#504 AC4)", async () => {
  const f = withAmem();
  f.cite(f.mine, "c", [{ source: `amem:${f.id}`, sha256: sha(LESSON), quote: "immutable identity" }]);
  const status = async () => (await crossStoreEvidenceReport(f.spec("mine"), "c", loadRegistry(f.home), f.reader)).evidence.map(e => [e.status, e.reason]);
  expect((await status())[0]![0]).toBe("verified_amem");
  const log = join(f.env.AMEM_HOME, "aliases.jsonl");
  for (const broken of [() => mkdirSync(log), () => symlinkSync(join(f.env.AMEM_HOME, "gone.jsonl"), log)]) {
    broken();
    expect(await status()).toEqual([["unverified_external", "amem_index_incomplete"]]);
    rmSync(log, { recursive: true });
  }
  writeFileSync(log, "");
  expect((await status())[0]![0]).toBe("verified_amem");
});

test("the CLI marks verified_amem as ok, like the other verified statuses", async () => {
  const f = withAmem();
  f.cite(f.mine, "c", [{ source: `amem:${f.id}`, sha256: sha(LESSON), quote: "immutable identity" }]);
  const text = evidenceText(await crossStoreEvidenceReport(f.spec("mine"), "c", loadRegistry(f.home), f.reader), { color: false, ascii: true, columns: 80 } as TextOptions);
  expect(text).toMatch(/\n  ok 0: verified_amem; /);
});

test("same-vault evidence is verified without cross-store and keeps the same status with it", async () => {
  const f = fixture(), mine = f.spec("mine");
  f.cite(f.mine, "local", [{ source: "vault:mine/lantern", sha256: sha(SIBLING), quote: "Lanterns guide" }]);
  const plain = evidenceReport(mine, "local");
  expect(plain.evidence[0]).toMatchObject({ source: "vault:mine/lantern", status: "verified", kind: "path" });
  expect(await crossStoreEvidenceReport(mine, "local", loadRegistry(f.home))).toEqual(plain);
  symlinkSync(join(f.mine, "lantern.md"), join(f.mine, "linked.md"));
  f.cite(f.mine, "local", [{ source: "vault:mine/linked", sha256: sha(SIBLING), quote: "Lanterns guide" }]);
  expect(evidenceReport(mine, "local").evidence[0]).toMatchObject({ status: "unsupported", reason: "outside_vault" });
});
