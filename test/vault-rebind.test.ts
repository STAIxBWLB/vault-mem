import * as enrichmentStore from "../src/enrichment-store.ts";
import * as atomicRename from "../src/atomic-rename.ts";
import * as registry from "../src/registry.ts";
import { expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { run } from "../src/cli.ts";
import { readEnrichment } from "../src/enrichment.ts";
import { readEnrichmentStore, writeEnrichmentRecord, type EnrichmentRecord } from "../src/enrichment-store.ts";
import { createStoredEvidence, readStoredEvidence, readStoredProposal, replaceStoredProposal } from "../src/proposal-storage.ts";
import { listProposals, showProposal, submitProposal } from "../src/proposal-provider.ts";
import { addVault, loadRegistry, removeVault } from "../src/registry.ts";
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
    expect(() => f.confirm(preview.fingerprint)).toThrow("current binding already holds proposal data");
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
    const unrelated = join(f.root, "unrelated"), missing = join(f.root, "missing-vault");
    for (const [id, path] of [["unrelated", unrelated], ["missing", missing]] as const) {
      mkdirSync(join(path, "notes"), { recursive: true });
      addVault(f.home, { id, path, kind: "personal", write: "mcp" });
    }
    renameSync(missing, join(f.root, "offline-vault"));
    const doctor = f.cli("doctor");
    expect(doctor.storageWarnings).toEqual([expect.objectContaining({ code: "UNASSIGNED_ENRICHMENT", message: expect.stringContaining(f.old), next: expect.stringContaining("--enrichment-from") })]);
    expect(doctor.vaults.filter((vault: { healthy: boolean }) => vault.healthy).every((vault: { storageWarnings?: unknown[] }) => !vault.storageWarnings)).toBe(true);
    expect(f.cli("vaults", "rebind", "unrelated")).toMatchObject({ applied: false, proposals: 0, enrichmentRecords: 0 });
    expect(f.cli("vaults", "rebind", "test")).toMatchObject({ applied: false, proposals: 0, enrichmentRecords: 0 });
    // Normal enrichment reads require all registered roots, unlike recovery inventory.
    renameSync(join(f.root, "offline-vault"), missing);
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
      expect(warnings[1].next).toBe("Call vmem_enrichment_reconcile with vault test");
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

test("proposal and enrichment destinations are checked independently", () => {
  const f = fixture();
  try {
    const submitted = f.submit();
    f.store();
    // A legacy sidecar can require explicit selection after proposal recovery.
    rmSync(join(f.home, "enrichment", f.old + ".owner"));
    const legacyBinding = "b".repeat(64);
    writeFileSync(join(f.home, "enrichment", legacyBinding + ".json"), JSON.stringify({
      schemaVersion: 1, binding: legacyBinding, model: "synthetic", dimension: 2, records: [f.record],
    }), { mode: 0o600 });
    rmSync(join(f.home, "enrichment", f.old + ".delta"));
    f.recreate();
    const proposals = f.cli("vaults", "rebind", "test");
    expect(proposals).toMatchObject({ proposals: 1, enrichmentRecords: 0 });
    expect(f.confirm(proposals.fingerprint).applied).toBe(true);
    const sidecar = f.cli("vaults", "rebind", "test", "--enrichment-from", legacyBinding);
    expect(sidecar).toMatchObject({ proposals: 0, enrichmentRecords: 1 });
    expect(f.confirm(sidecar.fingerprint, "--enrichment-from", legacyBinding).applied).toBe(true);
    expect(listProposals(f.home, { vault: "test" }, { channel: "cli" }).items[0]?.id).toBe(submitted.id);
    expect(readEnrichment(f.home, { vault: "test", path: f.record.path, kind: "embedding" })).toMatchObject({ status: "current", value: [1, 2] });
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("failure publishing the second store leaves the first recovered and the second retryable", () => {
  const f = fixture();
  try {
    const submitted = f.submit();
    f.store();
    f.recreate();
    const preview = f.cli("vaults", "rebind", "test");
    const rename = atomicRename.renameAtomic;
    const spy = spyOn(atomicRename, "renameAtomic").mockImplementation((from, to, exchange, purpose) => {
      if (from.endsWith("/prepared-proposals")) throw new Error("fixture publication failure");
      rename(from, to, exchange, purpose);
    });
    try { expect(() => f.confirm(preview.fingerprint)).toThrow(/fixture publication failure; recovery may be incomplete/); }
    finally { spy.mockRestore(); }
    expect(readEnrichment(f.home, { vault: "test", path: f.record.path, kind: "embedding" })).toMatchObject({ status: "current", value: [1, 2] });
    expect(readStoredProposal(f.home, f.old, submitted.id).id).toBe(submitted.id);
    const retry = f.cli("vaults", "rebind", "test");
    expect(retry).toMatchObject({ proposals: 1, enrichmentRecords: 0 });
    expect(f.confirm(retry.fingerprint).applied).toBe(true);
    expect(listProposals(f.home, { vault: "test" }, { channel: "cli" }).items[0]?.id).toBe(submitted.id);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

for (const blocked of ["proposals", "enrichment"] as const) {
  test(`an occupied ${blocked} destination leaves the other orphan recoverable`, () => {
    const f = fixture();
    try {
      const old = f.submit();
      f.store();
      f.recreate();
      const replacement = blocked === "proposals" ? f.submit("new-proposal").id : undefined;
      if (blocked === "enrichment") f.store({ ...f.record, value: [3, 4] });
      const preview = f.cli("vaults", "rebind", "test");
      expect(preview.blocked).toEqual([blocked]);
      expect(f.confirm(preview.fingerprint)).toMatchObject({ applied: true, blocked: [blocked] });
      expect(listProposals(f.home, { vault: "test" }, { channel: "cli" }).items.map(item => item.id))
        .toEqual([replacement ?? old.id]);
      expect(readEnrichment(f.home, { vault: "test", path: f.record.path, kind: "embedding" })).toMatchObject({
        status: "current", value: blocked === "enrichment" ? [3, 4] : [1, 2],
      });
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });
}

test("a pre-move refusal reaches the CLI unchanged and removes the empty archive", () => {
  const f = fixture();
  try {
    f.store();
    f.recreate();
    const preview = f.cli("vaults", "rebind", "test");
    const reason = "rebind inputs changed during preparation; request a new preview";
    const spy = spyOn(enrichmentStore, "stageEnrichmentRebind").mockImplementation(() => { throw new Error(reason); });
    try { expect(() => f.confirm(preview.fingerprint)).toThrow(new Error(reason)); }
    finally { spy.mockRestore(); }
    expect(readdirSync(join(f.home, "rebind-backups"))).toEqual([]);
    expect(f.cli("vaults", "rebind", "test")).toMatchObject({ fingerprint: preview.fingerprint, enrichmentRecords: 1 });
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("an unflushed new archive is removed and refused with a next step", () => {
  const f = fixture();
  try {
    f.store();
    f.recreate();
    const preview = f.cli("vaults", "rebind", "test"), sync = registry.syncDirectory;
    const flush = spyOn(registry, "syncDirectory").mockImplementation(path => {
      if (path.endsWith("rebind-backups")) throw new Error("fixture flush failure");
      return sync(path);
    });
    try { expect(() => f.confirm(preview.fingerprint)).toThrow(/could not flush VMEM_HOME\/rebind-backups \(fixture flush failure\); check its permissions/); }
    finally { flush.mockRestore(); }
    expect(readdirSync(join(f.home, "rebind-backups"))).toEqual([]);
    expect(f.cli("vaults", "rebind", "test")).toMatchObject({ fingerprint: preview.fingerprint, enrichmentRecords: 1 });
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

const root = process.getuid?.() === 0;

// Root bypasses the 0500 permission fixtures below.
test.skipIf(root)("an unflushed new archive that cannot be removed is named in the refusal", () => {
  const f = fixture();
  const parent = join(f.home, "rebind-backups");
  try {
    f.store();
    f.recreate();
    const preview = f.cli("vaults", "rebind", "test"), sync = registry.syncDirectory;
    const flush = spyOn(registry, "syncDirectory").mockImplementation(path => {
      if (path.endsWith("rebind-backups")) { chmodSync(path, 0o500); throw Object.assign(new Error("fixture flush failure"), { code: "EIO" }); }
      return sync(path);
    });
    try { expect(() => f.confirm(preview.fingerprint)).toThrow(/could not flush VMEM_HOME\/rebind-backups \(EIO\), and removing the new archive failed \(EACCES\); delete .*rebind-backups\/rebind-/); }
    finally { flush.mockRestore(); chmodSync(parent, 0o700); }
    expect(readdirSync(parent)).toHaveLength(1);
  } finally { chmodSync(parent, 0o700); rmSync(f.root, { recursive: true, force: true }); }
});

test("an unflushed archive removal keeps the original refusal", () => {
  const f = fixture();
  try {
    f.store();
    f.recreate();
    const preview = f.cli("vaults", "rebind", "test");
    const real = enrichmentStore.stageEnrichmentRebind, sync = registry.syncDirectory, reason = "fixture refusal before any move";
    let armed = false;
    const stage = spyOn(enrichmentStore, "stageEnrichmentRebind").mockImplementation((...args) => { real(...args); armed = true; throw new Error(reason); });
    const flush = spyOn(registry, "syncDirectory").mockImplementation(path => {
      if (armed && path.endsWith("rebind-backups")) throw new Error("fixture flush failure");
      return sync(path);
    });
    try { expect(() => f.confirm(preview.fingerprint)).toThrow(new Error(reason)); }
    finally { stage.mockRestore(); flush.mockRestore(); }
    expect(readdirSync(join(f.home, "rebind-backups"))).toEqual([]);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test.skipIf(root)("a staged copy that cannot be removed keeps the refusal and names the archive", () => {
  const f = fixture();
  let archive = "";
  try {
    f.store();
    f.recreate();
    const preview = f.cli("vaults", "rebind", "test");
    const real = enrichmentStore.stageEnrichmentRebind, reason = "fixture refusal after staging";
    const spy = spyOn(enrichmentStore, "stageEnrichmentRebind").mockImplementation((...args) => {
      real(...args);
      archive = dirname(args[2]);
      chmodSync(archive, 0o500);
      throw new Error(reason);
    });
    let message = "";
    try { f.confirm(preview.fingerprint); } catch (error) { message = (error as Error).message; }
    finally { spy.mockRestore(); if (archive) chmodSync(archive, 0o700); }
    expect(message).toMatch(/^fixture refusal after staging; staged copies could not be removed \((EACCES|EPERM|ENOTEMPTY)\), delete /);
    expect(message.endsWith(`delete ${archive} after inspection`)).toBe(true);
    expect(readdirSync(join(f.home, "rebind-backups"))).toEqual([basename(archive)]);
    expect(f.cli("vaults", "rebind", "test")).toMatchObject({ fingerprint: preview.fingerprint, enrichmentRecords: 1 });
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("doctor reports unassigned legacy sidecars when no vault can be diagnosed", () => {
  const f = fixture();
  try {
    f.store();
    rmSync(join(f.home, "enrichment", f.old + ".owner"));
    removeVault(f.home, "test", true);
    expect(f.cli("doctor").storageWarnings).toEqual([expect.objectContaining({ code: "UNASSIGNED_ENRICHMENT", message: expect.stringContaining(f.old) })]);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("doctor withholds the vault-free inventory when the home is inside a registered vault", () => {
  const f = fixture();
  try {
    f.store();
    rmSync(join(f.home, "enrichment", f.old + ".owner"));
    removeVault(f.home, "test", true);
    mkdirSync(join(f.root, "notes"));
    addVault(f.home, { id: "outer", path: f.root, kind: "personal", write: "mcp" });
    const warnings = f.cli("doctor").storageWarnings as { code: string; message: string }[];
    expect(warnings.map(item => item.code)).toEqual(["STORAGE_UNVERIFIED"]);
    expect(warnings[0]!.message).toContain("inside a vault");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("doctor withholds unassigned sidecars while proposal ownership is unreadable", () => {
  const f = fixture();
  try {
    f.submit();
    f.store();
    rmSync(join(f.home, "enrichment", f.old + ".owner"));
    removeVault(f.home, "test", true);
    writeFileSync(join(f.home, "proposals", f.old, "binding.json"), "{");
    const warnings = f.cli("doctor").storageWarnings as { code: string; message: string }[];
    expect(warnings.map(item => item.code)).toEqual(["STORAGE_UNVERIFIED"]);
    expect(warnings[0]!.message).toContain(`enrichment ownership cannot be verified for bindings ${f.old}`);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("an unreadable proposal binding leaves other unassigned sidecars reported", () => {
  const f = fixture();
  try {
    f.store();
    rmSync(join(f.home, "enrichment", f.old + ".owner"));
    removeVault(f.home, "test", true);
    const other = join(f.home, "proposals", "b".repeat(64));
    mkdirSync(other, { recursive: true, mode: 0o700 });
    writeFileSync(join(other, "binding.json"), "{");
    expect(f.cli("doctor").storageWarnings).toEqual([expect.objectContaining({ code: "UNASSIGNED_ENRICHMENT", message: expect.stringContaining(f.old) })]);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("the vault-free inventory leaves out the current binding of a registered root", () => {
  const f = fixture();
  try {
    f.store();
    rmSync(join(f.home, "enrichment", f.old + ".owner"));
    rmSync(join(f.path, "notes"), { recursive: true });
    const doctor = f.cli("doctor");
    expect(doctor.vaults[0].healthy).toBe(false);
    expect(doctor.storageWarnings).toBeUndefined();
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("an invalid owner file leaves other unassigned sidecars reported", () => {
  const f = fixture();
  try {
    f.store();
    rmSync(join(f.home, "enrichment", f.old + ".owner"));
    removeVault(f.home, "test", true);
    const other = join(f.home, "enrichment", "c".repeat(64));
    writeFileSync(other + ".delta", "", { mode: 0o600 });
    writeFileSync(other + ".owner", "{", { mode: 0o600 });
    const warnings = f.cli("doctor").storageWarnings as { code: string; message: string }[];
    expect(warnings.map(item => item.code)).toEqual(["STORAGE_UNVERIFIED", "UNASSIGNED_ENRICHMENT"]);
    expect(warnings[0]!.message).toContain("c".repeat(64));
    expect(warnings[1]!.message).toContain(f.old);
    expect(warnings[1]!.message).not.toContain("c".repeat(64));
    expect(warnings[1]).toMatchObject({ next: expect.stringMatching(/^Resolve the storage verification warning first/) });
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("doctor on a home that does not exist yet reports no storage warning", () => {
  const root = mkdtempSync(join(tmpdir(), "vmem-fresh-home-"));
  try {
    const doctor = JSON.parse(run(["doctor", "--json"], { VMEM_HOME: join(root, "absent") }).text);
    expect(doctor.storageWarnings).toBeUndefined();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a denied sidecar binding refuses the vault-free inventory without naming it", () => {
  const f = fixture();
  try {
    f.store();
    rmSync(join(f.home, "enrichment", f.old + ".owner"));
    removeVault(f.home, "test", true);
    const config = JSON.parse(readFileSync(join(f.home, "vmem.config.json"), "utf8"));
    writeFileSync(join(f.home, "vmem.config.json"), JSON.stringify({ ...config, denyPaths: [join(f.home, "enrichment", f.old + ".delta")] }));
    const doctor = f.cli("doctor"), text = JSON.stringify(doctor.storageWarnings);
    expect(doctor.storageWarnings.map((item: { code: string }) => item.code)).toEqual(["STORAGE_UNVERIFIED"]);
    expect(text).toContain("denied");
    expect(text).not.toContain(f.old);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("doctor leaves owned sidecars out of the vault-free inventory", () => {
  const f = fixture();
  try {
    f.store();
    removeVault(f.home, "test", true);
    expect(f.cli("doctor").storageWarnings).toBeUndefined();
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("a refusal after staging removes the staged copies", () => {
  const f = fixture();
  try {
    f.store();
    f.recreate();
    const preview = f.cli("vaults", "rebind", "test");
    const real = enrichmentStore.stageEnrichmentRebind, reason = "fixture refusal after staging";
    const spy = spyOn(enrichmentStore, "stageEnrichmentRebind").mockImplementation((...args) => { real(...args); throw new Error(reason); });
    try { expect(() => f.confirm(preview.fingerprint)).toThrow(new Error(reason)); }
    finally { spy.mockRestore(); }
    expect(readdirSync(join(f.home, "rebind-backups"))).toEqual([]);
    expect(f.cli("vaults", "rebind", "test")).toMatchObject({ fingerprint: preview.fingerprint, enrichmentRecords: 1 });
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("doctor reports the cause when private storage cannot be verified", () => {
  const f = fixture();
  try {
    f.store();
    chmodSync(join(f.home, "enrichment"), 0o755);
    expect(f.cli("doctor").vaults[0].storageWarnings).toEqual([expect.objectContaining({
      code: "STORAGE_UNVERIFIED", message: expect.stringContaining("sidecar directory is linked or not private"),
      next: expect.stringContaining("configured deny paths"),
    })]);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});
