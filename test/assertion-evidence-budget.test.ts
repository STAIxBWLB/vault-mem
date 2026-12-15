import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import fs, { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { siblingNote, verifyEvidenceEntry, type EvidenceReads } from "../src/evidence.ts";
import { screenAssertion } from "../src/assertion-policy.ts";
import type { AssertionItem } from "../src/assertions.ts";
import type { VaultSpec } from "../src/config.ts";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

test("evidence verification checks the aggregate budget before reading and counts attempts", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vmem-evidence-budget-"))); roots.push(root);
  const vaultRoot = join(root, "vault"), notes = join(vaultRoot, "notes"); mkdirSync(notes, { recursive: true });
  writeFileSync(join(root, "workspace.config.yaml"), "name: fixture\n");
  const content = "a quote in a source\n"; writeFileSync(join(notes, "source.md"), content);
  const vault: VaultSpec = { id: "test", path: vaultRoot, kind: "personal", write: "none", registry: join(root, "projects.yaml") };
  const entry = { source: "vault/notes/source.md", sha256: createHash("sha256").update(content).digest("hex"), quote: "a quote" };
  const budget = { remainingFiles: 2, remainingBytes: 3 }, reads: EvidenceReads = new Map();
  expect(verifyEvidenceEntry(vault, entry, 0, [], reads, budget)).toMatchObject({ status: "unsupported", reason: "read_budget" });
  expect(budget).toEqual({ remainingFiles: 1, remainingBytes: 3 });
  // A second distinct attempt still counts even though its size is refused before reading.
  const otherReads: EvidenceReads = new Map();
  expect(verifyEvidenceEntry(vault, entry, 0, [], otherReads, budget)).toMatchObject({ reason: "read_budget" });
  expect(budget.remainingFiles).toBe(0);
});

function localFixture(content: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vmem-local-budget-"))); roots.push(root);
  const notes = join(root, "notes"), file = join(notes, "source.md");
  mkdirSync(notes);
  writeFileSync(file, content);
  const vault: VaultSpec = { id: "test", path: root, kind: "personal", write: "none" };
  const entry = { source: "vault:test/source", sha256: createHash("sha256").update(content).digest("hex"), quote: "first" };
  return { vault, entry, file, notes };
}

test("same-vault references reuse bytes but still check attempts, sections, quotes and hashes", () => {
  const size = 2 * 1024 * 1024;
  const { vault, entry } = localFixture("## One\nfirst\n## Two\nsecond\n".padEnd(size, " "));
  const budget = { remainingFiles: 5, remainingBytes: size }, reads: EvidenceReads = new Map();
  const check = (fields: Partial<typeof entry> & { section?: string }) => verifyEvidenceEntry(vault, { ...entry, ...fields }, 0, [], reads, budget);
  expect(check({})).toMatchObject({ status: "verified" });
  expect(check({ quote: "second", section: "Two" })).toMatchObject({ status: "verified" });
  expect(budget).toEqual({ remainingFiles: 3, remainingBytes: 0 });
  expect(check({ section: "Two" })).toMatchObject({ reason: "quote_not_found" });
  expect(check({ sha256: "0".repeat(64) })).toMatchObject({ reason: "sha_mismatch" });
  expect(check({ quote: "absent" })).toMatchObject({ reason: "quote_not_found" });
  expect(check({})).toMatchObject({ reason: "read_budget" });
});

test("same-vault cache rechecks the bound source after edits, replacement, denial, removal and linking", () => {
  const { vault, entry, file, notes } = localFixture("first");
  const budget = { remainingFiles: 10, remainingBytes: 50 }, reads: EvidenceReads = new Map();
  const check = (deny: string[] = []) => verifyEvidenceEntry(vault, entry, 0, deny, reads, budget);
  expect(check().status).toBe("verified");
  expect(check([file]).reason).toBe("denied");
  writeFileSync(file, "other");
  expect(check().reason).toBe("sha_mismatch");
  const next = join(notes, "next.md");
  writeFileSync(next, "first");
  renameSync(next, file);
  expect(check().status).toBe("verified");
  expect(budget.remainingBytes).toBe(35);
  renameSync(file, next);
  expect(check().reason).toBe("source_not_found");
  symlinkSync(next, file);
  expect(check().reason).toBe("outside_vault");
  rmSync(file);
  renameSync(next, file);
  renameSync(notes, notes + "-old");
  symlinkSync(notes + "-old", notes);
  expect(check().reason).toBe("outside_vault");
});

test("a fresh rewrite on an already populated page cannot become a stale verified hit", () => {
  const { vault, entry, file } = localFixture("first");
  const reads: EvidenceReads = new Map(), budget = { remainingBytes: 100, remainingFiles: 10 };
  const verify = () => verifyEvidenceEntry(vault, entry, 0, [], reads, budget);
  expect(verify().status).toBe("verified");
  for (let i = 0; i < 3; i++) {
    writeFileSync(file, "first");
    expect(verify().status).toBe("verified");
    writeFileSync(file, "other");
    expect(verify().status).toBe("stale");
  }
});

test("a remote filesystem or unavailable mount metadata precludes memo hits", () => {
  const { vault, entry, file } = localFixture("first");
  const reads: EvidenceReads = new Map(), budget = { remainingBytes: 15, remainingFiles: 4 };
  const verify = () => verifyEvidenceEntry(vault, entry, 0, [], reads, budget);
  expect(verify().status).toBe("verified");
  const original = fs.statfsSync;
  const mock = spyOn(fs, "statfsSync").mockImplementation(((target: fs.PathLike) => {
    const stat = original(target);
    if (target !== "/") stat.type = 0x6969; // NFS
    return stat;
  }) as typeof fs.statfsSync);
  try {
    expect(verify().status).toBe("verified");
    expect(budget.remainingBytes).toBe(5);
    mock.mockImplementation(() => { throw new Error("mount metadata unavailable"); });
    writeFileSync(file, "other");
    expect(verify().status).toBe("stale");
    expect(verify().reason).toBe("read_budget");
  } finally { mock.mockRestore(); }
});

test("a concurrent in-place edit is distinct from path escape and never cached", () => {
  const { vault, file } = localFixture("first");
  const reads: EvidenceReads = new Map(), budget = { remainingFiles: 2, remainingBytes: 12 };
  const edit = () => writeFileSync(file, "updated");
  expect(siblingNote(vault, "source", [], budget, edit, reads)).toBe("changed_during_read");
  expect(reads.size).toBe(0);
  expect(siblingNote(vault, "source", [], budget, undefined, reads)).toEqual(Buffer.from("updated"));
  expect(budget).toEqual({ remainingFiles: 0, remainingBytes: 0 });
});

test("a cached URI cannot reuse workspace bytes or pass a directory swap during lookup", () => {
  const { vault, entry, notes, file } = localFixture("first");
  const reads: EvidenceReads = new Map([[file, Buffer.from("other")]]);
  const budget = { remainingFiles: 3, remainingBytes: 5 };
  expect(verifyEvidenceEntry(vault, entry, 0, [], reads, budget).status).toBe("verified");
  expect(budget.remainingBytes).toBe(0);
  const swap = () => {
    renameSync(notes, notes + "-old");
    mkdirSync(notes);
    writeFileSync(file, "other");
  };
  expect(siblingNote(vault, "source", [], budget, swap, reads)).toBe("outside_vault");
  expect(verifyEvidenceEntry(vault, entry, 0, [], reads, budget).reason).toBe("read_budget");
});

test("distinct same-vault sources still exhaust the assertion page byte budget", () => {
  const { vault, entry, notes } = localFixture("first");
  writeFileSync(join(notes, "other.md"), "first");
  const item: AssertionItem = { id: "a:1234567890abcdef:1", rev: 1, op: "assert", subject: "s:test", relation: "role",
    hash: "a".repeat(64), recordedAt: "2026-01-01T00:00:00Z", evidence: [entry, { ...entry, source: "vault:test/other" }] };
  expect(() => screenAssertion(item, vault, { vaults: [vault] }, new Map(), { remainingBytes: 9, remainingFiles: 10 }))
    .toThrow(expect.objectContaining({ code: "V09" }));
});
