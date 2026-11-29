import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addVault, loadRegistry } from "../src/registry.ts";
import { crossStoreEvidenceReport, evidenceReport, noteSnapshot, siblingNote } from "../src/evidence.ts";
import { run, runAsync } from "../src/cli.ts";
import { createVaultMcp } from "../src/mcp-vault.ts";

// #329 T2a: opt-in, read-only cross-store evidence for registered sibling vaults. amem: lookups wait for agent-mem#680.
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

test("without --cross-store output is unchanged; with it sibling entries verify and amem ids keep their plain status", async () => {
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

  const report = crossStoreEvidenceReport(f.spec("mine"), "c", loadRegistry(f.home));
  expect(report.evidence.map(e => [e.status, e.reason])).toEqual([
    ["unverified_external", "external_reference"], ["unverified_external", "external_reference"], ["verified_sibling_vault", undefined],
    ["unverified_external", "external_reference"], ["unverified_external", "external_reference"],
  ]);
  expect(report.evidence.slice(0, 2)).toEqual(plain.evidence.slice(0, 2));
  expect(JSON.stringify(report)).not.toContain("Lanterns guide");
  expect(JSON.parse((await runAsync(["evidence", "mine", "c", "--cross-store", "--json"], f.env)).text)).toEqual(report);
  expect(await mcp.handlers.vmem_evidence!({ vault: "mine", path: "c", crossStore: true })).toEqual(report);
  expect((await runAsync(["evidence", "mine", "c", "--cross-store"], f.env)).text).toContain("verified_sibling_vault");
});

test("org target: personal text is used only after the org PII screen", () => {
  const f = fixture();
  f.cite(f.team, "c", [
    { source: "vault:mine/contact", sha256: sha(PRIVATE), quote: "Reach the crew" },
    { source: "vault:mine/lantern", sha256: sha(SIBLING), quote: "Lanterns guide" },
  ]);
  const report = crossStoreEvidenceReport(f.spec("team"), "c", loadRegistry(f.home));
  expect(report.evidence.map(e => [e.status, e.reason])).toEqual([["unsupported", "pii_screen"], ["verified_sibling_vault", undefined]]);
  expect(report.evidence[0]!.observedSha256).toBeUndefined();
  expect(JSON.stringify(report)).not.toContain("crew@example.com");
});

test("sibling reads keep deny paths, flat stems and the no-symlink rule", () => {
  const f = fixture();
  symlinkSync(join(f.other, "lantern.md"), join(f.other, "linked.md"));
  f.cite(f.mine, "c", [
    { source: "vault:other/linked", sha256: sha(SIBLING), quote: "Lanterns guide" },
    { source: "vault:other/absent", sha256: sha(SIBLING), quote: "Lanterns guide" },
    { source: "vault:other/lantern", sha256: sha(SIBLING), quote: "not in the note" },
  ]);
  const report = crossStoreEvidenceReport(f.spec("mine"), "c", loadRegistry(f.home));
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
    expect(report.evidence.map((e: { status: string }) => e.status)).toEqual(["unverified_external", "unverified_external", "verified_sibling_vault"]);
  } finally { globalThis.fetch = original; }
  const { existsSync } = await import("node:fs");
  expect(existsSync(f.env.AMEM_HOME)).toBe(false);
});

test("an unenforceable PII policy on either side refuses cross-store text with pii_screen", () => {
  const f = fixture();
  const file = join(f.home, "vmem.config.json"), config = JSON.parse(readFileSync(file, "utf8"));
  config.version = 99; config.vaults.find((v: { id: string }) => v.id === "other").pii = { email: "deny", futureCell: "deny" };
  writeFileSync(file, JSON.stringify(config));
  f.cite(f.mine, "c", [{ source: "vault:other/lantern", sha256: sha(SIBLING), quote: "Lanterns guide" }]);
  const report = crossStoreEvidenceReport(f.spec("mine"), "c", loadRegistry(f.home));
  expect(report.evidence.map(e => [e.status, e.reason])).toEqual([["unsupported", "pii_screen"]]);
});

test("a sibling vault whose registered root was replaced by a symlink is refused, not followed", () => {
  const f = fixture();
  const otherRoot = join(f.root, "other"), moved = join(f.root, "elsewhere");
  renameSync(otherRoot, moved); symlinkSync(moved, otherRoot);
  f.cite(f.mine, "c", [{ source: "vault:other/lantern", sha256: sha(SIBLING), quote: "Lanterns guide" }]);
  const report = crossStoreEvidenceReport(f.spec("mine"), "c", loadRegistry(f.home));
  expect(report.evidence.map(e => [e.status, e.reason])).toEqual([["unsupported", "outside_vault"]]);
});

test("the report and its cross-store entries come from one note snapshot", () => {
  const f = fixture();
  const entries = [{ source: "https://example.invalid/a", sha256: "1".repeat(64), quote: "anything" }, { source: "vault:other/lantern", sha256: sha(SIBLING), quote: "Lanterns guide" }];
  f.cite(f.mine, "c", entries);
  const before = readFileSync(join(f.mine, "c.md"));
  // Rewriting the note (entries reordered) during the sibling read must not attach a result to the wrong entry.
  const config = loadRegistry(f.home);
  const vaults = config.vaults.map(v => v.id !== "other" ? v : new Proxy(v, { get(target, key) { if (key === "path") f.cite(f.mine, "c", [...entries].reverse()); return Reflect.get(target, key); } }));
  const report = crossStoreEvidenceReport(f.spec("mine"), "c", { ...config, vaults });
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
