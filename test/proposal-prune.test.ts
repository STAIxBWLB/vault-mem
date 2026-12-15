import { reconcileEnrichment } from "../src/enrichment.ts";
import { writeEnrichmentRecord } from "../src/enrichment-store.ts";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../src/cli.ts";
import { createVaultMcp } from "../src/mcp-vault.ts";
import { addVault, loadRegistry } from "../src/registry.ts";
import { logBinding } from "../src/vault-log.ts";
import { hasArchivedProposal, snapshotProposalRebind } from "../src/proposal-storage.ts";
import { listProposals, proposalBindingDigest, pruneProposals } from "../src/proposal-provider.ts";
import { encodeProposalEvidence, encodeProposalReason, encodeProposalRecord, parseProposalOperation, proposalPayloadDigest, proposalReasonDigest, type ProposalRecord } from "../src/proposals.ts";

test("listing warns at the bound and prune archives decisions with evidence while keeping unresolved records", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vmem-proposal-retention-")));
  try {
    const home = join(root, "home"), path = join(root, "vault");
    mkdirSync(join(path, "notes"), { recursive: true });
    const vault = addVault(home, { id: "mine", path, kind: "personal", write: "mcp", enrichment: { enabled: true } });
    const bindingDigest = proposalBindingDigest(logBinding(vault, loadRegistry(home)));
    const active = join(home, "proposals", bindingDigest);
    mkdirSync(active, { recursive: true, mode: 0o700 });
    writeFileSync(join(active, "binding.json"), JSON.stringify({ schemaVersion: 1, vault: vault.id, bindingDigest }), { mode: 0o600 });
    const operation = parseProposalOperation({ op: "create", path: "fixture", frontmatter: {}, body: "Synthetic proposal." });
    const now = new Date(), time = new Date(now.getTime() - 365 * 86400000).toISOString();
    const record = (n: number): ProposalRecord => ({
      schemaVersion: 1, vault: vault.id, bindingDigest, id: `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`,
      state: "pending", createdAt: time, updatedAt: time, operation, payloadDigest: proposalPayloadDigest(operation),
    });
    const write = (name: string, data: Uint8Array) => writeFileSync(join(active, name), data, { mode: 0o600 });
    const store = (proposal: ProposalRecord) => write(`${proposal.id}.json`, encodeProposalRecord(proposal));
    const options = { channel: "cli" as const, now }, request = { vault: "mine", days: 90 };
    const list = () => listProposals(home, { vault: "mine", limit: 1 }, options);
    // binding.json counts toward both thresholds. No decision is eligible for pruning yet.
    for (let n = 0; n < 8998; n++) store(record(n));
    expect(list().issues).toEqual([]);
    store(record(8998));
    expect(list().issues).toContainEqual(expect.objectContaining({
      code: "PROPOSAL_STORE_NEAR_LIMIT", message: expect.stringContaining("vmem proposal prune mine --older-than-days 90"),
    }));
    for (let n = 8999; n < 10000; n++) store(record(n));
    expect(list().items[0]?.id).toBe(record(0).id);
    store(record(10000));
    expect(() => list()).toThrow("vmem proposal list mine --recovery");
    expect(() => snapshotProposalRebind(home, "mine", bindingDigest, "f".repeat(64), [])).toThrow("listing bound");
    expect(pruneProposals(home, request, options)).toMatchObject({ applied: false, entries: 10002, proposals: 0 });
    const env = { VMEM_HOME: home }, args = ["proposal", "list", "mine", "--limit", "1", "--after", record(9998).id];
    expect(JSON.parse(run(["doctor", "--json"], env).text).vaults[0].storageWarnings).toContainEqual(expect.objectContaining({
      code: "STORAGE_UNVERIFIED", message: expect.stringContaining("vmem proposal list mine --recovery"),
    }));
    expect(() => run(args, env)).toThrow("listing bound");
    const page = JSON.parse(run([...args, "--recovery", "--json"], env).text);
    expect(page).toMatchObject({ items: [{ id: record(9999).id }], nextCursor: record(9999).id });
    const next = await createVaultMcp(home, env).handlers.vmem_proposal_list!({ vault: "mine", recovery: true, limit: 1, after: page.nextCursor });
    expect(next).toMatchObject({ items: [{ id: record(10000).id }], nextCursor: null });

    const pending = record(0), uncertain = { ...record(513), state: "apply_unknown" as const };
    const intent = { fingerprint: "a".repeat(64), beforeSha: null, afterSha: "b".repeat(64) };
    store({ ...uncertain, intent });
    const applied = { ...record(2), state: "applied" as const, intent, receipt: { applied: true as const, logged: null, beforeSha: null, afterSha: intent.afterSha } };
    store(applied);
    const evidenceName = `${applied.id}.${intent.fingerprint}.receipt.json`;
    const evidence = encodeProposalEvidence({ schemaVersion: 1, id: applied.id, bindingDigest, ...intent, applied: true, publicationStarted: true, logged: null });
    write(evidenceName, evidence);
    const reason = "Synthetic review.";
    const rejected = { ...record(3), state: "rejected" as const, decisionReasonRef: proposalReasonDigest(reason) };
    store(rejected);
    const reasonName = `${rejected.id}.${rejected.decisionReasonRef}.reason.json`;
    const reasonBytes = encodeProposalReason({ schemaVersion: 1, id: rejected.id, bindingDigest, digest: rejected.decisionReasonRef, reason });
    write(reasonName, reasonBytes);
    const recent = { ...record(4), state: "rejected" as const, updatedAt: now.toISOString(), decisionReason: reason };
    store(recent);
    const filter = ["proposal", "list", "mine", "--recovery", "--state", "apply_unknown", "--limit", "1"];
    const empty = JSON.parse(run([...filter, "--json"], env).text);
    expect(empty).toMatchObject({ items: [], nextCursor: record(511).id });
    const continuation = [...filter, "--after", empty.nextCursor];
    expect(run(filter, { ...env, COLUMNS: "180" }).text).toContain("vmem " + continuation.join(" "));
    expect(JSON.parse(run([...continuation, "--json"], env).text)).toMatchObject({ items: [{ id: uncertain.id }] });
    const rejectedPage = listProposals(home, { vault: "mine", state: "rejected", recovery: true }, options);
    expect(rejectedPage.items.map(item => item.id)).toEqual([rejected.id, recent.id]);
    expect(JSON.stringify(rejectedPage)).not.toContain(reason);
    expect(rejectedPage.issues).toEqual([]);
    const beforeEdit = pruneProposals(home, request, options);
    store(record(10001));
    expect(() => pruneProposals(home, { ...request, confirm: true, fingerprint: beforeEdit.fingerprint }, options)).toThrow("store or retention plan changed");
    const preview = pruneProposals(home, request, options);
    expect(preview).toMatchObject({ applied: false, proposals: 2, archiveEntries: 4 });
    const archive = join(home, "proposal-archive", "mine");
    expect(existsSync(archive)).toBe(false);
    expect(() => pruneProposals(home, { ...request, confirm: true, fingerprint: "e".repeat(64) }, options)).toThrow("store or retention plan changed");
    const cli = run(["proposal", "prune", "mine", "--older-than-days", "90", "--json", "--confirm", "--fingerprint", preview.fingerprint, "--expected-root", path], { VMEM_HOME: home });
    expect(JSON.parse(cli.text)).toMatchObject({ applied: true, proposals: 2, archiveEntries: 4 });
    expect(readFileSync(join(archive, applied.id, evidenceName))).toEqual(Buffer.from(evidence));
    expect(readFileSync(join(archive, rejected.id, reasonName))).toEqual(Buffer.from(reasonBytes));
    expect(hasArchivedProposal(home, vault.id, rejected.id, [])).toBe(true);
    expect(hasArchivedProposal(home, vault.id, pending.id, [])).toBe(false);
    expect(list().items[0]?.id).toBe(pending.id);
    expect(listProposals(home, { vault: "mine", state: "apply_unknown" }, options).items[0]?.id).toBe(uncertain.id);
    expect(existsSync(join(active, recent.id + ".json"))).toBe(true);
    expect(existsSync(join(active, applied.id + ".json"))).toBe(false);
    expect(existsSync(join(active, rejected.id + ".json"))).toBe(false);
    writeEnrichmentRecord(home, vault, {
      path: "notes/fixture.md", kind: "inferred-link", contentHash: "c".repeat(64),
      producer: { skill: "fixture", version: "1", model: "test" }, createdAt: now.toISOString(),
      value: { state: "pending", token: rejected.id },
    }, () => {});
    const reconciliation = { vault: "mine", path: "fixture", kind: "inferred-link", resolution: "not_published", channel: "mcp" } as const;
    const outcome = reconcileEnrichment(home, reconciliation);
    expect(() => reconcileEnrichment(home, { ...reconciliation, confirm: true, fingerprint: outcome.fingerprint }))
      .toThrow("the intake proposal was archived after publication; reconcile it as published");

  } finally { rmSync(root, { recursive: true, force: true }); }
}, 120000); // about 10,000 stored proposals: 8-11 s locally, up to 78 s on macOS runners.
