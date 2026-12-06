import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addVault, changeSettings, loadRegistry } from "../src/registry.ts";
import { readEnrichmentStore, writeEnrichmentRecord, type EnrichmentRecord } from "../src/enrichment-store.ts";

test("sidecar binds vectors to one vault, model and dimension", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vmem-enrichment-store-")));
  try {
    const home = join(root, "home"), path = join(root, "vault");
    mkdirSync(join(path, "notes"), { recursive: true });
    addVault(home, { id: "mine", path, kind: "personal", write: "mcp" });
    const request = { vault: "mine", changes: { enrichmentEnabled: true } }, preview = changeSettings(home, request);
    changeSettings(home, { ...request, confirm: true, fingerprint: preview.fingerprint });
    const config = loadRegistry(home), vault = config.vaults[0]!;
    const record: EnrichmentRecord = { path: "notes/example.md", contentHash: "a".repeat(64), kind: "embedding", producer: { skill: "fixture", version: "1", model: "sample" }, createdAt: "2026-11-21T00:00:00.000Z", value: [1, 2] };
    expect(readEnrichmentStore(home, vault, config.vaults, []).records).toEqual([]);
    expect(writeEnrichmentRecord(home, vault, record, () => {})).toMatchObject({ applied: true, issues: [] });
    expect(readEnrichmentStore(home, vault, config.vaults, []).records).toEqual([record]);
    expect(readEnrichmentStore(home, vault, config.vaults, []).model).toBe("sample");
    expect(() => writeEnrichmentRecord(home, vault, { ...record, contentHash: "b".repeat(64) }, () => { throw new Error("source is stale"); })).toThrow("source is stale");
    expect(readEnrichmentStore(home, vault, config.vaults, []).records).toEqual([record]);
    expect(() => writeEnrichmentRecord(home, vault, { ...record, producer: { ...record.producer, model: "other" } }, () => {})).toThrow(/model or dimension/);
    expect(() => writeEnrichmentRecord(home, vault, { ...record, value: [1] }, () => {})).toThrow(/model or dimension/);
    expect(() => writeEnrichmentRecord(home, vault, { ...record, value: [0, 0] }, () => {})).toThrow(/invalid/);
    chmodSync(join(home, "enrichment"), 0o755);
    expect(() => readEnrichmentStore(home, vault, config.vaults, [])).toThrow(/not private/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("re-intake replaces stale vectors and text without growing records", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vmem-enrichment-replace-")));
  try {
    const home = join(root, "home"), path = join(root, "vault"); mkdirSync(join(path, "notes"), { recursive: true });
    addVault(home, { id: "mine", path, kind: "personal", write: "mcp" });
    const settings = { vault: "mine", changes: { enrichmentEnabled: true } }, preview = changeSettings(home, settings);
    changeSettings(home, { ...settings, confirm: true, fingerprint: preview.fingerprint });
    const config = loadRegistry(home), vault = config.vaults[0]!;
    const common = { path: "notes/example.md", contentHash: "a".repeat(64), producer: { skill: "fixture", version: "1", model: "sample" }, createdAt: "2026-11-21T00:00:00.000Z" };
    for (const kind of ["embedding", "summary", "community-label"] as const) {
      const record: EnrichmentRecord = { ...common, kind, value: kind === "embedding" ? [0.1, 0.2] : "first" };
      writeEnrichmentRecord(home, vault, record, () => {});
      writeEnrichmentRecord(home, vault, { ...record, contentHash: "b".repeat(64), value: kind === "embedding" ? [0.3, 0.4] : "second" }, () => {});
    }
    const store = readEnrichmentStore(home, vault, config.vaults, []);
    expect(store.records).toHaveLength(3);
    expect(store.records.every(r => r.contentHash === "b".repeat(64))).toBe(true);
    const vector = store.records.find(r => r.kind === "embedding")!.value as number[];
    expect(vector).toEqual([Math.fround(0.3), Math.fround(0.4)]);
    expect(() => writeEnrichmentRecord(home, vault, { ...common, kind: "embedding", value: [1e100, 1] }, () => {})).toThrow(/overflows Float32/);
    expect(() => writeEnrichmentRecord(home, vault, { ...common, kind: "embedding", value: [1e-100, 1e-100] }, () => {})).toThrow(/becomes zero/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("bounded sidecar capacity accommodates 10000 worst-case 1536-dimensional records", async () => {
  const { MAX_ENRICHMENT_STORE_BYTES, MAX_ENRICHMENT_RECORDS } = await import("../src/enrichment-store.ts");
  const record = { path: `notes/${'"'.repeat(1015)}.md`, contentHash: "a".repeat(64), kind: "embedding", producer: { skill: '"'.repeat(128), version: '"'.repeat(128), model: '"'.repeat(256) }, createdAt: "2026-11-21T00:00:00.000Z", value: { encoding: "float32le", data: "A".repeat(8192) } };
  const worstRecordBytes = Buffer.byteLength(JSON.stringify(record)) + 1;
  expect(MAX_ENRICHMENT_RECORDS).toBeGreaterThanOrEqual(10000);
  expect(worstRecordBytes * 10000 + 1024).toBeLessThan(MAX_ENRICHMENT_STORE_BYTES);
});

test("oversize sidecar is refused before reading its payload", async () => {
  const fs = await import("node:fs");
  const { spyOn } = await import("bun:test");
  const { MAX_ENRICHMENT_STORE_BYTES } = await import("../src/enrichment-store.ts");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vmem-enrichment-budget-")));
  try {
    const home = join(root, "home"), vaultPath = join(root, "vault"); mkdirSync(join(vaultPath, "notes"), { recursive: true });
    addVault(home, { id: "mine", path: vaultPath, kind: "personal", write: "mcp" });
    const settings = { vault: "mine", changes: { enrichmentEnabled: true } }, preview = changeSettings(home, settings);
    changeSettings(home, { ...settings, confirm: true, fingerprint: preview.fingerprint });
    const config = loadRegistry(home), vault = config.vaults[0]!;
    const { binding } = readEnrichmentStore(home, vault, config.vaults, []);
    const file = join(home, "enrichment", `${binding}.json`);
    mkdirSync(join(home, "enrichment"), { mode: 0o700 });
    fs.writeFileSync(file, "", { mode: 0o600 });
    fs.truncateSync(file, MAX_ENRICHMENT_STORE_BYTES + 1);
    let reads = 0; const original = fs.readSync;
    const spy = spyOn(fs, "readSync").mockImplementation(((...args: Parameters<typeof fs.readSync>) => { if (fs.fstatSync(args[0]).size > MAX_ENRICHMENT_STORE_BYTES) reads++; return original(...args); }) as typeof fs.readSync);
    try { expect(() => readEnrichmentStore(home, vault, config.vaults, [])).toThrow(/exceeds its byte limit/); expect(reads).toBe(0); }
    finally { spy.mockRestore(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("prune frees a full sidecar while retaining pending and current replay records", async () => {
  const { existsSync, writeFileSync } = await import("node:fs");
  const { run } = await import("../src/cli.ts");
  const { MAX_ENRICHMENT_RECORDS } = await import("../src/enrichment-store.ts");
  const { sha256 } = await import("../src/writer.ts");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vmem-enrichment-prune-")));
  try {
    const home = join(root, "home"), path = join(root, "vault"), notes = join(path, "notes");
    mkdirSync(notes, { recursive: true });
    const note = "# Synthetic note\n";
    writeFileSync(join(notes, "current.md"), note);
    addVault(home, { id: "mine", path, kind: "personal", write: "mcp", enrichment: { enabled: true } });
    const config = loadRegistry(home), vault = config.vaults[0]!, env = { VMEM_HOME: home };
    const { binding } = readEnrichmentStore(home, vault, config.vaults, []);
    const common = { contentHash: sha256(note), producer: { skill: "fixture", version: "1", model: "test" }, createdAt: "2026-11-21T00:00:00.000Z" };
    const current = { ...common, path: "notes/current.md", kind: "fact", valueDigest: "a".repeat(64), value: { state: "complete", token: "current" } } as const;
    const pending = { ...current, path: "notes/missing.md", value: { state: "pending", token: "pending" } } as const;
    const stale = { ...current, contentHash: "b".repeat(64) };
    const released = { ...current, valueDigest: "c".repeat(64), value: { state: "released", token: "released" } };
    const deleted = Array.from({ length: MAX_ENRICHMENT_RECORDS - 4 }, (_, i) => ({
      ...current, path: "notes/deleted.md", valueDigest: i.toString(16).padStart(64, "0"),
    }));
    mkdirSync(join(home, "enrichment"), { mode: 0o700 });
    const legacy = join(home, "enrichment", binding + ".json");
    writeFileSync(legacy, JSON.stringify({ schemaVersion: 1, binding, records: [current, pending, stale, released, ...deleted] }), { mode: 0o600 });
    const intake: EnrichmentRecord = { ...common, path: "notes/current.md", kind: "summary", value: "fresh" };
    expect(() => writeEnrichmentRecord(home, vault, intake, () => {})).toThrow("run vmem enrichment prune mine");
    const status = JSON.parse(run(["status", "--json"], env).text).vaults[0].enrichmentUsage;
    expect(status).toMatchObject({ records: MAX_ENRICHMENT_RECORDS, maxRecords: MAX_ENRICHMENT_RECORDS, maxBytes: 128 * 1024 * 1024 });
    expect(status.liveBytes).toBeGreaterThan(0);
    const args = ["enrichment", "prune", "mine", "--json"];
    const preview = JSON.parse(run(args, env).text);
    expect(preview).toMatchObject({ applied: false, before: { records: MAX_ENRICHMENT_RECORDS }, after: { records: 2 },
      removed: { missing: deleted.length, superseded: 1, released: 1 } });
    expect(existsSync(legacy)).toBe(true);
    writeFileSync(join(notes, "deleted.md"), note);
    expect(() => run([...args, "--confirm", "--fingerprint", preview.fingerprint], env)).toThrow("fingerprint is stale");
    rmSync(join(notes, "deleted.md"));
    const result = JSON.parse(run([...args, "--confirm", "--fingerprint", preview.fingerprint, "--expected-root", path], env).text);
    expect(result.applied).toBe(true);
    expect(result.after.liveBytes).toBeLessThan(result.before.liveBytes);
    expect(readEnrichmentStore(home, vault, config.vaults, []).records).toEqual([current, pending]);
    expect(writeEnrichmentRecord(home, vault, intake, () => {}).applied).toBe(true);
    writeEnrichmentRecord(home, vault, released, () => {});
    const again = JSON.parse(run(args, env).text);
    expect(again.removed.released).toBe(1);
    expect(JSON.parse(run([...args, "--confirm", "--fingerprint", again.fingerprint], env).text).applied).toBe(true);
    expect(readEnrichmentStore(home, vault, config.vaults, []).records).toEqual([current, pending, intake]);
    writeEnrichmentRecord(home, vault, { ...intake, value: "next" }, () => {});
    expect(readEnrichmentStore(home, vault, config.vaults, []).records).toEqual([current, pending, { ...intake, value: "next" }]);

  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("prune names the missing confirmation flag and reports a confirmed no-op", async () => {
  const { run } = await import("../src/cli.ts");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vmem-prune-noop-")));
  try {
    const home = join(root, "home"), path = join(root, "vault");
    mkdirSync(join(path, "notes"), { recursive: true });
    addVault(home, { id: "mine", path, kind: "personal", write: "mcp", enrichment: { enabled: true } });
    const args = ["enrichment", "prune", "mine", "--json"], env = { VMEM_HOME: home };
    const preview = JSON.parse(run(args, env).text);
    expect(preview.applied).toBe(false);
    expect(() => run([...args, "--fingerprint", preview.fingerprint], env)).toThrow("--fingerprint requires --confirm");
    expect(() => run([...args, "--confirm"], env)).toThrow("--confirm requires --fingerprint");
    expect(JSON.parse(run([...args, "--confirm", "--fingerprint", preview.fingerprint], env).text))
      .toMatchObject({ applied: true, removed: { missing: 0, superseded: 0, released: 0 } });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("status reports the class and cause of an enrichment usage read failure", async () => {
  const { writeFileSync } = await import("node:fs");
  const { run } = await import("../src/cli.ts");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vmem-usage-error-")));
  try {
    const home = join(root, "home"), path = join(root, "vault"), dir = join(home, "enrichment");
    mkdirSync(join(path, "notes"), { recursive: true });
    const vault = addVault(home, { id: "mine", path, kind: "personal", write: "mcp", enrichment: { enabled: true } });
    const { binding } = readEnrichmentStore(home, vault, [vault], []);
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, binding + ".base"), "{", { mode: 0o600 });
    const env = { VMEM_HOME: home };
    expect(JSON.parse(run(["status", "--json"], env).text).vaults[0].enrichmentUsage)
      .toEqual({ issue: { code: "STORE_VALIDATION", message: "enrichment: sidecar is not valid JSON; inspect the local enrichment store" } });
    expect(run(["status"], env).text).toContain("STORE_VALIDATION");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
