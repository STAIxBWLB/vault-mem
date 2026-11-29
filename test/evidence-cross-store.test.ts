import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// Test-only: the fixture authors entries through agent-mem's own store; src/ reaches the root only via the seam.
import { MemoryStore, migrate } from "@staix/agent-mem";
import { addVault, loadRegistry } from "../src/registry.ts";
import { crossStoreEvidenceReport, evidenceReport } from "../src/evidence.ts";
import { readAmemEntryTexts } from "../src/amem/seam.ts";
import { run, runAsync } from "../src/cli.ts";
import { createVaultMcp } from "../src/mcp-vault.ts";

// #329 T2a: opt-in cross-store evidence for local amem entries and registered sibling vaults, offline and PII-screened.
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const project = "github.com/synthetic/evidence-lab";
const SIBLING = "---\ndescription: Synthetic sibling.\ntype: reference\n---\n# Sibling\n\nLanterns guide the night crew.\n";
const PRIVATE = "---\ndescription: Synthetic private.\ntype: reference\n---\n# Private\n\nReach the crew at crew@example.com today.\n";
const MOC = "---\ntype: moc\ndescription: Synthetic research directory.\n---\n# Research\n";
const LESSON = "Explicit generation witnesses keep immutable identity stable across rebuilds.";

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vmem-xstore-"))); roots.push(root);
  const home = join(root, "state"), memoryDir = join(root, "memory");
  const make = (name: string) => { const notes = join(root, name, "notes"); mkdirSync(notes, { recursive: true }); writeFileSync(join(notes, "research.md"), MOC); return notes; };
  const mine = make("mine"), team = make("team"), other = make("other");
  writeFileSync(join(other, "lantern.md"), SIBLING);
  writeFileSync(join(mine, "lantern.md"), SIBLING);
  writeFileSync(join(mine, "contact.md"), PRIVATE);
  addVault(home, { id: "mine", path: join(root, "mine"), kind: "personal", write: "mcp" });
  addVault(home, { id: "other", path: join(root, "other"), kind: "personal", write: "mcp" });
  addVault(home, { id: "team", path: join(root, "team"), kind: "org", write: "cli" });
  const store = new MemoryStore({ memoryDir, deferPromotions: true });
  const id = store.note({ op: "note", project, scope: "project", tier: "long", kind: "decision", peer: "person", title: "Witnesses", text: LESSON, about: ["path:src/storage.ts"], source: "person" });
  store.close();
  await migrate({ memoryDir, mode: "apply", generation: "b".repeat(32), authorizedPerson: true, tty: true });
  const env = { AMEM_HOME: memoryDir, VMEM_HOME: home, HOME: root, AGENTHUB_HOME: join(root, "family"), PATH: process.env.PATH ?? "" };
  const cite = (notes: string, stem: string, entries: { source: string; sha256: string; quote: string }[]) => writeFileSync(join(notes, `${stem}.md`),
    `---\ndescription: Citing note.\ntype: insight\ndomain: research\ntopics: ["[[research]]"]\nsource: ${JSON.stringify(entries.map(e => e.source))}\nevidence: ${JSON.stringify(entries)}\n---\n# ${stem}\n\nBody.\n\n## Topics\n\n- [[research]]\n`);
  const spec = (vault: string) => loadRegistry(home).vaults.find(v => v.id === vault)!;
  return { root, home, env, id, mine, team, other, cite, spec, reader: (ids: string[]) => readAmemEntryTexts(ids, { env }) };
}

test("without --cross-store the report and CLI output are unchanged; with it amem and sibling entries verify", async () => {
  const f = await fixture();
  const entries = [
    { source: `amem:${f.id}`, sha256: sha(LESSON), quote: "immutable identity" },
    { source: `mem:${f.id}`, sha256: "0".repeat(64), quote: "immutable identity" },
    { source: "vault:other/lantern", sha256: sha(SIBLING), quote: "Lanterns guide" },
    { source: "https://example.invalid/a", sha256: "1".repeat(64), quote: "anything" },
    { source: "vault:nowhere/lantern", sha256: sha(SIBLING), quote: "Lanterns guide" },
    { source: `amem:${"c".repeat(32)}`, sha256: sha(LESSON), quote: "immutable identity" },
  ];
  f.cite(f.mine, "c", entries);
  const plain = evidenceReport(f.spec("mine"), "c");
  expect(plain.evidence.map(e => e.status)).toEqual(Array(6).fill("unverified_external"));
  // Byte-identical without the flag, through CLI and MCP.
  const before = run(["evidence", "mine", "c", "--json"], f.env).text;
  expect(before).toBe(JSON.stringify(plain));
  const mcp = createVaultMcp(f.home, f.env);
  expect(await mcp.handlers.vmem_evidence!({ vault: "mine", path: "c" })).toEqual(plain);

  const report = await crossStoreEvidenceReport(f.spec("mine"), "c", loadRegistry(f.home), f.reader);
  expect(report.evidence.map(e => [e.status, e.reason])).toEqual([
    ["verified_amem", undefined], ["mismatch_amem", "sha_mismatch"], ["verified_sibling_vault", undefined],
    ["unverified_external", "external_reference"], ["unverified_external", "external_reference"], ["missing", "source_not_found"],
  ]);
  expect(report.evidence[0]!.match).toEqual({ start: LESSON.indexOf("immutable identity"), end: LESSON.indexOf("immutable identity") + "immutable identity".length });
  expect(JSON.stringify(report)).not.toContain("Lanterns guide");
  const cli = await runAsync(["evidence", "mine", "c", "--cross-store", "--json"], f.env);
  expect(JSON.parse(cli.text)).toEqual(report);
  expect(await mcp.handlers.vmem_evidence!({ vault: "mine", path: "c", crossStore: true })).toEqual(report);
  expect((await runAsync(["evidence", "mine", "c", "--cross-store"], f.env)).text).toContain("verified_amem");
});

test("org target: personal text is used only after the org PII screen; clean personal text and amem text pass", async () => {
  const f = await fixture();
  f.cite(f.team, "c", [
    { source: "vault:mine/contact", sha256: sha(PRIVATE), quote: "Reach the crew" },
    { source: "vault:mine/lantern", sha256: sha(SIBLING), quote: "Lanterns guide" },
    { source: `amem:${f.id}`, sha256: sha(LESSON), quote: "immutable identity" },
  ]);
  const report = await crossStoreEvidenceReport(f.spec("team"), "c", loadRegistry(f.home), f.reader);
  expect(report.evidence.map(e => [e.status, e.reason])).toEqual([["unsupported", "pii_screen"], ["verified_sibling_vault", undefined], ["verified_amem", undefined]]);
  expect(report.evidence[0]!.observedSha256).toBeUndefined();
  expect(JSON.stringify(report)).not.toContain("crew@example.com");
});

test("sibling reads keep deny paths, flat stems and the no-symlink rule", async () => {
  const f = await fixture();
  const { symlinkSync } = await import("node:fs");
  symlinkSync(join(f.other, "lantern.md"), join(f.other, "linked.md"));
  f.cite(f.mine, "c", [
    { source: "vault:other/linked", sha256: sha(SIBLING), quote: "Lanterns guide" },
    { source: "vault:other/absent", sha256: sha(SIBLING), quote: "Lanterns guide" },
    { source: "vault:other/lantern", sha256: sha(SIBLING), quote: "not in the note" },
  ]);
  const report = await crossStoreEvidenceReport(f.spec("mine"), "c", loadRegistry(f.home), f.reader);
  expect(report.evidence.map(e => [e.status, e.reason])).toEqual([["unsupported", "outside_vault"], ["missing", "source_not_found"], ["missing", "quote_not_found"]]);
});

test("cross-store evidence never reaches the network", async () => {
  const f = await fixture();
  f.cite(f.mine, "c", [
    { source: "https://example.invalid/a", sha256: "1".repeat(64), quote: "anything" },
    { source: `amem:${f.id}`, sha256: sha(LESSON), quote: "immutable identity" },
    { source: "vault:other/lantern", sha256: sha(SIBLING), quote: "Lanterns guide" },
  ]);
  const original = globalThis.fetch;
  globalThis.fetch = (() => { throw new Error("network I/O reached"); }) as unknown as typeof fetch;
  try {
    const report = await crossStoreEvidenceReport(f.spec("mine"), "c", loadRegistry(f.home), f.reader);
    expect(report.evidence.map(e => e.status)).toEqual(["unverified_external", "verified_amem", "verified_sibling_vault"]);
  } finally { globalThis.fetch = original; }
});

test("a note without cross-store entries does not load agent-mem", async () => {
  const f = await fixture();
  f.cite(f.mine, "c", [{ source: "vault:other/lantern", sha256: sha(SIBLING), quote: "Lanterns guide" }]);
  let called = 0;
  const report = await crossStoreEvidenceReport(f.spec("mine"), "c", loadRegistry(f.home), async ids => { called++; return f.reader(ids); });
  expect(called).toBe(0);
  expect(report.evidence[0]!.status).toBe("verified_sibling_vault");
});

test("an unenforceable PII policy on either side refuses cross-store text with pii_screen", async () => {
  const f = await fixture();
  const { readFileSync } = await import("node:fs");
  const file = join(f.home, "vmem.config.json"), config = JSON.parse(readFileSync(file, "utf8"));
  config.version = 99; config.vaults.find((v: { id: string }) => v.id === "other").pii = { email: "deny", futureCell: "deny" };
  writeFileSync(file, JSON.stringify(config));
  f.cite(f.mine, "c", [{ source: "vault:other/lantern", sha256: sha(SIBLING), quote: "Lanterns guide" }]);
  const report = await crossStoreEvidenceReport(f.spec("mine"), "c", loadRegistry(f.home), f.reader);
  expect(report.evidence.map(e => [e.status, e.reason])).toEqual([["unsupported", "pii_screen"]]);
});

test("a sibling vault whose registered root was replaced by a symlink is refused, not followed", async () => {
  const f = await fixture();
  const { renameSync, symlinkSync } = await import("node:fs");
  const otherRoot = join(f.root, "other"), moved = join(f.root, "elsewhere");
  renameSync(otherRoot, moved); symlinkSync(moved, otherRoot);
  f.cite(f.mine, "c", [{ source: "vault:other/lantern", sha256: sha(SIBLING), quote: "Lanterns guide" }]);
  const report = await crossStoreEvidenceReport(f.spec("mine"), "c", loadRegistry(f.home), f.reader);
  expect(report.evidence.map(e => [e.status, e.reason])).toEqual([["unsupported", "outside_vault"]]);
});

test("the report and its cross-store entries come from one note snapshot", async () => {
  const f = await fixture();
  const first = [{ source: `amem:${f.id}`, sha256: sha(LESSON), quote: "immutable identity" }, { source: "vault:other/lantern", sha256: sha(SIBLING), quote: "Lanterns guide" }];
  f.cite(f.mine, "c", first);
  const { readFileSync } = await import("node:fs");
  const before = readFileSync(join(f.mine, "c.md"));
  // The note is rewritten (entries reordered) while the amem lookup runs; the result must still match the first snapshot.
  const report = await crossStoreEvidenceReport(f.spec("mine"), "c", loadRegistry(f.home), async ids => { f.cite(f.mine, "c", [...first].reverse()); return f.reader(ids); });
  expect(report.note.sha256).toBe(sha(before.toString()));
  expect(report.evidence.map(e => [e.source, e.status])).toEqual([[`amem:${f.id}`, "verified_amem"], ["vault:other/lantern", "verified_sibling_vault"]]);
});
