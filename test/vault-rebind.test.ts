import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../src/cli.ts";
import { readEnrichment } from "../src/enrichment.ts";
import { readEnrichmentStore, writeEnrichmentRecord, type EnrichmentRecord } from "../src/enrichment-store.ts";
import { createStoredEvidence, readStoredEvidence, readStoredProposal, replaceStoredProposal } from "../src/proposal-storage.ts";
import { listProposals, showProposal, submitProposal } from "../src/proposal-provider.ts";
import { addVault, loadRegistry } from "../src/registry.ts";
import { withExpectedRoot, borrowExpectedRootLock } from "../src/expected-root.ts";
import { proposalRecordDigest } from "../src/proposals.ts";
import { sha256 } from "../src/writer.ts";

const source = '---\n"type": "moc"\n"description": "Synthetic directory."\n---\n# Research\n';
const operation = (path = "synthetic") => ({
  op: "create", path, frontmatter: { type: "insight", domain: "research", description: "Synthetic finding.", topics: ["[[research]]"] },
  body: "# Synthetic finding\n\n## Topics\n\n- [[research]]\n",
});
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vmem-vault-rebind-"))), home = join(root, "home"), path = join(root, "vault");
  const notes = join(path, "notes"), note = join(notes, "research.md");
  const restoreRoot = () => { mkdirSync(notes, { recursive: true }); writeFileSync(note, source); };
  restoreRoot();
  const vault = addVault(home, { id: "test", path, kind: "personal", write: "mcp", enrichment: { enabled: true } });
  const env = { VMEM_HOME: home }, config = loadRegistry(home);
  const old = readEnrichmentStore(home, vault, config.vaults, []).binding;
  const cli = (...args: string[]) => JSON.parse(run([...args, "--json"], env).text);
  const submit = (stem?: string) => submitProposal(home, { vault: "test", operation: operation(stem) }, { channel: "cli" });
  const record: EnrichmentRecord = {
    path: "notes/research.md", kind: "embedding", contentHash: sha256(source), createdAt: "2026-12-05T00:00:00.000Z",
    producer: { skill: "fixture", version: "1", model: "synthetic" }, value: [1, 2],
  };
  const store = (entry = record) => writeEnrichmentRecord(home, vault, entry, () => {});
  const recreate = () => { renameSync(path, join(root, "old-vault")); restoreRoot(); };
  const confirm = (fingerprint: string, ...args: string[]) => cli("vaults", "rebind", "test", "--confirm", "--fingerprint", fingerprint, ...args);
  return { root, home, path, env, cfg: config, vault, old, note, record, cli, submit, store, recreate, confirm };
}

test("doctor finds orphaned stores and rebind restores proposals and embeddings with original bytes backed up", () => {
  const f = fixture();
  try {
    const submitted = f.submit();
    expect(submitted.stored).toBe(true);
    expect(f.store().applied).toBe(true);
    const sourceProposal = join(f.home, "proposals", f.old, submitted.id + ".json");
    const sourceDelta = join(f.home, "enrichment", f.old + ".delta");
    const originalProposal = readFileSync(sourceProposal), originalDelta = readFileSync(sourceDelta);
    f.recreate();
    expect(listProposals(f.home, { vault: "test" }, { channel: "cli" }).items).toEqual([]);
    expect(f.cli("doctor").vaults[0].storageWarnings).toContainEqual(expect.objectContaining({ code: "ORPHANED_BINDING", next: "vmem vaults rebind test" }));
    const preview = f.cli("vaults", "rebind", "test");
    expect(preview).toMatchObject({ applied: false, proposals: 1, enrichmentRecords: 1, proposalBinding: f.old, enrichmentBinding: f.old });
    expect(existsSync(join(f.home, "rebind-backups"))).toBe(false);
    expect(() => f.confirm("a".repeat(64))).toThrow("fingerprint changed");
    const result = f.confirm(preview.fingerprint, "--expected-root", f.path);
    expect(result.applied).toBe(true);
    expect(readFileSync(join(result.backup, "proposals-" + f.old, submitted.id + ".json"))).toEqual(originalProposal);
    expect(readFileSync(join(result.backup, f.old + ".delta"))).toEqual(originalDelta);
    expect(existsSync(sourceProposal) || existsSync(sourceDelta)).toBe(false);
    expect(listProposals(f.home, { vault: "test" }, { channel: "cli" }).items[0]?.id).toBe(submitted.id);
    expect(showProposal(f.home, { vault: "test", id: submitted.id }, { channel: "cli" }).state).toBe("pending");
    expect(readEnrichment(f.home, { vault: "test", path: f.record.path, kind: "embedding" })).toMatchObject({ status: "current", value: [1, 2] });
    expect(readFileSync(f.note, "utf8")).toBe(source);
    expect(f.cli("vaults", "rebind", "test")).toMatchObject({ applied: false, proposals: 0, enrichmentRecords: 0 });
    expect(f.cli("doctor").vaults[0]).not.toHaveProperty("storageWarnings");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("an occupied destination refuses confirmation without changing either binding", () => {
  const f = fixture();
  try {
    const prior = f.submit();
    expect(prior.stored).toBe(true);
    f.recreate();
    const preview = f.cli("vaults", "rebind", "test");
    const newProposal = f.submit("new-proposal");
    expect(newProposal.stored).toBe(true);
    expect(() => f.confirm(preview.fingerprint)).toThrow("current binding already holds data");
    expect(readStoredProposal(f.home, f.old, prior.id).id).toBe(prior.id);
    expect(listProposals(f.home, { vault: "test" }, { channel: "cli" }).items.map(item => item.id)).toEqual([newProposal.id]);
    expect(existsSync(join(f.home, "rebind-backups"))).toBe(false);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("unowned legacy enrichment requires explicit selection", () => {
  const f = fixture();
  try {
    f.store();
    rmSync(join(f.home, "enrichment", f.old + ".owner"));
    f.recreate();
    expect(f.cli("doctor").vaults[0].storageWarnings[0].next).toBe(`vmem vaults rebind test --enrichment-from ${f.old}`);
    expect(() => f.cli("vaults", "rebind", "test")).toThrow("ownership cannot be established");
    const preview = f.cli("vaults", "rebind", "test", "--enrichment-from", f.old);
    expect(f.confirm(preview.fingerprint, "--enrichment-from", f.old).applied).toBe(true);
    expect(readEnrichment(f.home, { vault: "test", path: f.record.path, kind: "embedding" })).toMatchObject({ status: "current", value: [1, 2] });
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("doctor and rebind preserve uncertain proposal evidence and enrichment reservations", () => {
  const f = fixture();
  try {
    const submitted = f.submit();
    const pending = readStoredProposal(f.home, f.old, submitted.id);
    const intent = { fingerprint: "a".repeat(64), beforeSha: null, afterSha: "b".repeat(64) };
    const evidence = { schemaVersion: 1 as const, id: submitted.id, bindingDigest: f.old, ...intent, applied: false as const, publicationStarted: false, logged: null };
    withExpectedRoot(f.home, "test", f.path, () => {
      const fd = borrowExpectedRootLock(f.home)!;
      replaceStoredProposal(f.home, f.old, submitted.id, proposalRecordDigest(pending), { ...pending, intent, state: "apply_unknown" }, [], fd);
      createStoredEvidence(f.home, evidence, [], fd);
    });
    f.store({ ...f.record, kind: "inferred-link", value: { state: "pending", token: submitted.id } });
    const checkDoctor = () => {
      const warnings = f.cli("doctor").vaults[0].storageWarnings;
      expect(warnings.map((item: { code: string }) => item.code)).toEqual(["PROPOSAL_APPLY_UNKNOWN", "ENRICHMENT_NEEDS_RECONCILIATION"]);
      expect(warnings[0].next).toBe(`vmem proposal reconcile test ${submitted.id}`);
      expect(warnings[1].message).toContain("vmem_enrichment_reconcile");
    };
    checkDoctor();
    f.recreate();
    const preview = f.cli("vaults", "rebind", "test");
    expect(f.confirm(preview.fingerprint).applied).toBe(true);
    checkDoctor();
    expect(readStoredEvidence(f.home, preview.targetBinding, submitted.id, intent.fingerprint))
      .toEqual({ ...evidence, bindingDigest: preview.targetBinding });
    expect(readdirSync(join(f.home, "proposals"))).toEqual([preview.targetBinding]);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});
