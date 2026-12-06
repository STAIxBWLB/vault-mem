import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addVault, changeSettings } from "../src/registry.ts";
import { intakeEnrichment, listEnrichmentWork, readEnrichment } from "../src/enrichment.ts";

test("work list and intake follow source content hashes", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vmem-enrichment-")));
  try {
    const home = join(root, "home"), vault = join(root, "vault"), file = join(vault, "notes", "alpha.md");
    mkdirSync(join(vault, "notes"), { recursive: true });
    const note = "---\ntype: insight\ndescription: A fixture.\ndomain: research\n---\n# Alpha\n";
    writeFileSync(file, note);
    addVault(home, { id: "mine", path: vault, kind: "personal", write: "mcp" });
    const settings = { vault: "mine", changes: { enrichmentEnabled: true } }, p = changeSettings(home, settings);
    changeSettings(home, { ...settings, confirm: true, fingerprint: p.fingerprint });
    const { analysisInput } = require("../src/analysis-input.ts") as typeof import("../src/analysis-input.ts");
    const { lintVault } = require("../src/vault-lint.ts") as typeof import("../src/vault-lint.ts");
    expect(lintVault(analysisInput(home, "mine", { hints: true }).snapshot).findings.L18).toEqual([expect.stringContaining("embedding missing")]);
    const hash = createHash("sha256").update(note).digest("hex");
    expect(listEnrichmentWork(home, { vault: "mine", kind: "embedding" }).items).toEqual([{ path: "notes/alpha.md", contentHash: hash }]);
    const request = { vault: "mine", path: "notes/alpha.md", contentHash: hash, kind: "embedding" as const, producer: { skill: "fixture", version: "1", model: "test" }, createdAt: "2026-11-21T00:00:00.000Z", value: [1, 2], channel: "mcp" as const };
    expect(() => intakeEnrichment(home, { ...request, producer: { skill: "", version: "1", model: "test" } })).toThrow(/invalid/);
    expect(() => intakeEnrichment(home, { ...request, kind: "summary", value: "password=fixtureSecret123" })).toThrow(/secret or PII/);
    expect(intakeEnrichment(home, request)).toMatchObject({ ok: true, applied: true, contentHash: hash });
    expect(listEnrichmentWork(home, { vault: "mine", kind: "embedding" }).items).toEqual([]);
    expect(readEnrichment(home, { vault: "mine", path: "alpha", kind: "embedding" })).toMatchObject({ status: "current", contentHash: hash });
    writeFileSync(file, `${note}\nchanged\n`);
    expect(lintVault(analysisInput(home, "mine", { hints: true }).snapshot).findings.L18).toEqual([expect.stringContaining("embedding stale")]);
    expect(listEnrichmentWork(home, { vault: "mine", kind: "embedding" }).items).toHaveLength(1);
    expect(readEnrichment(home, { vault: "mine", path: "alpha", kind: "embedding" })).toMatchObject({ status: "stale" });
    expect(() => intakeEnrichment(home, request)).toThrow(/stale/);
    const changedHash = createHash("sha256").update(`${note}\nchanged\n`).digest("hex");
    expect(intakeEnrichment(home, { ...request, contentHash: changedHash })).toMatchObject({ ok: true, applied: true });
    const { loadRegistry } = require("../src/registry.ts") as typeof import("../src/registry.ts");
    const { readEnrichmentStore } = require("../src/enrichment-store.ts") as typeof import("../src/enrichment-store.ts");
    const config = loadRegistry(home), stored = readEnrichmentStore(home, config.vaults[0]!, config.vaults, []);
    expect(stored.records.filter(r => r.kind === "embedding" && r.path === "notes/alpha.md")).toHaveLength(1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("hybrid search uses only current vectors and falls back when none exist", async () => {
  const { VaultIndex } = await import("../src/vault-index.ts");
  const { hybridSearch, similarNotes } = await import("../src/enrichment-query.ts");
  const { loadRegistry } = await import("../src/registry.ts");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vmem-enrichment-query-")));
  try {
    const home = join(root, "home"), vault = join(root, "vault"), notes = join(vault, "notes");
    mkdirSync(notes, { recursive: true });
    const a = "---\ntype: insight\ndescription: Lantern.\ndomain: research\n---\n# Alpha\nlantern\n", b = "---\ntype: insight\ndescription: Moon.\ndomain: research\n---\n# Beta\nmoon\n";
    writeFileSync(join(notes, "alpha.md"), a); writeFileSync(join(notes, "beta.md"), b);
    addVault(home, { id: "mine", path: vault, kind: "personal", write: "mcp" });
    const settings = { vault: "mine", changes: { enrichmentEnabled: true } }, preview = changeSettings(home, settings);
    changeSettings(home, { ...settings, confirm: true, fingerprint: preview.fingerprint });
    const config = loadRegistry(home), index = new VaultIndex(home, config.vaults[0]!, [vault], { memory: true });
    try {
      index.scan();
      const vector = { model: "test", values: [1, 0] };
      expect(hybridSearch(home, "mine", index, "lantern", { limit: 20 }, vector)).toEqual(index.search("lantern", { limit: 20 }));
      for (const [path, source, value] of [["alpha", a, [1, 0]], ["beta", b, [0.8, 0.2]]] as const) {
        intakeEnrichment(home, { vault: "mine", path, contentHash: createHash("sha256").update(source).digest("hex"), kind: "embedding", producer: { skill: "fixture", version: "1", model: "test" }, createdAt: "2026-11-21T00:00:00.000Z", value, channel: "mcp" });
      }
      expect(hybridSearch(home, "mine", index, "lantern", { limit: 20 }, vector).map(h => h.path)).toContain("beta.md");
      expect(similarNotes(home, "mine", index, "alpha")[0]?.path).toBe("beta.md");
      expect(() => hybridSearch(home, "mine", index, "lantern", {}, { model: "wrong", values: [1, 0] })).toThrow(/model or dimension/);
      writeFileSync(join(notes, "beta.md"), `${b}\nchanged\n`); index.scan();
      expect(similarNotes(home, "mine", index, "alpha")).toEqual([]);
    } finally { index.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("fact intake uses the assertion journal and inferred links require proposal confirmation", async () => {
  const { applyProposal, previewProposalApply } = await import("../src/proposal-provider.ts");
  const { readJournal, evaluateAssertions } = await import("../src/assertions.ts");
  const { analysisInput } = await import("../src/analysis-input.ts");
  const { buildGraph } = await import("../src/vault-graph.ts");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vmem-enrichment-intake-")));
  try {
    const home = join(root, "home"), vault = join(root, "vault"), notes = join(vault, "notes");
    mkdirSync(notes, { recursive: true });
    const note = "---\ntype: insight\ndescription: A fixture.\ndomain: research\ntopics: ['[[research]]']\n---\n# Alpha\n\nContent.\n\n## Topics\n\n- [[research]]\n";
    writeFileSync(join(notes, "alpha.md"), note);
    writeFileSync(join(notes, "beta.md"), note.replace("# Alpha", "# Beta"));
    writeFileSync(join(notes, "research.md"), "---\ntype: moc\ndescription: Research.\n---\n# Research\n");
    addVault(home, { id: "mine", path: vault, kind: "personal", write: "mcp" });
    const settings = { vault: "mine", changes: { enrichmentEnabled: true } }, preview = changeSettings(home, settings);
    changeSettings(home, { ...settings, confirm: true, fingerprint: preview.fingerprint });
    const base = { vault: "mine", path: "alpha", contentHash: createHash("sha256").update(note).digest("hex"), producer: { skill: "fixture", version: "1", model: "test" }, createdAt: "2026-11-21T00:00:00.000Z", channel: "mcp" as const };
    const firstFact = { kind: "fact" as const, value: [{ op: "declare", subject: "s:alpha" }, { op: "assert", subject: "s:alpha", relation: "status", value: "active", kind: "state", from: "2026", to: "open", source: ["mem:fixture"] }] };
    const fact = intakeEnrichment(home, { ...base, ...firstFact });
    expect(fact).toMatchObject({ applied: true, ok: true, vault: "mine", path: "notes/alpha.md", contentHash: base.contentHash, producer: base.producer, createdAt: base.createdAt });
    expect(evaluateAssertions(readJournal(vault), {}).items[0]?.origin).toMatchObject({ path: "notes/alpha.md", sha256: base.contentHash, status: "unverified" });
    const modified = `${note}\nOther content.\n`;
    writeFileSync(join(notes, "alpha.md"), modified);
    const newer = { ...base, contentHash: createHash("sha256").update(modified).digest("hex") };
    const newFact = { kind: "fact" as const, value: [{ op: "assert", subject: "s:alpha", relation: "status", value: "new", kind: "state", from: "2026", to: "open", source: ["mem:fixture"] }] };
    expect(intakeEnrichment(home, { ...newer, ...newFact })).toMatchObject({ applied: true });
    writeFileSync(join(notes, "alpha.md"), note);
    expect(intakeEnrichment(home, { ...base, ...newFact })).toMatchObject({ applied: true });
    const reordered = newFact.value.map(op => Object.fromEntries(Object.entries(op).reverse()));
    expect(JSON.stringify(reordered)).not.toBe(JSON.stringify(newFact.value));
    expect(() => intakeEnrichment(home, { ...base, ...newFact, value: reordered })).toThrow(/already has an intake record for this value/);
    expect(listEnrichmentWork(home, { vault: "mine", kind: "fact" }).items).toContainEqual({ path: "notes/alpha.md", contentHash: base.contentHash });
    const link = intakeEnrichment(home, { ...base, kind: "inferred-link", value: { target: "beta" } });
    expect(link).toMatchObject({ applied: true, ok: true, path: "notes/alpha.md", contentHash: base.contentHash, producer: base.producer });
    expect(() => intakeEnrichment(home, { ...base, kind: "inferred-link", value: { target: "beta" } })).toThrow(/already has an intake record for this value/);
    writeFileSync(join(notes, "gamma.md"), note.replace("# Alpha", "# Gamma"));
    expect(intakeEnrichment(home, { ...base, kind: "inferred-link", value: { target: "gamma" } })).toMatchObject({ applied: true });
    expect(listEnrichmentWork(home, { vault: "mine", kind: "inferred-link" }).items).toContainEqual({ path: "notes/alpha.md", contentHash: base.contentHash });
    if (!("receipt" in link) || !link.receipt || !("id" in link.receipt)) throw new Error("expected proposal receipt");
    const id = link.receipt.id;
    const proposal = previewProposalApply(home, { vault: "mine", id }, { channel: "mcp" });
    expect(applyProposal(home, { vault: "mine", id, fingerprint: proposal.fingerprint }, { channel: "mcp" }).applied).toBe(true);
    expect(buildGraph(analysisInput(home, "mine").snapshot).edges.find(e => e.source === "alpha" && e.target === "beta")?.confidence_tag).toBe("INFERRED");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("uncertain reservations require fingerprint-bound reconciliation before retry", async () => {
  const { writeEnrichmentRecord } = await import("../src/enrichment-store.ts");
  const { reconcileEnrichment } = await import("../src/enrichment.ts");
  const { loadRegistry } = await import("../src/registry.ts");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vmem-enrichment-reconcile-")));
  try {
    const home = join(root, "home"), vault = join(root, "vault"), file = join(vault, "notes", "alpha.md");
    mkdirSync(join(vault, "notes"), { recursive: true });
    const source = "---\ntype: insight\ndescription: Fixture.\ndomain: research\n---\n# Alpha\n"; writeFileSync(file, source);
    addVault(home, { id: "mine", path: vault, kind: "personal", write: "mcp" });
    const setting = { vault: "mine", changes: { enrichmentEnabled: true } }, settingsPreview = changeSettings(home, setting);
    changeSettings(home, { ...setting, confirm: true, fingerprint: settingsPreview.fingerprint });
    const spec = loadRegistry(home).vaults[0]!, hash = createHash("sha256").update(source).digest("hex");
    writeEnrichmentRecord(home, spec, { path: "notes/alpha.md", contentHash: hash, kind: "fact", producer: { skill: "fixture", version: "1", model: "test" }, createdAt: "2026-11-21T00:00:00.000Z", value: { state: "pending", token: "test-token" } }, () => {});
    expect(listEnrichmentWork(home, { vault: "mine", kind: "fact" }).items).toMatchObject([{ status: "needs-reconciliation" }]);
    expect(readEnrichment(home, { vault: "mine", path: "alpha", kind: "fact" })).toMatchObject({ status: "needs-reconciliation" });
    const request = { vault: "mine", path: "alpha", kind: "fact" as const, resolution: "not_published" as const, channel: "mcp" as const }, preview = reconcileEnrichment(home, request);
    expect(preview).toMatchObject({ applied: false, warning: expect.stringContaining("duplicate") });
    expect(() => reconcileEnrichment(home, { ...request, confirm: true, fingerprint: "bad" })).toThrow(/stale/);
    expect(reconcileEnrichment(home, { ...request, confirm: true, fingerprint: preview.fingerprint })).toMatchObject({ applied: true, ok: true });
    expect(listEnrichmentWork(home, { vault: "mine", kind: "fact" }).items).toEqual([{ path: "notes/alpha.md", contentHash: hash }]);
    writeEnrichmentRecord(home, spec, { path: "notes/alpha.md", contentHash: hash, kind: "fact", producer: { skill: "fixture", version: "1", model: "test" }, createdAt: "2026-11-21T00:00:00.000Z", value: { state: "pending", token: "another-token" } }, () => {});
    const publishedRequest = { ...request, resolution: "published" as const }, publishedPreview = reconcileEnrichment(home, publishedRequest);
    expect(() => reconcileEnrichment(home, { ...publishedRequest, confirm: true, fingerprint: preview.fingerprint })).toThrow(/stale/);
    expect(reconcileEnrichment(home, { ...publishedRequest, confirm: true, fingerprint: publishedPreview.fingerprint })).toMatchObject({ ok: true, applied: true });
    expect(listEnrichmentWork(home, { vault: "mine", kind: "fact" }).items).toEqual([]);
    for (const digit of ["a", "b"]) {
      writeEnrichmentRecord(home, spec, { path: "notes/alpha.md", contentHash: hash, kind: "fact", producer: { skill: "fixture", version: "1", model: "test" }, createdAt: "2026-11-21T00:00:00.000Z", valueDigest: digit.repeat(64), value: { state: "pending", token: digit } }, () => {});
    }
    const first = reconcileEnrichment(home, request);
    expect(first).toMatchObject({ intakeId: "a" });
    expect(reconcileEnrichment(home, { ...request, confirm: true, fingerprint: first.fingerprint })).toMatchObject({ applied: true });
    expect(listEnrichmentWork(home, { vault: "mine", kind: "fact" }).items).toMatchObject([{ status: "needs-reconciliation" }]);
    const second = reconcileEnrichment(home, request);
    expect(second).toMatchObject({ intakeId: "b" });
    expect(() => reconcileEnrichment(home, { ...request, confirm: true, fingerprint: first.fingerprint })).toThrow(/stale/);
    expect(reconcileEnrichment(home, { ...request, confirm: true, fingerprint: second.fingerprint })).toMatchObject({ applied: true });

  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("reconciliation refuses not_published when its intake ID exists in the journal", async () => {
  const { writeEnrichmentRecord } = await import("../src/enrichment-store.ts");
  const { reconcileEnrichment } = await import("../src/enrichment.ts");
  const { appendAssertions } = await import("../src/assertions.ts");
  const { loadRegistry } = await import("../src/registry.ts");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vmem-enrichment-proof-")));
  try {
    const home = join(root, "home"), vault = join(root, "vault"), file = join(vault, "notes", "alpha.md");
    mkdirSync(join(vault, "notes"), { recursive: true });
    const source = "---\ntype: insight\ndescription: Fixture.\ndomain: research\n---\n# Alpha\n"; writeFileSync(file, source);
    addVault(home, { id: "mine", path: vault, kind: "personal", write: "mcp" });
    const setting = { vault: "mine", changes: { enrichmentEnabled: true } }, p = changeSettings(home, setting);
    changeSettings(home, { ...setting, confirm: true, fingerprint: p.fingerprint });
    const spec = loadRegistry(home).vaults[0]!, hash = createHash("sha256").update(source).digest("hex"), token = "03000000-0000-4000-8000-000000000000", producer = { skill: "fixture", version: "1", model: "test" }, createdAt = "2026-11-21T00:00:00.000Z";
    writeEnrichmentRecord(home, spec, { path: "notes/alpha.md", contentHash: hash, kind: "fact", producer, createdAt, value: { state: "pending", token } }, () => {});
    const request = { vault: "mine", path: "alpha", kind: "fact" as const, resolution: "not_published" as const, channel: "mcp" as const }, preview = reconcileEnrichment(home, request);
    const receipt = appendAssertions(home, { vault: "mine", channel: "mcp", ops: [{ op: "declare", subject: "s:proof" }, { op: "assert", subject: "s:proof", relation: "state", value: "yes", kind: "state", from: "2026", to: "open", source: ["mem:fixture"] }] }, { origin: { path: "notes/alpha.md", sha256: hash, producer, createdAt, intakeId: token } });
    expect(receipt.applied).toBe(true);
    expect(() => reconcileEnrichment(home, { ...request, confirm: true, fingerprint: preview.fingerprint })).toThrow(/published to the journal/);
    expect(listEnrichmentWork(home, { vault: "mine", kind: "fact" }).items).toMatchObject([{ status: "needs-reconciliation" }]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("reconciliation refuses not_published when its proposal ID exists", async () => {
  const { writeEnrichmentRecord } = await import("../src/enrichment-store.ts");
  const { reconcileEnrichment } = await import("../src/enrichment.ts");
  const { submitProposal } = await import("../src/proposal-provider.ts");
  const { loadRegistry } = await import("../src/registry.ts");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vmem-enrichment-proposal-proof-")));
  try {
    const home = join(root, "home"), vault = join(root, "vault"), notes = join(vault, "notes"); mkdirSync(notes, { recursive: true });
    const source = "---\ntype: insight\ndescription: Fixture.\ndomain: research\ntopics: ['[[research]]']\n---\n# Alpha\n\n## Topics\n\n- [[research]]\n";
    writeFileSync(join(notes, "alpha.md"), source); writeFileSync(join(notes, "beta.md"), source); writeFileSync(join(notes, "research.md"), "---\ntype: moc\ndescription: Research.\n---\n# Research\n");
    addVault(home, { id: "mine", path: vault, kind: "personal", write: "mcp" });
    const setting = { vault: "mine", changes: { enrichmentEnabled: true } }, p = changeSettings(home, setting);
    changeSettings(home, { ...setting, confirm: true, fingerprint: p.fingerprint });
    const spec = loadRegistry(home).vaults[0]!, hash = createHash("sha256").update(source).digest("hex"), token = "04000000-0000-4000-8000-000000000000", producer = { skill: "fixture", version: "1", model: "test" }, createdAt = "2026-11-21T00:00:00.000Z";
    writeEnrichmentRecord(home, spec, { path: "notes/alpha.md", contentHash: hash, kind: "inferred-link", producer, createdAt, value: { state: "pending", token } }, () => {});
    const request = { vault: "mine", path: "alpha", kind: "inferred-link" as const, resolution: "not_published" as const, channel: "mcp" as const }, preview = reconcileEnrichment(home, request);
    const proposal = submitProposal(home, { vault: "mine", operation: { op: "infer-link", path: "alpha", target: "beta", expectedSha: hash }, agentLabel: `enrichment:${token}` }, { channel: "mcp", proposalId: token });
    expect(proposal.stored).toBe(true);
    expect(() => reconcileEnrichment(home, { ...request, confirm: true, fingerprint: preview.fingerprint })).toThrow(/proposal was published/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("work-list discards results when registry policy changes during the scan", async () => {
  const { spyOn } = await import("bun:test");
  const { VaultIndex } = await import("../src/vault-index.ts");
  const { readFileSync } = await import("node:fs");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vmem-enrichment-drift-")));
  try {
    const home = join(root, "home"), vault = join(root, "vault"), file = join(vault, "notes", "alpha.md"), configFile = join(home, "vmem.config.json");
    mkdirSync(join(vault, "notes"), { recursive: true }); writeFileSync(file, "---\ntype: insight\ndescription: Fixture.\ndomain: research\n---\n# Alpha\n");
    addVault(home, { id: "mine", path: vault, kind: "personal", write: "mcp" });
    const setting = { vault: "mine", changes: { enrichmentEnabled: true } }, p = changeSettings(home, setting);
    changeSettings(home, { ...setting, confirm: true, fingerprint: p.fingerprint });
    const original = VaultIndex.prototype.analysisSnapshot;
    const spy = spyOn(VaultIndex.prototype, "analysisSnapshot").mockImplementation(function (this: InstanceType<typeof VaultIndex>, inputs) {
      const result = original.call(this, inputs);
      const config = JSON.parse(readFileSync(configFile, "utf8")); config.denyPaths = [file]; writeFileSync(configFile, JSON.stringify(config));
      return result;
    });
    try { expect(() => listEnrichmentWork(home, { vault: "mine", kind: "summary" })).toThrow(/policy changed during the read/); }
    finally { spy.mockRestore(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("record and vector reads discard output if policy changes while reading", async () => {
  const { spyOn } = await import("bun:test");
  const fs = await import("node:fs");
  const { VaultIndex } = await import("../src/vault-index.ts");
  const { hybridSearch, similarNotes } = await import("../src/enrichment-query.ts");
  const { loadRegistry } = await import("../src/registry.ts");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vmem-enrichment-read-drift-")));
  try {
    const home = join(root, "home"), vault = join(root, "vault"), configFile = join(home, "vmem.config.json"), notes = join(vault, "notes");
    mkdirSync(notes, { recursive: true });
    const source = "---\ntype: insight\ndescription: Lantern.\ndomain: research\n---\n# Alpha\nlantern\n";
    writeFileSync(join(notes, "alpha.md"), source); writeFileSync(join(notes, "beta.md"), source.replace("Alpha", "Beta"));
    addVault(home, { id: "mine", path: vault, kind: "personal", write: "mcp" });
    const setting = { vault: "mine", changes: { enrichmentEnabled: true } }, p = changeSettings(home, setting);
    changeSettings(home, { ...setting, confirm: true, fingerprint: p.fingerprint });
    const base = { vault: "mine", contentHash: createHash("sha256").update(source).digest("hex"), producer: { skill: "fixture", version: "1", model: "test" }, createdAt: "2026-11-21T00:00:00.000Z", channel: "mcp" as const };
    intakeEnrichment(home, { ...base, path: "alpha", kind: "embedding", value: [1, 0] });
    const configText = fs.readFileSync(configFile, "utf8");
    const mutate = () => { const data = JSON.parse(configText); data.denyPaths = [join(notes, "alpha.md")]; writeFileSync(configFile, JSON.stringify(data)); };
    const config = loadRegistry(home), index = new VaultIndex(home, config.vaults[0]!, [vault], { memory: true }); index.scan();
    try {
      const original = VaultIndex.prototype.enrichmentPointers;
      const spy = spyOn(VaultIndex.prototype, "enrichmentPointers").mockImplementation(function (this: InstanceType<typeof VaultIndex>) { const result = original.call(this); mutate(); return result; });
      try { expect(() => hybridSearch(home, "mine", index, "lantern", {}, { model: "test", values: [1, 0] })).toThrow(/policy changed during the read/); }
      finally { spy.mockRestore(); }
      writeFileSync(configFile, configText);
      const spy2 = spyOn(VaultIndex.prototype, "enrichmentPointers").mockImplementation(function (this: InstanceType<typeof VaultIndex>) { const result = original.call(this); mutate(); return result; });
      try { expect(() => similarNotes(home, "mine", index, "alpha")).toThrow(/policy changed during the read/); }
      finally { spy2.mockRestore(); }
      writeFileSync(configFile, configText);
      const originalStat = fs.fstatSync; let changed = false;
      const spy3 = spyOn(fs, "fstatSync").mockImplementation(((...args: Parameters<typeof fs.fstatSync>) => {
        const result = originalStat(...args); if (!changed && Number(result.size) === Buffer.byteLength(source)) { changed = true; mutate(); } return result;
      }) as typeof fs.fstatSync);
      try { expect(() => readEnrichment(home, { vault: "mine", path: "alpha", kind: "embedding" })).toThrow(/policy changed during the read/); }
      finally { spy3.mockRestore(); }
    } finally { index.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("direct vector queries reject an index from a replaced vault root", async () => {
  const { renameSync } = await import("node:fs");
  const { VaultIndex } = await import("../src/vault-index.ts");
  const { hybridSearch, similarNotes } = await import("../src/enrichment-query.ts");
  const { loadRegistry } = await import("../src/registry.ts");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vmem-enrichment-root-drift-")));
  try {
    const home = join(root, "home"), vault = join(root, "vault"); mkdirSync(join(vault, "notes"), { recursive: true });
    writeFileSync(join(vault, "notes", "alpha.md"), "---\ntype: insight\ndescription: Old.\ndomain: research\n---\n# Old\nlantern\n");
    addVault(home, { id: "mine", path: vault, kind: "personal", write: "mcp" });
    const setting = { vault: "mine", changes: { enrichmentEnabled: true } }, p = changeSettings(home, setting);
    changeSettings(home, { ...setting, confirm: true, fingerprint: p.fingerprint });
    const config = loadRegistry(home), index = new VaultIndex(home, config.vaults[0]!, [vault], { memory: true }); index.scan();
    try {
      renameSync(vault, join(root, "old-vault")); mkdirSync(join(vault, "notes"), { recursive: true });
      expect(() => hybridSearch(home, "mine", index, "lantern", {}, { model: "test", values: [1, 0] })).toThrow(/index is unscanned or belongs to another vault/);
      expect(() => similarNotes(home, "mine", index, "alpha")).toThrow(/index is unscanned or belongs to another vault/);
      const replacement = new VaultIndex(home, config.vaults[0]!, [vault], { memory: true });
      try { expect(() => hybridSearch(home, "mine", replacement, "lantern", {}, { model: "test", values: [1, 0] })).toThrow(/index is unscanned/); }
      finally { replacement.close(); }
    } finally { index.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});


test("hybrid fallback excludes a note denied after it was indexed", async () => {
  const { VaultIndex } = await import("../src/vault-index.ts");
  const { hybridSearch } = await import("../src/enrichment-query.ts");
  const { loadRegistry } = await import("../src/registry.ts");
  const { readFileSync } = await import("node:fs");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vmem-enrichment-denied-")));
  try {
    const home = join(root, "home"), vault = join(root, "vault"), file = join(vault, "notes", "alpha.md");
    mkdirSync(join(vault, "notes"), { recursive: true }); writeFileSync(file, "---\ntype: insight\ndescription: Fixture.\ndomain: research\n---\n# Alpha\nuniquelantern\n");
    addVault(home, { id: "mine", path: vault, kind: "personal", write: "mcp" });
    const setting = { vault: "mine", changes: { enrichmentEnabled: true } }, p = changeSettings(home, setting);
    changeSettings(home, { ...setting, confirm: true, fingerprint: p.fingerprint });
    const config = loadRegistry(home), index = new VaultIndex(home, config.vaults[0]!, [vault], { memory: true }); index.scan();
    try {
      const configFile = join(home, "vmem.config.json"), changed = JSON.parse(readFileSync(configFile, "utf8")); changed.denyPaths = [file]; writeFileSync(configFile, JSON.stringify(changed));
      index.scan(false, { denyPaths: [file] });
      expect(index.search("uniquelantern")).toHaveLength(1);
      expect(hybridSearch(home, "mine", index, "uniquelantern", {}, { model: "test", values: [1] })).toEqual([]);
    } finally { index.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const withRegistry of [false, true]) {
  test(`vault-relative assertion and enrichment evidence verifies ${withRegistry ? "with" : "without"} a project registry`, async () => {
    const { appendAssertions, readJournal } = await import("../src/assertions.ts");
    const { symlinkSync } = await import("node:fs");
    const root = realpathSync(mkdtempSync(join(tmpdir(), "vmem-vault-evidence-")));
    try {
      const home = join(root, "home"), vault = join(root, "vault"), notes = join(vault, "notes");
      mkdirSync(notes, { recursive: true });
      const note = "# Alpha\n\nA unique synthetic quote.\n";
      writeFileSync(join(notes, "alpha.md"), note);
      const registry = join(root, "registry.yaml");
      if (withRegistry) {
        writeFileSync(join(root, "workspace.config.yaml"), "{}");
        writeFileSync(registry, "projects: []\n");
      }
      addVault(home, { id: "mine", path: vault, kind: "personal", write: "mcp", enrichment: { enabled: true }, ...(withRegistry ? { registry } : {}) });
      const sha256 = createHash("sha256").update(note).digest("hex");
      const evidence = { source: "vault:mine/alpha", quote: "A unique synthetic quote.", sha256 };
      const fact = (subject: string, source = evidence) => ({
        op: "assert", subject, relation: "status", value: "active", kind: "state", from: "2026", to: "open", evidence: [source],
      });
      const invalid = appendAssertions(home, { vault: "mine", ops: [
        { op: "declare", subject: "s:invalid" }, fact("s:invalid", { ...evidence, sha256: "0".repeat(64) }),
      ] });
      expect(invalid).toMatchObject({ applied: false, issues: [expect.objectContaining({ code: "EVIDENCE", message: expect.stringContaining("sha_mismatch") })] });
      symlinkSync(join(notes, "alpha.md"), join(notes, "linked.md"));
      expect(appendAssertions(home, { vault: "mine", ops: [
        { op: "declare", subject: "s:linked" }, fact("s:linked", { ...evidence, source: "vault:mine/linked" }),
      ] })).toMatchObject({ applied: false, issues: [expect.objectContaining({
        code: "EVIDENCE", message: expect.stringMatching(/linked or changed; cite a regular flat note/),
      })] });
      expect(appendAssertions(home, { vault: "mine", ops: [{ op: "declare", subject: "s:direct" }, fact("s:direct")] })).toMatchObject({ ok: true, applied: true });
      expect(intakeEnrichment(home, {
        vault: "mine", path: "alpha", contentHash: sha256, kind: "fact", producer: { skill: "fixture", version: "1", model: "test" },
        createdAt: "2026-12-06T00:00:00.000Z", channel: "mcp",
        value: [{ op: "declare", subject: "s:intake" }, fact("s:intake")],
      })).toMatchObject({ ok: true, applied: true });
      if (withRegistry) {
        expect(appendAssertions(home, { vault: "mine", ops: [
          { op: "declare", subject: "s:workspace" }, fact("s:workspace", { ...evidence, source: "work/vault/notes/alpha.md" }),
        ] })).toMatchObject({ ok: true, applied: true });
      }
      const journal = readJournal(vault).segments.flatMap(segment => segment.entries);
      const sources = journal.flatMap(entry => entry.payload?.evidence ?? []);
      expect(sources).toEqual([
        { ...evidence, status: "verified" }, { ...evidence, status: "verified" },
        ...(withRegistry ? [{ ...evidence, source: "vault/notes/alpha.md", status: "verified" }] : []),
      ]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}
