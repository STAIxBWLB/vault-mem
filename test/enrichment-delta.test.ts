import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { intakeEnrichment } from "../src/enrichment.ts";
import { hybridSearch, similarNotes } from "../src/enrichment-query.ts";
import { enrichmentStoreStamp, readEnrichmentStore, writeEnrichmentRecord, type EnrichmentRecord } from "../src/enrichment-store.ts";
import { addVault, changeSettings, loadRegistry } from "../src/registry.ts";
import { VaultIndex } from "../src/vault-index.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest();
const producer = { skill: "fixture", version: "1", model: "test" };
const createdAt = "2026-11-21T00:00:00.000Z";

function fixture(existingVault?: string) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "vmem-enrichment-delta-")));
  roots.push(root);
  const home = join(root, "home"), path = existingVault ?? join(root, "vault");
  fs.mkdirSync(join(path, "notes"), { recursive: true });
  addVault(home, { id: "mine", path, kind: "personal", write: "mcp" });
  const request = { vault: "mine", changes: { enrichmentEnabled: true } };
  const preview = changeSettings(home, request);
  changeSettings(home, { ...request, confirm: true, fingerprint: preview.fingerprint });
  const { vaults } = loadRegistry(home), vault = vaults[0]!;
  const read = () => readEnrichmentStore(home, vault, vaults, []);
  const { binding } = read(), dir = join(home, "enrichment");
  fs.mkdirSync(dir, { mode: 0o700 });
  const delta = join(dir, `${binding}.delta`), base = join(dir, `${binding}.base`), legacy = join(dir, `${binding}.json`);
  return { home, vault, vaults, read, binding, delta, base, legacy };
}

function record(stem: string, contentHash: string, vector: number[]): EnrichmentRecord {
  return { path: `notes/${stem}.md`, contentHash, kind: "embedding", producer, createdAt, value: vector };
}
function encoded(item: EnrichmentRecord): EnrichmentRecord {
  const vector = item.value as number[], bytes = Buffer.alloc(vector.length * 4);
  vector.forEach((value, index) => bytes.writeFloatLE(value, index * 4));
  return { ...item, value: { encoding: "float32le", data: bytes.toString("base64") } };
}
function writeLegacy(f: ReturnType<typeof fixture>, items: EnrichmentRecord[], dimension: number): void {
  fs.writeFileSync(f.legacy, JSON.stringify({
    schemaVersion: 1, binding: f.binding, model: producer.model, dimension, records: items.map(encoded),
  }), { mode: 0o600 });
}
function note(f: ReturnType<typeof fixture>, name: string, text: string, vector: number[]): EnrichmentRecord {
  const source = `---\ntype: insight\ndescription: Fixture.\ndomain: research\n---\n# ${name}\n\n${text}\n`;
  fs.writeFileSync(join(f.vault.path, "notes", `${name}.md`), source);
  return record(name, sha(source).toString("hex"), vector);
}
function frame(binding: string, sequence: number, item: EnrichmentRecord, tombstones: string[] = []): Buffer {
  const vector = item.kind === "embedding";
  const payload = Buffer.from(JSON.stringify({
    binding, sequence, record: vector ? encoded(item) : item,
    dimension: vector ? (item.value as number[]).length : undefined, tombstones,
  }));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(payload.length);
  return Buffer.concat([length, sha(payload), payload]);
}

test("10,000-vector v1 sidecar is moved without rewriting and one intake writes less than 64 KiB", () => {
  const f = fixture(), vector = Array.from({ length: 64 }, (_, index) => index + 1);
  const seed = Array.from({ length: 10_000 }, (_, index) => record(`seed-${index}`, "a".repeat(64), vector));
  const current = note(f, "alpha", "sample", vector);
  seed[0] = { ...current, contentHash: "a".repeat(64) };
  writeLegacy(f, seed, vector.length);
  const legacy = fs.statSync(f.legacy);
  const before = enrichmentStoreStamp(f.home, f.vault, f.vaults, []);
  expect(intakeEnrichment(f.home, { ...current, vault: f.vault.id, channel: "mcp" })).toMatchObject({ ok: true, applied: true });
  expect(fs.existsSync(f.legacy)).toBe(false);
  expect(fs.statSync(f.base)).toMatchObject({ ino: legacy.ino, size: legacy.size, mtimeMs: legacy.mtimeMs });
  expect(fs.statSync(f.delta).size).toBeLessThan(64 * 1024);
  expect(fs.statSync(f.delta).size).toBeGreaterThan(36);
  expect(enrichmentStoreStamp(f.home, f.vault, f.vaults, [])).not.toBe(before);
  const { records } = f.read();
  expect(records).toHaveLength(10_000);
  expect(records.filter(item => item.path === current.path)).toEqual([current]);
});

test.each(["torn", "bad checksum"] as const)("a %s delta tail is ignored and the next intake repairs it", (damage) => {
  const f = fixture();
  const a = record("a", "a".repeat(64), [1, 0]), b = record("b", "b".repeat(64), [0, 1]);
  writeEnrichmentRecord(f.home, f.vault, a, () => {});
  const good = fs.readFileSync(f.delta), tail = frame(f.binding, 2, b);
  if (damage === "bad checksum") tail[4] = tail[4]! ^ 1;
  fs.appendFileSync(f.delta, damage === "torn" ? tail.subarray(0, -1) : tail);
  expect(f.read().records).toEqual([a]);
  expect(writeEnrichmentRecord(f.home, f.vault, b, () => {}).issues).toEqual([]);
  expect(fs.statSync(f.delta).size).toBe(good.length + tail.length);
  expect(f.read().records).toEqual([a, b]);
});

test("compaction interrupted after publishing its base preserves results and skips checkpointed frames", () => {
  const f = fixture();
  const a = note(f, "alpha", "lantern", [1, 0]), b = note(f, "beta", "moon", [0.8, 0.2]);
  const c = note(f, "gamma", "cloud", [0.4, 0.6]);
  const stale = { ...a, contentHash: "a".repeat(64) };
  writeLegacy(f, [a, b], 2);
  fs.renameSync(f.legacy, f.base);
  const history = Array.from({ length: 4095 }, (_, index) => frame(f.binding, index + 1, stale, [index ? stale.contentHash : a.contentHash]));
  fs.writeFileSync(f.delta, Buffer.concat(history), { mode: 0o600 });
  const rebuilt = fixture(f.vault.path);
  writeLegacy(rebuilt, [b, a], 2);
  const index = new VaultIndex(f.home, f.vault, [f.vault.path], { memory: true });
  try {
    index.scan();
    const query = (home: string) => ({
      hybrid: hybridSearch(home, f.vault.id, index, "lantern", {}, { model: producer.model, values: [1, 0] }),
      similar: similarNotes(home, f.vault.id, index, "alpha"),
    });
    const expected = query(rebuilt.home);
    expect(expected.similar.map(hit => hit.path)).toEqual(["beta.md"]);
    const truncate = fs.ftruncateSync;
    const interruption = spyOn(fs, "ftruncateSync").mockImplementation((fd, length) => {
      if (length === 0) throw new Error("synthetic interruption after base rename");
      truncate(fd, length);
    });
    try {
      const result = writeEnrichmentRecord(f.home, f.vault, a, () => {});
      expect(result.applied).toBe(true);
      expect(result.issues).toEqual([expect.stringContaining("published but finalization failed")]);
    } finally { interruption.mockRestore(); }
    expect(fs.statSync(f.delta).size).toBeGreaterThan(0);
    expect(JSON.parse(fs.readFileSync(f.base, "utf8")).checkpoint).toBe(4096);
    expect(f.read().records).toHaveLength(2);
    expect(query(f.home)).toEqual(expected);
    // Simulate a torn truncation that retains only the first checkpointed frame.
    fs.truncateSync(f.delta, history[0]!.length);
    expect(query(f.home)).toEqual(expected);
    expect(writeEnrichmentRecord(f.home, f.vault, c, () => {}).issues).toEqual([]);
    expect(fs.statSync(f.delta).size).toBe(frame(f.binding, 4097, c).length);
    writeLegacy(rebuilt, [b, a, c], 2);
    expect(query(f.home)).toEqual(query(rebuilt.home));
  } finally { index.close(); }
});

test("the byte threshold compacts a delta before 4,096 frames", () => {
  const f = fixture(), maximum = 16 * 1024 * 1024;
  const current: EnrichmentRecord = { ...record("alpha", "a".repeat(64), [1]), kind: "summary", value: "x".repeat(8192) };
  const history: Buffer[] = [];
  let bytes = 0;
  for (let sequence = 1; ; sequence++) {
    const data = frame(f.binding, sequence, current, sequence === 1 ? [] : [current.contentHash]);
    if (bytes + data.length > maximum) break;
    history.push(data);
    bytes += data.length;
  }
  expect(history.length).toBeLessThan(4096);
  fs.writeFileSync(f.delta, Buffer.concat(history), { mode: 0o600 });
  const updated = { ...current, contentHash: "b".repeat(64) };
  expect(writeEnrichmentRecord(f.home, f.vault, updated, () => {}).issues).toEqual([]);
  expect(JSON.parse(fs.readFileSync(f.base, "utf8")).checkpoint).toBe(history.length);
  expect(fs.statSync(f.delta).size).toBeLessThan(64 * 1024);
  expect(f.read().records).toEqual([updated]);
});

test.each([false, true])("coexisting legacy writes are refused with base present=%s", (hasBase) => {
  const f = fixture(), current = record("alpha", "a".repeat(64), [1, 0]);
  if (hasBase) writeLegacy(f, [current], 2);
  writeEnrichmentRecord(f.home, f.vault, current, () => {});
  expect(fs.existsSync(f.base)).toBe(hasBase);
  const before = fs.readFileSync(f.delta);
  writeLegacy(f, [record("beta", "b".repeat(64), [0, 1])], 2);
  const legacy = fs.readFileSync(f.legacy);
  const refusal = /legacy and segmented sidecars coexist; stop older vmem installs, upgrade them, and inspect both stores/;
  expect(f.read).toThrow(refusal);
  expect(() => enrichmentStoreStamp(f.home, f.vault, f.vaults, [])).toThrow(refusal);
  expect(() => writeEnrichmentRecord(f.home, f.vault, current, () => {})).toThrow(refusal);
  expect(fs.readFileSync(f.delta)).toEqual(before);
  expect(fs.readFileSync(f.legacy)).toEqual(legacy);
});

test.each(["binding", "sequence", "dimension"] as const)("a checksummed delta with invalid %s refuses reads and preserves the entire delta", (field) => {
  const f = fixture(), a = record("alpha", "a".repeat(64), [1, 0]);
  writeEnrichmentRecord(f.home, f.vault, a, () => {});
  const invalid = field === "dimension" ? { ...a, value: [1] } : a;
  fs.appendFileSync(f.delta, frame(field === "binding" ? "0".repeat(64) : f.binding, field === "sequence" ? 3 : 2, invalid));
  fs.appendFileSync(f.delta, frame(f.binding, 3, a));
  const before = fs.readFileSync(f.delta);
  const refusal = /checksummed delta frame.*inspect the local enrichment store/;
  expect(f.read).toThrow(refusal);
  expect(() => writeEnrichmentRecord(f.home, f.vault, a, () => {})).toThrow(refusal);
  expect(fs.readFileSync(f.delta)).toEqual(before);
});
