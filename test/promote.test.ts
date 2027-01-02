import { afterEach, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { PassThrough } from "node:stream";
// Test-only: the fixture authors entries through agent-mem's own store; src/ reaches the root only via the seam.
import { appendAlias, appendLifecycle, CaptureStore, createStandalonePolicy, MemoryStore, migrate, migrateShards, openShardStore, recordVaultLink, shardDir } from "@staix/agent-mem";
import { addVault } from "../src/registry.ts";
import { consoleCandidates, draftNote, promoteFromAmem, listPromotionCandidates, type SeamFactory } from "../src/promote.ts";
import { allProjectCandidates, openAmem } from "../src/amem/seam.ts";
import { formatLogEvent } from "../src/log-format.ts";
import { readLog } from "../src/vault-log.ts";
import { runAsync } from "../src/cli.ts";
import { serveMcp } from "../src/mcp.ts";
import { createVaultMcp } from "../src/mcp-vault.ts";
import { parseFrontmatter } from "../src/frontmatter.ts";
import { CONFIG_FILE, type CanonTableSpec } from "../src/config.ts";
import { renderCandidates, renderPromote } from "../src/write-output.ts";
import { createPromoteSnapshot } from "../src/ui/snapshot-cache.ts";
import { PLAIN } from "../src/text-output.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const project = "github.com/synthetic/promo-lab";
const lesson = { op: "note" as const, project, scope: "project" as const, tier: "long" as const, kind: "decision" as const, peer: "person", title: "Prefer explicit generation witnesses", text: "Explicit generation witnesses keep immutable identity stable across rebuilds.", about: ["path:src/storage.ts"], source: "person" as const };
async function fixture(options: { generation?: boolean; sharded?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vmem-promote-"))); roots.push(root);
  const memoryDir = join(root, "memory"), home = join(root, "state"), vault = join(root, "vault");
  mkdirSync(join(vault, "notes"), { recursive: true });
  writeFileSync(join(vault, "notes", "storage.md"), "---\ntype: moc\ndescription: Synthetic storage directory.\n---\n# Storage\n");
  addVault(home, { id: "mine", path: vault, kind: "personal", write: "mcp" });
  const store = new MemoryStore({ memoryDir, deferPromotions: true });
  const id = store.note(lesson), other = store.note({ ...lesson, title: "Second durable lesson", text: "Second durable lesson text that stays a candidate." });
  const status = store.note({ ...lesson, title: "Task status", text: "Task #12 completed after CI passed." });
  const pending = store.note({ ...lesson, tier: "short", title: "Pending lesson", text: "A synthetic lesson that has not reached the long tier." });
  store.close();
  if (options.generation !== false) await migrate({ memoryDir, mode: "apply", generation: "b".repeat(32), authorizedPerson: true, tty: true });
  if (options.sharded) await migrateShards({ memoryDir, mode: "apply", authorizedPerson: true, tty: true });
  const env = { AMEM_HOME: memoryDir, VMEM_HOME: home, CLAUDECODE: "1" };
  const meta = { type: "decision", domain: "research", topics: ["storage"], stem: "explicit-generation-witnesses" };
  return { root, memoryDir, home, vault, id, other, status, pending, env, meta, run: (args: string[]) => runAsync(args, env) };
}

function configureCanonTables(home: string, tables: CanonTableSpec[] | undefined) {
  const file = join(home, CONFIG_FILE), config = JSON.parse(readFileSync(file, "utf8"));
  config.version = 4;
  if (tables === undefined) delete config.vaults[0].canonTables;
  else config.vaults[0].canonTables = tables;
  writeFileSync(file, JSON.stringify(config));
}
const canonTable = (rows: string[]) => `---\ntype: moc\ndescription: Synthetic canonical entity directory.\n---\n# Canonical directory\n\n| Key | Detail |\n| --- | --- |\n${rows.join("\n")}\n`;

test("#167 AC1/AC3/AC5 canonical acronym and person rows add advisory choices without changing confirmation", async () => {
  const f = await fixture(), now = new Date(2026, 0, 2, 1), options = { env: f.env, project, now };
  writeFileSync(join(f.vault, "notes/glossary.md"), canonTable(["| **ACME (Acme Labs)** | Synthetic organization. |"]));
  writeFileSync(join(f.vault, "notes/people.md"), canonTable(["| `Mira North` / Mira N | Synthetic researcher. |"]));
  const request = { vault: "mine", id: f.id, ...f.meta, title: "ACME navigation", body: "# ACME navigation\n\nAcme Labs works with mira north.\n\n## Topics\n\n- [[storage]]\n" };
  const baseline = await promoteFromAmem(f.home, request, options);
  configureCanonTables(f.home, [{ path: "notes/glossary.md" }, { path: "notes/people.md" }]);
  const preview = await promoteFromAmem(f.home, request, options);
  expect(preview).toMatchObject({ ok: true, preview: true, applied: false });
  expect(preview.canonRowMatches).toEqual([
    expect.objectContaining({ path: "notes/people.md", key: "Mira North", row: "| `Mira North` / Mira N | Synthetic researcher. |" }),
    expect.objectContaining({ path: "notes/glossary.md", key: "Acme Labs", row: "| **ACME (Acme Labs)** | Synthetic organization. |" }),
  ]);
  expect(preview.choices).toEqual(["create", "link-existing notes/people.md", "link-existing notes/glossary.md"]);
  expect(preview.fingerprint).toBe(baseline.fingerprint);
  expect(renderPromote(preview, PLAIN, { argv: ["promote-from-amem", "mine", f.id], positional: ["mine", f.id] })).toContain("Canonical rows");
  configureCanonTables(f.home, undefined);
  expect((await promoteFromAmem(f.home, request, options)).fingerprint).toBe(baseline.fingerprint);
  configureCanonTables(f.home, [{ path: "notes/glossary.md" }, { path: "notes/people.md" }]);
  const confirmed = await promoteFromAmem(f.home, { ...request, confirm: true, fingerprint: baseline.fingerprint }, options);
  expect(confirmed).toMatchObject({ ok: true, applied: true, canonRowMatches: preview.canonRowMatches });
  expect(readFileSync(join(f.vault, preview.path!), "utf8")).toBe(preview.text!);
}, 30_000);

test("#167 AC2 absent canonTables preserves the baseline JSON and text golden", async () => {
  const f = await fixture(), preview = await promoteFromAmem(f.home, { vault: "mine", id: f.id, ...f.meta }, { env: f.env, project, now: new Date(2026, 0, 2, 1) });
  const normalized = JSON.parse(JSON.stringify(preview).replaceAll(f.id, "entry-id").replace(preview.fingerprint!, "fingerprint"));
  const text = ["---", '"title": "Prefer explicit generation witnesses"', '"description": "Explicit generation witnesses keep immutable identity stable across rebuilds."', '"type": "decision"', '"domain": "research"', '"topics": ["[[storage]]"]', '"promoted_from": "mem:entry-id"', '"promoted_at": "2026-01-02"', '"updated": "2026-01-02"', '"created": "2026-01-02"', "---", "# Prefer explicit generation witnesses", "", "Explicit generation witnesses keep immutable identity stable across rebuilds.", "", "## Relevant Notes", "", "- path:src/storage.ts", "", "## Topics", "", "- [[storage]]", ""].join("\n");
  expect(JSON.stringify(normalized)).toBe(JSON.stringify({ ok: true, action: "create", applied: false, id: "entry-id", path: "notes/explicit-generation-witnesses.md", issues: [], text, fingerprint: "fingerprint", linked: null, preview: true }));
  const rendered = renderPromote(normalized, PLAIN, { argv: ["promote-from-amem", "mine", "entry-id"], positional: ["mine", "entry-id"] });
  expect(rendered).toContain("dry run: would create notes/explicit-generation-witnesses.md from mem:entry-id");
  expect(rendered).toContain("vmem promote-from-amem mine entry-id --confirm --fingerprint fingerprint");
});

test("#167 unavailable and denied absent canonical notes are nonblocking advisory inputs", async () => {
  const f = await fixture(), options = { env: f.env, project, now: new Date(2026, 0, 2, 1) };
  configureCanonTables(f.home, [{ path: "notes/absent.md" }, { path: "notes/denied.md" }]);
  const file = join(f.home, CONFIG_FILE), config = JSON.parse(readFileSync(file, "utf8"));
  config.denyPaths = [join(f.vault, "notes/denied.md")]; writeFileSync(file, JSON.stringify(config));
  const request = { vault: "mine", id: f.id, ...f.meta, body: "# Synthetic navigation\n\nACME context.\n\n## Topics\n\n- [[storage]]\n" };
  const result = await promoteFromAmem(f.home, request, options);
  expect(result).toMatchObject({ ok: true, preview: true, applied: false, canonRowMatches: [] });
  expect(result).not.toHaveProperty("choices");
  expect(result.canonTableWarnings).toHaveLength(2);
  expect(result.canonTableWarnings).toContainEqual(expect.stringMatching(/canonTables: notes\/absent\.md not read \([^)]*(?:missing|unavailable|absent)[^)]*\)/i));
  expect(result.canonTableWarnings).toContainEqual(expect.stringMatching(/canonTables: notes\/denied\.md not read \([^)]*denied[^)]*\)/i));
  for (const warning of result.canonTableWarnings!) expect(warning).toMatch(/restore|check|repair|remove|fix/i);
  expect(result.issues).toEqual([]);
  const done = await promoteFromAmem(f.home, { ...request, confirm: true, fingerprint: result.fingerprint }, options);
  expect(done).toMatchObject({ ok: true, applied: true, canonTableWarnings: result.canonTableWarnings });
  const linked = await promoteFromAmem(f.home, request, options);
  expect(linked).toMatchObject({ ok: true, action: "link", preview: true, alreadyLinked: true, canonTableWarnings: result.canonTableWarnings });
});

test("#167 AC6 promotion previews 2000 canonical rows within its existing test budget", async () => {
  const f = await fixture();
  writeFileSync(join(f.vault, "notes/glossary.md"), canonTable(Array.from({ length: 2000 }, (_, index) => `| TERM${String(index).padStart(4, "0")} | Synthetic entity ${index}. |`)));
  configureCanonTables(f.home, [{ path: "notes/glossary.md" }]);
  const result = await promoteFromAmem(f.home, { vault: "mine", id: f.id, ...f.meta, body: "# Synthetic navigation\n\nTERM1999 is relevant.\n\n## Topics\n\n- [[storage]]\n" }, { env: f.env, project, now: new Date(2026, 0, 2, 1) });
  expect(result).toMatchObject({ ok: true, preview: true, applied: false, canonRowMatches: [expect.objectContaining({ path: "notes/glossary.md", key: "TERM1999" })] });
}, 30_000);

test("AC1 promotion uses one local date and its preview text is exactly the written note", async () => {
  const f = await fixture(), now = new Date(2026, 0, 2, 1), options = { env: f.env, project, now };
  const request = { vault: "mine", id: f.id, ...f.meta };
  const preview = await promoteFromAmem(f.home, request, options);
  expect(preview).toMatchObject({ ok: true, preview: true, applied: false, action: "create" });
  expect(parseFrontmatter(preview.text!).data).toMatchObject({ created: "2026-01-02", updated: "2026-01-02", promoted_at: "2026-01-02" });
  const done = await promoteFromAmem(f.home, { ...request, confirm: true, fingerprint: preview.fingerprint }, options);
  expect(done).toMatchObject({ ok: true, applied: true });
  const text = readFileSync(join(f.vault, "notes", "explicit-generation-witnesses.md"), "utf8");
  expect(text).toBe(preview.text!);
  expect(parseFrontmatter(text).data).toMatchObject({ created: "2026-01-02", updated: "2026-01-02" });
});

test("AC1 reference promotion previews the normalized DOI and aliased source exactly as persisted", async () => {
  for (const source of [
    { yaml: 'source: &origin "work/research/synthetic.md"', expected: "research/synthetic.md" },
    { yaml: 'source: [&origin "work/research/first.md", *origin, "work/research/second.md"]', expected: ["research/first.md", "research/first.md", "research/second.md"] },
  ]) {
    const f = await fixture(), now = new Date(2026, 0, 2, 1), options = { env: f.env, project, now };
    const body = `---\ndoi: 10.1234/UPPER.CASE\n${source.yaml}\n---\n# Prefer explicit generation witnesses\n\nCustom reference body.\n\n## Topics\n\n- [[storage]]\n`;
    const request = { vault: "mine", id: f.id, ...f.meta, type: "reference", body };
    const preview = await promoteFromAmem(f.home, request, options);
    expect(preview).toMatchObject({ ok: true, preview: true, applied: false });
    const expected = parseFrontmatter(preview.text!).data;
    expect(expected).toMatchObject({ type: "reference", doi: "10.1234/upper.case", source: source.expected, created: "2026-01-02", updated: "2026-01-02" });
    expect(parseFrontmatter(preview.text!).body).toBe(parseFrontmatter(body).body);
    const done = await promoteFromAmem(f.home, { ...request, confirm: true, fingerprint: preview.fingerprint }, options);
    expect(done).toMatchObject({ ok: true, applied: true });
    expect(readFileSync(join(f.vault, "notes", "explicit-generation-witnesses.md"), "utf8")).toBe(preview.text!);
  }
});

test("candidates honor project, limit and policy; previews write nothing; confirm creates, logs LEARN and links", async () => {
  const f = await fixture();
  const list = await listPromotionCandidates({ env: f.env, project, limit: 1 });
  expect(list.projects[0]!.candidates).toHaveLength(1);
  const all = (await listPromotionCandidates({ env: f.env, project })).projects[0]!.candidates.map(c => c.id).sort();
  expect(all).toEqual([f.id, f.other].sort()); // task-status entries are not durable candidates
  expect((await listPromotionCandidates({ env: f.env, project, piiPatterns: ["witnesses"] })).projects[0]!.candidates.map(c => c.id)).toEqual([f.other]);
  await expect(listPromotionCandidates({ env: f.env, project, limit: 201 })).rejects.toThrow("limit");

  const preview = await promoteFromAmem(f.home, { vault: "mine", id: f.id, ...f.meta }, { env: f.env, project });
  expect(preview).toMatchObject({ ok: true, preview: true, applied: false, action: "create", path: "notes/explicit-generation-witnesses.md" });
  expect(preview.text).toContain("# Prefer explicit generation witnesses");
  expect(preview.text).toContain(`"promoted_from": "mem:${f.id}"`);
  expect(preview.text).toContain("Explicit generation witnesses keep immutable identity");
  expect(preview.text).toContain("- path:src/storage.ts");
  expect(existsSync(join(f.vault, "notes", "explicit-generation-witnesses.md"))).toBe(false);
  expect(existsSync(join(f.vault, "log"))).toBe(false);

  const stale = await promoteFromAmem(f.home, { vault: "mine", id: f.id, ...f.meta, confirm: true, fingerprint: "0".repeat(64) }, { env: f.env, project });
  expect(stale).toMatchObject({ ok: false, applied: false, issues: [{ code: "V09" }] });
  const done = await promoteFromAmem(f.home, { vault: "mine", id: f.id, ...f.meta, confirm: true, fingerprint: preview.fingerprint }, { env: f.env, project });
  expect(done).toMatchObject({ ok: true, applied: true, linked: "notes/explicit-generation-witnesses.md" });
  expect(readFileSync(join(f.vault, "notes", "explicit-generation-witnesses.md"), "utf8")).toBe(preview.text!);
  // Exactly one LEARN event, in the canonical format (L09 passes on re-read).
  const log = readLog(f.home, { vault: "mine" });
  expect(log.ok).toBe(true);
  expect(log.lines).toHaveLength(1);
  expect(log.lines[0]).toMatch(new RegExp(`^\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}  LEARN  promo-lab  mem:${f.id} → notes/explicit-generation-witnesses\\.md  — promoted: decision \\(vmem:agent\\)$`));
  // The source entry carries the vault path and leaves the candidate list.
  const seam = await openAmem({ env: f.env, project });
  try { expect(seam.linkedPath(f.id)).toBe("notes/explicit-generation-witnesses.md"); } finally { seam.close(); }
  expect((await listPromotionCandidates({ env: f.env, project })).projects[0]!.candidates.map(c => c.id)).toEqual([f.other]);
  // A rerun offers link-only, never a second note.
  const again = await promoteFromAmem(f.home, { vault: "mine", id: f.id, ...f.meta }, { env: f.env, project });
  expect(again).toMatchObject({ action: "link", alreadyLinked: true, path: "notes/explicit-generation-witnesses.md" });
  expect(formatLogEvent).toBeDefined();
});

test("a failed final link step is recoverable through promoted_from and link-only", async () => {
  const f = await fixture();
  let fail = true;
  const seam: SeamFactory = async options => {
    const real = await openAmem(options);
    return { ...real, project: real.project, entry: real.entry, linkedPath: real.linkedPath, close: real.close, candidates: real.candidates,
      recordLink: async (id, path) => { if (fail) throw new Error("injected link failure"); return real.recordLink(id, path); } };
  };
  const preview = await promoteFromAmem(f.home, { vault: "mine", id: f.id, ...f.meta }, { env: f.env, project, seam });
  const broken = await promoteFromAmem(f.home, { vault: "mine", id: f.id, ...f.meta, confirm: true, fingerprint: preview.fingerprint }, { env: f.env, project, seam });
  expect(broken).toMatchObject({ ok: false, applied: true, linked: null, issues: [{ code: "LINK" }], choices: ["link-only notes/explicit-generation-witnesses.md"] });
  expect(existsSync(join(f.vault, "notes", "explicit-generation-witnesses.md"))).toBe(true);
  expect((await listPromotionCandidates({ env: f.env, project })).projects[0]!.candidates.map(c => c.id)).toContain(f.id);
  fail = false;
  const rerun = await promoteFromAmem(f.home, { vault: "mine", id: f.id }, { env: f.env, project, seam });
  expect(rerun).toMatchObject({ ok: true, preview: true, action: "link", path: "notes/explicit-generation-witnesses.md", choices: ["link-only notes/explicit-generation-witnesses.md"] });
  const linked = await promoteFromAmem(f.home, { vault: "mine", id: f.id, confirm: true, fingerprint: rerun.fingerprint }, { env: f.env, project, seam });
  expect(linked).toMatchObject({ ok: true, applied: true, action: "link", linked: "notes/explicit-generation-witnesses.md" });
  expect((await listPromotionCandidates({ env: f.env, project })).projects[0]!.candidates.map(c => c.id)).toEqual([f.other]);
  expect(readLog(f.home, { vault: "mine" }).lines).toHaveLength(1); // link-only adds no second LEARN
});

test("duplicates offer link-existing; error paths refuse without writing", async () => {
  const f = await fixture();
  writeFileSync(join(f.vault, "notes", "generation-witnesses.md"), "---\ntitle: Prefer explicit generation witnesses\ndescription: Existing synthetic note.\ntype: decision\ndomain: research\ntopics: [\"[[storage]]\"]\n---\n# Prefer explicit generation witnesses\n\nExisting.\n\n## Topics\n\n- [[storage]]\n");
  const dup = await promoteFromAmem(f.home, { vault: "mine", id: f.id, ...f.meta }, { env: f.env, project });
  expect(dup).toMatchObject({ ok: false, issues: [{ code: "V08" }] });
  expect(dup.choices).toContain("link-existing notes/generation-witnesses.md");
  const link = await promoteFromAmem(f.home, { vault: "mine", id: f.id, linkTo: "generation-witnesses" }, { env: f.env, project });
  expect(link).toMatchObject({ ok: true, action: "link", path: "notes/generation-witnesses.md", preview: true });
  expect((await promoteFromAmem(f.home, { vault: "mine", id: "z".repeat(32) }, { env: f.env, project })).issues[0]!.code).toBe("AMEM");
  expect((await promoteFromAmem(f.home, { vault: "mine", id: "a".repeat(32) }, { env: f.env, project })).issues[0]!.code).toBe("AMEM");
  expect((await promoteFromAmem(f.home, { vault: "mine", id: f.id, stem: "Bad Stem" }, { env: f.env, project })).issues[0]!.code).toBe("V04");
});

const EXISTING = "---\ntitle: Synthetic rollout checklist\ndescription: Existing synthetic note.\ntype: decision\ndomain: research\ntopics: [\"[[storage]]\"]\n---\n# Synthetic rollout checklist\n\nExisting.\n\n## Topics\n\n- [[storage]]\n";

test("an entry outside agent-mem's durable selection has no eligible preview or confirm, create or link (#487 AC1)", async () => {
  const f = await fixture(), existing = join(f.vault, "notes", "rollout-checklist.md");
  writeFileSync(existing, EXISTING);
  const file = join(f.home, CONFIG_FILE); // f.other is durable but withheld by the vault's own pattern
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), piiPatterns: ["Second durable"] }));
  const absent = await promoteFromAmem(f.home, { vault: "mine", id: "a".repeat(32) }, { env: f.env, project });
  for (const id of [f.status, f.pending, f.other]) for (const target of [{ ...f.meta, stem: "ineligible-entry" }, { linkTo: "rollout-checklist" }]) {
    for (const confirm of [{}, { confirm: true, fingerprint: "0".repeat(64) }]) {
      const refused = await promoteFromAmem(f.home, { vault: "mine", id, ...target, ...confirm }, { env: f.env, project });
      expect(refused).toMatchObject({ ok: false, applied: false, path: null, issues: [{ code: "AMEM" }] });
      expect(refused.fingerprint).toBeUndefined();
      expect(refused.text).toBeUndefined();
      expect(refused.issues).toEqual(absent.issues); // the refusal does not reveal which check failed
    }
  }
  expect(existsSync(join(f.vault, "notes", "ineligible-entry.md"))).toBe(false);
  expect(readFileSync(existing, "utf8")).toBe(EXISTING);
  expect(existsSync(join(f.vault, "log"))).toBe(false);
});

test("a sharded memory home applies the same selection to a requested entry (#487 AC1, AC2)", async () => {
  const f = await fixture({ sharded: true });
  expect(existsSync(join(f.memoryDir, "shards.json"))).toBe(true);
  for (const id of [f.status, f.pending]) expect(await promoteFromAmem(f.home, { vault: "mine", id, ...f.meta }, { env: f.env, project })).toMatchObject({ ok: false, issues: [{ code: "AMEM" }] });
  const request = { vault: "mine", id: f.id, ...f.meta }, path = "notes/explicit-generation-witnesses.md";
  const preview = await promoteFromAmem(f.home, request, { env: f.env, project });
  expect(preview).toMatchObject({ ok: true, preview: true, action: "create", path });
  expect(await promoteFromAmem(f.home, { ...request, confirm: true, fingerprint: preview.fingerprint }, { env: f.env, project })).toMatchObject({ ok: true, applied: true, linked: path });
  expect(await promoteFromAmem(f.home, request, { env: f.env, project })).toMatchObject({ ok: true, action: "link", alreadyLinked: true, path });
});

function supersede(memoryDir: string, id: string) {
  const store = new MemoryStore({ memoryDir, deferPromotions: true });
  try { store.supersede(id, store.note({ ...lesson, title: "Replacement lesson", text: "A replacement lesson supersedes the earlier synthetic text." }), "person", project); } finally { store.close(); }
}

test("a source superseded after the preview cannot use its fingerprint, create or link (#487 AC1)", async () => {
  for (const linkTo of [undefined, "rollout-checklist"]) {
    const f = await fixture();
    writeFileSync(join(f.vault, "notes", "rollout-checklist.md"), EXISTING);
    const request = { vault: "mine", id: f.id, ...f.meta, ...(linkTo ? { linkTo } : {}) };
    const preview = await promoteFromAmem(f.home, request, { env: f.env, project });
    expect(preview).toMatchObject({ ok: true, preview: true, action: linkTo ? "link" : "create" });
    supersede(f.memoryDir, f.id);
    expect(await promoteFromAmem(f.home, { ...request, confirm: true, fingerprint: preview.fingerprint }, { env: f.env, project })).toMatchObject({ ok: false, applied: false, issues: [{ code: "AMEM" }] });
    expect(existsSync(join(f.vault, "notes", "explicit-generation-witnesses.md"))).toBe(false);
    expect(existsSync(join(f.vault, "log"))).toBe(false);
  }
});

test("a source superseded while the confirm is planned leaves no note and no log line (#487 AC1, AC3)", async () => {
  const f = await fixture();
  const preview = await promoteFromAmem(f.home, { vault: "mine", id: f.id, ...f.meta }, { env: f.env, project });
  const seam: SeamFactory = async options => {
    const real = await openAmem(options);
    // An open store keeps answering from its last index while the index is locked; only a reopened one sees the change.
    const first = await real.entry(f.id);
    // linkedPath runs after the first entry read, so the entry changes between that read and the note write.
    return { ...real, entry: async () => first, linkedPath: id => { supersede(f.memoryDir, f.id); return real.linkedPath(id); } };
  };
  const refused = await promoteFromAmem(f.home, { vault: "mine", id: f.id, ...f.meta, confirm: true, fingerprint: preview.fingerprint }, { env: f.env, project, seam });
  expect(refused).toMatchObject({ ok: false, applied: false, issues: [{ code: "AMEM" }] });
  expect(existsSync(join(f.vault, "notes", "explicit-generation-witnesses.md"))).toBe(false);
  expect(existsSync(join(f.vault, "log"))).toBe(false);
});

test("an entry that cannot be read again before the write is a structured refusal (#487 AC3)", async () => {
  const f = await fixture();
  const request = { vault: "mine", id: f.id, ...f.meta };
  const preview = await promoteFromAmem(f.home, request, { env: f.env, project });
  const opened: (string | undefined)[][] = [];
  const seam: SeamFactory = async options => { if (opened.push([options.home, options.project]) > 1) throw new Error("injected busy index"); return { ...await openAmem({ ...options, project }), project }; };
  const confirm = { ...request, confirm: true, fingerprint: preview.fingerprint };
  const refused = await promoteFromAmem(f.home, confirm, { env: f.env, seam });
  // The reopened store keeps the home and project of the first one, without a second default lookup.
  expect(opened).toEqual([[undefined, undefined], [realpathSync(f.memoryDir), project]]);
  expect(refused).toMatchObject({ ok: false, applied: false, issues: [{ code: "AMEM" }] });
  expect(refused.issues[0]?.message).toContain("run the same confirm again");
  expect(existsSync(join(f.vault, "notes", "explicit-generation-witnesses.md"))).toBe(false);
  expect(existsSync(join(f.vault, "log"))).toBe(false);
  expect(await promoteFromAmem(f.home, confirm, { env: f.env, project })).toMatchObject({ ok: true, applied: true });
});

test("a link saved before agent-mem fails counts as recorded, and an unreadable outcome is not a refusal (#487 AC1, AC2)", async () => {
  const path = "notes/explicit-generation-witnesses.md", target = "notes/rollout-checklist.md";
  for (const linkTo of [undefined, "rollout-checklist"]) for (const readable of [true, false]) {
    const f = await fixture();
    writeFileSync(join(f.vault, target), EXISTING);
    let saved = false;
    const seam: SeamFactory = async options => {
      if (saved && !readable) throw new Error("injected open failure");
      const real = await openAmem(options);
      return { ...real, recordLink: async (id, to) => { await real.recordLink(id, to); saved = true; throw new Error("injected refresh failure"); } };
    };
    const request = { vault: "mine", id: f.id, ...f.meta, ...(linkTo ? { linkTo } : {}) }, linked = linkTo ? target : path;
    const preview = await promoteFromAmem(f.home, request, { env: f.env, project });
    const result = await promoteFromAmem(f.home, { ...request, confirm: true, fingerprint: preview.fingerprint }, { env: f.env, project, seam });
    if (readable) expect(result).toMatchObject({ ok: true, applied: true, linked, issues: [] });
    else {
      expect(result).toMatchObject({ ok: false, applied: linkTo ? null : true, linked: null, issues: [{ code: "LINK" }] });
      expect(result.issues[0]!.message).toContain("may have been recorded");
      expect(renderPromote(result, PLAIN, { argv: [], positional: [] })).not.toContain("refused: nothing written");
    }
    expect(await promoteFromAmem(f.home, request, { env: f.env, project })).toMatchObject({ ok: true, action: "link", alreadyLinked: true, path: linked });
  }
});

test("a failed link-only confirm returns a structured refusal, and a linked entry still resolves (#487 AC1, AC2)", async () => {
  const f = await fixture();
  writeFileSync(join(f.vault, "notes", "rollout-checklist.md"), EXISTING);
  let fail = true;
  const seam: SeamFactory = async options => {
    const real = await openAmem(options);
    return { ...real, recordLink: async (id, path) => { if (fail) throw new Error("injected link failure"); return real.recordLink(id, path); } };
  };
  const request = { vault: "mine", id: f.id, linkTo: "rollout-checklist" }, path = "notes/rollout-checklist.md";
  const preview = await promoteFromAmem(f.home, request, { env: f.env, project, seam });
  const confirm = { ...request, confirm: true, fingerprint: preview.fingerprint };
  const broken = await promoteFromAmem(f.home, confirm, { env: f.env, project, seam });
  expect(broken).toMatchObject({ ok: false, applied: false, action: "link", path, linked: null, issues: [{ code: "LINK" }] });
  expect(broken.issues[0]!.message).toContain("injected link failure");
  expect(broken.issues[0]!.message).toContain("was not recorded");
  expect(renderPromote(broken, PLAIN, { argv: [], positional: [] })).toContain("not confirmed; no note was changed"); // never reads as a created note
  fail = false;
  expect(await promoteFromAmem(f.home, confirm, { env: f.env, project, seam })).toMatchObject({ ok: true, applied: true, linked: path });
  const again = await promoteFromAmem(f.home, request, { env: f.env, project, seam });
  expect(again).toMatchObject({ ok: true, preview: true, action: "link", alreadyLinked: true, linked: path });
  expect(await promoteFromAmem(f.home, { ...request, confirm: true, fingerprint: again.fingerprint }, { env: f.env, project, seam })).toMatchObject({ ok: true, applied: false, linked: path });
  expect(readFileSync(join(f.vault, path), "utf8")).toBe(EXISTING);
});

const tree = (dir: string) => existsSync(dir) ? (readdirSync(dir, { recursive: true }) as string[]).sort() : null;
const absent = "github.com/synthetic/no-shard";

test("a project without a shard is read from the shared shard and nothing is created (#489 AC1)", async () => {
  const f = await fixture({ sharded: true }), shard = shardDir(f.memoryDir, absent), options = { env: f.env, project: absent };
  const shared = openShardStore({ memoryDir: f.memoryDir, user: true, deferPromotions: true });
  const id = shared.note({ ...lesson, project: absent, scope: "shared", title: "Shared lesson", text: "A shared synthetic lesson of a project that never had its own shard." }); shared.close();
  for (const captureOnly of [false, true]) {
    if (captureOnly) new CaptureStore({ memoryDir: f.memoryDir, project: absent }).close();
    const before = tree(f.memoryDir);
    expect(before!.some(path => path.startsWith(shard.slice(f.memoryDir.length + 1)))).toBe(captureOnly);
    expect((await listPromotionCandidates(options)).projects).toMatchObject([{ project: absent, candidates: [{ id, title: "Shared lesson" }] }]);
    expect(await promoteFromAmem(f.home, { vault: "mine", id, ...f.meta }, options)).toMatchObject({ ok: true, preview: true, action: "create" });
    // Another project's entry stays out of reach.
    expect(await promoteFromAmem(f.home, { vault: "mine", id: f.id, ...f.meta }, options)).toMatchObject({ ok: false, issues: [{ code: "AMEM" }] });
    // The listing over all projects has the same entry, under this project and only there (#494 AC3).
    const all = (await listPromotionCandidates({ env: f.env, allProjects: true })).projects;
    expect(all.map(group => [group.project, group.candidates.length])).toEqual([[absent, 1], [project, 2]]);
    expect(all[0]!.candidates[0]!.id).toBe(id);
    expect(tree(f.memoryDir)).toEqual(before);
  }
  const request = { vault: "mine", id, ...f.meta }, preview = await promoteFromAmem(f.home, request, options);
  expect(await promoteFromAmem(f.home, { ...request, confirm: true, fingerprint: preview.fingerprint }, options)).toMatchObject({ ok: true, applied: true, linked: preview.path });
  expect(existsSync(join(shard, "generation.json"))).toBe(false);
  // The link lives where the project's own shard will read it once that exists.
  const own = openShardStore({ memoryDir: f.memoryDir, project: absent, deferPromotions: true });
  try { expect(own.vaultLinks(absent).map(link => link.path)).toEqual([preview.path!]); } finally { own.close(); }
}, 30_000);

test("a memory home without a generation profile is refused before a store opens (#489 AC1)", async () => {
  const f = await fixture(), request = { vault: "mine", id: f.id, ...f.meta };
  for (const [name, message] of [["missing", /does not exist/], ["empty", /generation memory profile/]] as const) {
    const memoryDir = join(f.root, name), env = { ...f.env, AMEM_HOME: memoryDir };
    if (name === "empty") mkdirSync(memoryDir);
    const before = tree(memoryDir);
    await expect(listPromotionCandidates({ env, project })).rejects.toThrow(message);
    await expect(promoteFromAmem(f.home, request, { env, project })).rejects.toThrow(message);
    await expect(listPromotionCandidates({ env, allProjects: true })).rejects.toThrow(message);
    if (name === "missing") expect(await consoleCandidates({ limit: 50, env })).toEqual({ projects: [] });
    else await expect(consoleCandidates({ limit: 50, env })).rejects.toThrow(message);
    expect(tree(memoryDir)).toEqual(before);
  }
});

test("a split home with a lost shard descriptor is refused, and one without a shared shard has no candidates (#489 AC1)", async () => {
  const f = await fixture({ sharded: true }), shard = shardDir(f.memoryDir, project);
  // An empty directory holds nothing that could be lost.
  mkdirSync(join(shardDir(f.memoryDir, absent), "log"), { recursive: true });
  expect((await listPromotionCandidates({ env: f.env, project: absent })).projects).toEqual([{ project: absent, candidates: [] }]);
  rmSync(join(shard, "generation.json"));
  const before = tree(f.memoryDir);
  await expect(listPromotionCandidates({ env: f.env, project })).rejects.toThrow(/amem doctor/);
  expect(tree(f.memoryDir)).toEqual(before);
  rmSync(join(f.memoryDir, "user"), { recursive: true });
  const without = tree(f.memoryDir);
  expect((await listPromotionCandidates({ env: f.env, project: absent })).projects).toEqual([{ project: absent, candidates: [] }]);
  expect(await promoteFromAmem(f.home, { vault: "mine", id: f.id, ...f.meta }, { env: f.env, project: absent })).toMatchObject({ ok: false, issues: [{ code: "AMEM" }] });
  expect(tree(f.memoryDir)).toEqual(without);
});

test("a lost shared shard descriptor and an unfinished split are refused, not listed as empty (#489 AC1)", async () => {
  const f = await fixture({ sharded: true }), options = { env: f.env, project: absent }, request = { vault: "mine", id: f.id, ...f.meta };
  const refused = async (message: RegExp) => {
    const before = tree(f.memoryDir);
    await expect(listPromotionCandidates(options)).rejects.toThrow(message);
    await expect(promoteFromAmem(f.home, request, options)).rejects.toThrow(message);
    expect(tree(f.memoryDir)).toEqual(before);
  };
  rmSync(join(f.memoryDir, "user", "generation.json"));
  const lost = /shared memory shard has lost its generation\.json; run amem doctor/;
  await refused(lost);
  // A project with its own shard opens the shared one too, and must not start it afresh.
  const before = tree(f.memoryDir);
  await expect(listPromotionCandidates({ env: f.env, project })).rejects.toThrow(lost);
  await expect(promoteFromAmem(f.home, request, { env: f.env, project })).rejects.toThrow(lost);
  expect(tree(f.memoryDir)).toEqual(before);
  // The state agent-mem leaves when its first split stops before any shard is prepared.
  for (const name of ["user", "projects"]) rmSync(join(f.memoryDir, name), { recursive: true });
  const journal = join(f.memoryDir, "shards.json");
  writeFileSync(journal, JSON.stringify({ ...JSON.parse(readFileSync(journal, "utf8")), phase: "captured" }));
  await refused(/has not finished.*amem migrate --shards --resume/);
});

test("an archived project is refused in an unsplit home and in a split one (#489)", async () => {
  for (const sharded of [false, true]) {
    const f = await fixture({ sharded }), options = { env: f.env, project };
    new CaptureStore({ memoryDir: f.memoryDir, project }).close();
    expect((await listPromotionCandidates(options)).projects[0]!.candidates).toHaveLength(2);
    appendLifecycle(f.memoryDir, { op: "archive", key: project, actor: "person", machine: "synthetic" });
    await expect(listPromotionCandidates(options)).rejects.toThrow(/is archived/);
    await expect(promoteFromAmem(f.home, { vault: "mine", id: f.id, ...f.meta }, options)).rejects.toThrow(/is archived/);
  }
}, 30_000);

const renamed = "github.com/synthetic/renamed-lab";
test("entries under an aliased older key are listed, previewed and linked under the current key (#494 AC5)", async () => {
  // The older shard alone; with a shard of the current key; and an unsplit home.
  for (const [sharded, own] of [[true, false], [true, true], [false, false]] as const) {
    const f = await fixture({ sharded }), options = { env: f.env, project: renamed };
    const store = sharded ? openShardStore({ memoryDir: f.memoryDir, user: true, deferPromotions: true }) : new MemoryStore({ memoryDir: f.memoryDir, deferPromotions: true });
    const shared = store.note({ ...lesson, scope: "shared", title: "Shared older lesson", text: "A shared synthetic lesson that still carries the older key." }); store.close();
    if (own) openShardStore({ memoryDir: f.memoryDir, project: renamed, deferPromotions: true }).close();
    else if (!sharded) new CaptureStore({ memoryDir: f.memoryDir, project: renamed }).close();
    appendAlias(f.memoryDir, { alias: project, key: renamed, actor: "person", machine: "synthetic" });
    const before = tree(f.memoryDir), ids = [f.id, f.other, shared].sort();
    const listed = (await listPromotionCandidates(options)).projects;
    expect(listed.map(group => [group.project, group.candidates.map(c => c.id).sort()])).toEqual([[renamed, ids]]);
    const all = (await listPromotionCandidates({ env: f.env, allProjects: true })).projects;
    expect(all.map(group => [group.project, group.candidates.map(c => c.id).sort()])).toEqual([[renamed, ids]]);
    for (const [id, stem] of [[f.id, "older-own"], [shared, "older-shared"]] as const) {
      const request = { vault: "mine", id, ...f.meta, stem }, preview = await promoteFromAmem(f.home, request, options);
      expect(preview).toMatchObject({ ok: true, preview: true, action: "create" });
      if (id === f.id) expect(tree(f.memoryDir)).toEqual(before);
      expect(await promoteFromAmem(f.home, { ...request, confirm: true, fingerprint: preview.fingerprint }, options)).toMatchObject({ ok: true, applied: true, linked: preview.path });
      expect(await promoteFromAmem(f.home, { vault: "mine", id, linkTo: stem }, options)).toMatchObject({ ok: true, alreadyLinked: true });
    }
    expect((await listPromotionCandidates(options)).projects[0]!.candidates.map(c => c.id)).toEqual([f.other]);
    expect((await listPromotionCandidates({ env: f.env, allProjects: true })).projects[0]!.candidates.map(c => c.id)).toEqual([f.other]);
    if (!own && sharded) expect(existsSync(join(shardDir(f.memoryDir, renamed), "generation.json"))).toBe(false);
  }
}, 60_000);

test("a project without its own shard reads the shards of all its older keys, and not an archived one (#494 AC5)", async () => {
  const f = await fixture({ sharded: true }), second = "github.com/synthetic/second-old", gone = "github.com/synthetic/gone-old";
  const ids: Record<string, string> = {};
  for (const key of [second, gone]) {
    const store = openShardStore({ memoryDir: f.memoryDir, project: key, deferPromotions: true });
    ids[key] = store.note({ ...lesson, project: key, title: `Lesson of ${key}`, text: `A synthetic durable lesson written under ${key}.` }); store.close();
  }
  appendLifecycle(f.memoryDir, { op: "archive", key: gone, actor: "person", machine: "synthetic" });
  for (const alias of [project, second, gone]) appendAlias(f.memoryDir, { alias, key: renamed, actor: "person", machine: "synthetic" });
  const expected = [[renamed, [f.id, f.other, ids[second]!].sort()]], options = { env: f.env, project: renamed };
  for (const listing of [options, { env: f.env, allProjects: true }]) {
    expect((await listPromotionCandidates(listing)).projects.map(group => [group.project, group.candidates.map(c => c.id).sort()])).toEqual(expected);
  }
  expect((await listPromotionCandidates({ ...options, limit: 1 })).projects[0]!.candidates).toHaveLength(1);
  const request = { vault: "mine", id: ids[second]!, ...f.meta }, preview = await promoteFromAmem(f.home, request, options);
  expect(await promoteFromAmem(f.home, { ...request, confirm: true, fingerprint: preview.fingerprint }, options)).toMatchObject({ ok: true, applied: true, linked: preview.path });
  expect(await promoteFromAmem(f.home, { vault: "mine", id: ids[gone]!, ...f.meta, stem: "gone" }, options)).toMatchObject({ ok: false, issues: [{ code: "AMEM" }] });
}, 30_000);

test("a decision superseded under the current key is neither listed nor linked from its older shard (#494 AC5)", async () => {
  const second = "github.com/synthetic/second-old";
  // The replacement under the current key, and under another older key while the current key has no shard.
  for (const owner of [renamed, second]) {
    const f = await fixture({ sharded: true }), options = { env: f.env, project: renamed };
    for (const alias of [project, second]) appendAlias(f.memoryDir, { alias, key: renamed, actor: "person", machine: "synthetic" });
    const writer = openShardStore({ memoryDir: f.memoryDir, project: owner, lifecycle: "ignore", deferPromotions: true, reconcile: { canonical: owner, aliases: [project, second, renamed].filter(key => key !== owner) } });
    const next = writer.note({ ...lesson, project: owner, title: "Corrected lesson", text: "The corrected synthetic lesson that replaces the older one." });
    expect(writer.supersede(f.id, next, "person", owner)).toBe(true); writer.close();
    const expected = [[renamed, [f.other, next].sort()]];
    for (const listing of [options, { env: f.env, allProjects: true }]) {
      expect((await listPromotionCandidates(listing)).projects.map(group => [group.project, group.candidates.map(c => c.id).sort()])).toEqual(expected);
    }
    expect(await promoteFromAmem(f.home, { vault: "mine", id: f.id, ...f.meta }, options)).toMatchObject({ ok: false, issues: [{ code: "AMEM" }] });
    expect(await promoteFromAmem(f.home, { vault: "mine", id: f.id, linkTo: "storage" }, options)).toMatchObject({ ok: false });
    const seam = await openAmem(options);
    try { await expect(seam.checkLink(f.id, "notes/storage.md")).rejects.toThrow(); } finally { seam.close(); }
  }
}, 30_000);

test("entries of an older key are screened under the current key that is shown (#494 AC5)", async () => {
  for (const own of [true, false]) {
    const f = await fixture({ sharded: true }), options = { env: f.env, project: renamed, piiPatterns: ["renamed-lab"] };
    if (own) openShardStore({ memoryDir: f.memoryDir, project: renamed, deferPromotions: true }).close();
    appendAlias(f.memoryDir, { alias: project, key: renamed, actor: "person", machine: "synthetic" });
    const seam = await openAmem(options);
    try {
      expect(await seam.candidates(50)).toEqual([]);
      expect(await seam.entry(f.id)).toBeUndefined();
      await expect(seam.checkLink(f.id, "notes/storage.md")).rejects.toThrow();
      await expect(seam.recordLink(f.id, "notes/storage.md")).rejects.toThrow();
    } finally { seam.close(); }
    expect(await allProjectCandidates({ env: f.env, piiPatterns: ["renamed-lab"] })).toEqual({ projects: [], skipped: [] });
    expect((await listPromotionCandidates({ env: f.env, allProjects: true })).projects).toHaveLength(1);
  }
}, 30_000);

test("an older key means the current one, and links survive the rename and a new shard (#494 AC5)", async () => {
  const f = await fixture({ sharded: true }), checkout = join(f.root, "checkout");
  const store = openShardStore({ memoryDir: f.memoryDir, user: true, deferPromotions: true });
  const [before, after] = ["before", "after"].map(name => store.note({ ...lesson, scope: "shared", title: `Shared ${name}`, text: `A shared synthetic lesson linked ${name} the rename.` })); store.close();
  const link = async (id: string, path: string) => { const seam = await openAmem({ env: f.env, project }); try { await seam.recordLink(id, path); } finally { seam.close(); } };
  await link(before!, "notes/before.md");
  appendAlias(f.memoryDir, { alias: project, key: renamed, actor: "person", machine: "synthetic" });
  await link(after!, "notes/after.md"); await link(f.id, "notes/own.md");
  const check = async () => {
    for (const where of [{ project: renamed }, { project }, { cwd: checkout }]) {
      const seam = await openAmem({ env: f.env, ...where });
      try {
        expect(seam.project).toBe(renamed);
        expect((await seam.candidates(50)).map(c => c.id)).toEqual([f.other]);
        expect([before!, after!, f.id].map(id => seam.linkedPath(id))).toEqual(["notes/before.md", "notes/after.md", "notes/own.md"]);
      } finally { seam.close(); }
    }
  };
  mkdirSync(checkout);
  for (const args of [["init", "-q"], ["remote", "add", "origin", `https://${project}.git`]]) expect(Bun.spawnSync(["git", ...args], { cwd: checkout }).exitCode).toBe(0);
  await check();
  openShardStore({ memoryDir: f.memoryDir, project: renamed, deferPromotions: true }).close();
  await check();
}, 30_000);

test("an archived older key stays out of both listings when it is the only one (#494 AC5)", async () => {
  const f = await fixture({ sharded: true });
  const store = openShardStore({ memoryDir: f.memoryDir, project: renamed, deferPromotions: true });
  const id = store.note({ ...lesson, project: renamed, title: "Current lesson", text: "A synthetic lesson of the current key." }); store.close();
  appendLifecycle(f.memoryDir, { op: "archive", key: project, actor: "person", machine: "synthetic" });
  appendAlias(f.memoryDir, { alias: project, key: renamed, actor: "person", machine: "synthetic" });
  for (const listing of [{ env: f.env, project: renamed }, { env: f.env, allProjects: true }]) {
    expect((await listPromotionCandidates(listing)).projects.map(group => [group.project, group.candidates.map(c => c.id)])).toEqual([[renamed, [id]]]);
  }
});

test("an agent-mem that cannot merge older keys refuses only the projects that have some (#494 AC5)", async () => {
  const f = await fixture({ sharded: true }), version = "0.51.0";
  const store = openShardStore({ memoryDir: f.memoryDir, project: absent, deferPromotions: true });
  const id = store.note({ ...lesson, project: absent, title: "Plain lesson", text: "A synthetic lesson of a project without older keys." }); store.close();
  appendAlias(f.memoryDir, { alias: project, key: renamed, actor: "person", machine: "synthetic" });
  await expect(openAmem({ env: f.env, project: renamed, version })).rejects.toThrow("update agent-mem to 0.52.0 or later");
  const list = await allProjectCandidates({ env: f.env, version });
  expect(list.projects.map(group => [group.project, group.candidates.map(c => c.id)])).toEqual([[absent, [id]]]);
  expect(list.skipped).toEqual([{ project: renamed, cause: "curated-unavailable", remedy: "Update agent-mem to 0.52.0 or later." }]);
});

test("a project whose shard lost its project.json is named as skipped when a shared entry still carries its key (#494 AC2)", async () => {
  const f = await fixture({ sharded: true });
  const store = openShardStore({ memoryDir: f.memoryDir, project: absent, deferPromotions: true });
  store.note({ ...lesson, project: absent, scope: "shared", title: "Shared lesson", text: "A shared synthetic lesson of a project with a damaged shard." }); store.close();
  rmSync(join(shardDir(f.memoryDir, absent), "project.json"));
  const list = await listPromotionCandidates({ env: f.env, allProjects: true });
  expect([list.projects.map(group => group.project), list.skipped?.map(entry => entry.project)]).toEqual([[project], [absent]]);
});

test("the memory home's own PII policy applies to shared entries of a project without a shard (#494 AC3)", async () => {
  const f = await fixture({ sharded: true }), options = { env: f.env, project: absent };
  const store = openShardStore({ memoryDir: f.memoryDir, user: true, deferPromotions: true });
  const id = store.note({ ...lesson, project: absent, scope: "shared", title: "Withheld codename", text: "A shared synthetic lesson that the home policy withholds." }); store.close();
  expect((await listPromotionCandidates(options)).projects[0]!.candidates.map(c => c.id)).toEqual([id]);
  writeFileSync(join(f.memoryDir, "amem.config.json"), JSON.stringify({ piiPatterns: ["codename"] }));
  expect((await listPromotionCandidates({ env: f.env, allProjects: true })).projects.map(group => group.project)).toEqual([project]);
  const seam = await openAmem(options);
  try {
    expect([await seam.candidates(50), await seam.entry(id)]).toEqual([[], undefined]);
    await expect(seam.checkLink(id, "notes/storage.md")).rejects.toThrow();
  } finally { seam.close(); }
});

test("the home's policy and a full list of vault patterns apply side by side (#494)", async () => {
  const f = await fixture({ sharded: true }), file = join(f.memoryDir, "amem.config.json");
  const filler = Array.from({ length: 63 }, (_, i) => `unused-literal-${i}`);
  const ids = async (piiPatterns: string[]) => {
    const seam = await openAmem({ env: f.env, project, piiPatterns });
    const one = await seam.candidates(50).finally(() => seam.close()), all = await allProjectCandidates({ env: f.env, piiPatterns });
    expect(all.projects.flatMap(group => group.candidates.map(c => c.id))).toEqual(one.map(c => c.id));
    return one.map(c => c.id).sort();
  };
  writeFileSync(file, JSON.stringify({ piiPatterns: ["unrelated-home-literal"] }));
  expect(await ids([...filler, "unused-literal-63"])).toEqual([f.id, f.other].sort());
  expect(await ids([...filler, "Second durable lesson"])).toEqual([f.id]);
  writeFileSync(file, JSON.stringify({ piiPatterns: ["Second durable lesson"] }));
  expect(await ids([...filler, "unused-literal-63"])).toEqual([f.id]);
});

test("patterns also apply as regular expressions to what is listed, previewed and linked (#499 AC1)", async () => {
  const f = await fixture({ sharded: true }), config = join(f.home, CONFIG_FILE), parsed = JSON.parse(readFileSync(config, "utf8"));
  const note = { vault: "mine", id: f.id, ...f.meta }, options = { env: f.env, project };
  // The last pattern matches only ids, which are agent-mem's own.
  for (const [pattern, left] of [["^Prefer explicit \\w+ witnesses$", [f.other]], ["promo-l[a-z]b$", []], ["no such [0-9]+ text", [f.id, f.other]], ["^[0-9a-f]{32}$", [f.id, f.other]]] as [string, string[]][]) {
    writeFileSync(config, JSON.stringify({ ...parsed, piiPatterns: [pattern] }));
    for (const args of [["--project", project], ["--all-projects"]]) {
      const list = JSON.parse((await f.run(["promote-from-amem", "mine", ...args, "--json"])).text);
      expect(list.projects.flatMap((group: { candidates: { id: string }[] }) => group.candidates.map(c => c.id)).sort()).toEqual([...left].sort());
    }
    const ok = left.includes(f.id);
    expect((await promoteFromAmem(f.home, note, options)).ok).toBe(ok);
    expect((await promoteFromAmem(f.home, { vault: "mine", id: f.id, linkTo: "storage" }, options)).ok).toBe(ok);
    const seam = await openAmem({ ...options, piiPatterns: [pattern] });
    try { if (!ok) await expect(seam.recordLink(f.id, "notes/storage.md")).rejects.toThrow(); } finally { seam.close(); }
  }
  const seam = await openAmem({ ...options, piiPatterns: ["stor[a-z]+\\.md$"] });
  try {
    expect(await seam.candidates(50)).toHaveLength(2);
    await expect(seam.checkLink(f.id, "notes/storage.md")).rejects.toThrow();
    await expect(seam.recordLink(f.id, "notes/storage.md")).rejects.toThrow();
    await seam.checkLink(f.id, "notes/other.md");
  } finally { seam.close(); }
}, 30_000);

test("patterns match compatibility forms of an entry's text too (#499 AC1)", async () => {
  const f = await fixture({ sharded: true }), store = openShardStore({ memoryDir: f.memoryDir, project, deferPromotions: true });
  const wide = store.note({ ...lesson, title: "Compatibility lesson", text: "The synthetic code ＡＢ-12 is written in fullwidth letters." }); store.close();
  const ids = async (pattern: string) => (await allProjectCandidates({ env: f.env, piiPatterns: [pattern] })).projects.flatMap(group => group.candidates.map(c => c.id));
  expect(await ids("XY-[0-9]{2}")).toContain(wide);
  expect(await ids("AB-[0-9]{2}")).not.toContain(wide);
});

test("a change of the home's policy between two projects ends the listing (#494)", async () => {
  const f = await fixture({ sharded: true }), file = join(f.memoryDir, "amem.config.json");
  const store = openShardStore({ memoryDir: f.memoryDir, project: absent, deferPromotions: true });
  store.note({ ...lesson, project: absent, title: "First lesson", text: "A synthetic lesson of the project that is read first." }); store.close();
  const close = MemoryStore.prototype.close;
  // The first project's store closes after its entries were screened and before the second project is opened.
  const spy = spyOn(MemoryStore.prototype, "close").mockImplementation(function (this: MemoryStore) { if (!existsSync(file)) writeFileSync(file, JSON.stringify({ piiPatterns: ["First lesson"] })); return close.call(this); });
  try { await expect(listPromotionCandidates({ env: f.env, allProjects: true })).rejects.toThrow("changed during the listing"); } finally { spy.mockRestore(); }
  expect((await listPromotionCandidates({ env: f.env, allProjects: true })).projects.map(group => group.project)).toEqual([project]);
});

test("a listing over all projects names a project it could not read and keeps the others (#494 AC2)", async () => {
  const f = await fixture({ sharded: true }), broken = "github.com/synthetic/broken-lab";
  const store = openShardStore({ memoryDir: f.memoryDir, project: broken, deferPromotions: true });
  store.note({ ...lesson, project: broken, title: "Unreachable lesson", text: "A synthetic lesson in a shard that loses its descriptor." }); store.close();
  rmSync(join(shardDir(f.memoryDir, broken), "generation.json"));
  const before = tree(f.memoryDir), list = await listPromotionCandidates({ env: f.env, allProjects: true });
  expect(list.projects.map(group => group.project)).toEqual([project]);
  expect(list.skipped).toEqual([{ project: broken, cause: "curated-unavailable", remedy: expect.stringContaining("amem doctor") }]);
  const shown = await f.run(["promote-from-amem", "mine", "--all-projects"]);
  expect(shown.code).toBe(0);
  for (const part of [broken, "curated-unavailable", "amem doctor", f.id]) expect(shown.text).toContain(part);
  expect(JSON.parse((await f.run(["promote-from-amem", "mine", "--all-projects", "--json"])).text)).toEqual(list);
  expect(renderCandidates({ projects: [], skipped: list.skipped! }, PLAIN, { argv: [], positional: ["mine"] })).toContain(broken);
  expect(tree(f.memoryDir)).toEqual(before);
});

test("the title that an untitled entry gets from its text is matched too (#499 AC1)", async () => {
  const f = await fixture({ sharded: true }), store = openShardStore({ memoryDir: f.memoryDir, project, deferPromotions: true }), options = { env: f.env, project };
  const { title: _, ...untitled } = lesson, id = store.note({ ...untitled, text: "Keep the synthetic Harbor\nPlan short. Later sentences stay out of the title." }); store.close();
  const listed = async (pattern: string) => (await listPromotionCandidates({ ...options, piiPatterns: [pattern] })).projects[0]!.candidates.find(c => c.id === id)?.title;
  expect(await listed("no such [0-9]+ text")).toBe("Keep the synthetic Harbor Plan short.");
  for (const pattern of ["Harbor P[a-z]+", "Plan short\\.$"]) {
    expect(await listed(pattern)).toBeUndefined();
    const seam = await openAmem({ ...options, piiPatterns: [pattern] });
    try { expect(await seam.entry(id)).toBeUndefined(); await expect(seam.checkLink(id, "notes/other.md")).rejects.toThrow(); } finally { seam.close(); }
  }
});

test("patterns also match what a draft makes out of an entry (#499 AC1)", async () => {
  const f = await fixture({ sharded: true }), store = openShardStore({ memoryDir: f.memoryDir, project, deferPromotions: true }), options = { env: f.env, project };
  const note = (value: object) => store.note({ ...lesson, ...value } as Parameters<typeof store.note>[0]);
  const fix = note({ kind: "finding", title: "fix: synthetic stale lock", text: "the synthetic lock outlives its owner -> compare the owner first", about: ["path:src/lock.ts", "symbol:open@src/lock.ts"] });
  const fail = note({ kind: "fail", title: "Synthetic failed approach", text: "Approach: Harbor Plan\nSymptom: nothing moves\nCause: an old list\nEvidence: src/harbor.ts\nRetry when: the list is new" });
  const tab = note({ title: "Short Lantern\tList", text: "An unrelated synthetic body for the title with a tab." });
  store.close();
  const cases: [string, string][] = [["lock[.]ts#op[a-z]+", fix], ["^compare the owner [a-z]+$", fix], ["^Harbor P[a-z]+$", fail], ["Lantern L[a-z]+", tab]];
  const all = (await listPromotionCandidates(options)).projects[0]!.candidates.map(c => c.id).sort();
  for (const [pattern, id] of cases) {
    expect((await listPromotionCandidates({ ...options, piiPatterns: [pattern] })).projects[0]!.candidates.map(c => c.id).sort()).toEqual(all.filter(other => other !== id));
    const seam = await openAmem({ ...options, piiPatterns: [pattern] });
    try { expect(await seam.entry(id)).toBeUndefined(); await expect(seam.checkLink(id, "notes/other.md")).rejects.toThrow(); } finally { seam.close(); }
  }
});

test("the memory home's own policy also matches what promotion makes out of an entry (#504 AC5)", async () => {
  const f = await fixture({ sharded: true }), store = openShardStore({ memoryDir: f.memoryDir, project, deferPromotions: true }), options = { env: f.env, project };
  const { title: _, ...untitled } = lesson, id = store.note({ ...untitled, text: "Keep the synthetic Harbor\nPlan short. Later sentences stay out of the title." });
  const listed = async () => (await listPromotionCandidates(options)).projects[0]!.candidates.map(c => c.id).sort(), all = await listed();
  store.close();
  expect(all).toContain(id);
  writeFileSync(join(f.memoryDir, "amem.config.json"), JSON.stringify({ piiPatterns: ["harbor plan"] }));
  expect(await listed()).toEqual(all.filter(other => other !== id));
  const seam = await openAmem(options);
  try { expect(await seam.entry(id)).toBeUndefined(); await expect(seam.checkLink(id, "notes/other.md")).rejects.toThrow(); } finally { seam.close(); }
  // A deny path applies to the same texts and leaves the others alone.
  for (const [path, left] of [["harbor plan", all.filter(other => other !== id)], ["Client Files/sealed", all]] as const) {
    writeFileSync(join(f.memoryDir, "amem.config.json"), JSON.stringify({ denyPaths: [path] }));
    expect(await listed()).toEqual([...left]);
  }
});

test("the console leaves out a candidate whose cut title matches, before its limit (#504 AC3)", async () => {
  const f = await fixture({ sharded: true }), store = openShardStore({ memoryDir: f.memoryDir, project, deferPromotions: true });
  const head = `${"Synthetic words ".repeat(12)}`.slice(0, 149), title = `${head}Harbor Plan stays longer`;
  const id = store.note({ ...lesson, title, text: "An unrelated synthetic body for the long title." }); store.close();
  const shown = async (limit: number, piiPatterns?: string[]) => (await consoleCandidates({ env: f.env, limit, piiPatterns })).projects.flatMap(p => p.candidates);
  const all = await shown(50), cut = createPromoteSnapshot(() => 1, async () => ({ projects: [{ project, candidates: all }] }));
  expect(JSON.stringify(await cut.snapshot({}))).toContain(`${head}Harbor Plan"`);
  const pattern = ["Harbor P[a-z]+$"];
  expect((await shown(50, pattern)).map(c => c.id)).toEqual(all.map(c => c.id).filter(other => other !== id));
  expect(await shown(1, pattern)).toHaveLength(1);
  expect((await listPromotionCandidates({ env: f.env, project, piiPatterns: pattern, titleChars: 160 })).projects[0]!.candidates.map(c => c.id)).not.toContain(id);
  // The command line shows the whole title, which does not match.
  expect((await listPromotionCandidates({ env: f.env, project, piiPatterns: pattern })).projects[0]!.candidates.map(c => c.id)).toContain(id);
});

test("a log of renamed projects that cannot be read ends promotion (#504 AC4)", async () => {
  const f = await fixture({ sharded: true });
  mkdirSync(join(f.memoryDir, "aliases.jsonl"));
  for (const which of [{ project }, { allProjects: true }]) await expect(listPromotionCandidates({ env: f.env, ...which })).rejects.toThrow("cannot be read; check that it is a regular file");
});

test("--project names the project it read by its current key, also when the patterns withhold every entry (#499)", async () => {
  const f = await fixture({ sharded: true });
  appendAlias(f.memoryDir, { alias: project, key: renamed, actor: "person", machine: "synthetic" });
  expect(await listPromotionCandidates({ env: f.env, project, piiPatterns: ["renamed-l[a-z]b"] })).toEqual({ projects: [{ project: renamed, candidates: [] }] });
});

test("a skipped project whose key the patterns withhold is named by the shard that failed (#499 AC1, #502)", async () => {
  const f = await fixture({ sharded: true }), dir = shardDir(f.memoryDir, project);
  const skipped = async (piiPatterns: string[]) => (await allProjectCandidates({ env: f.env, piiPatterns })).skipped;
  rmSync(join(dir, "generation.json"));
  expect(await skipped([])).toEqual([{ project, cause: "curated-unavailable", remedy: expect.stringContaining("amem doctor") }]);
  for (const pattern of ["promo-l[a-z]b$", "PROMO-LAB"]) expect(await skipped([pattern])).toEqual([{ project: relative(f.memoryDir, dir), cause: "curated-unavailable", remedy: "Run amem doctor: a memory shard that it needs has lost its generation.json." }]);
});

const rename = (memoryDir: string, ...older: string[]) => { for (const alias of older) appendAlias(memoryDir, { alias, key: renamed, actor: "person", machine: "synthetic" }); };
const named = (name: string) => ({ project: name, cause: "curated-unavailable", remedy: expect.stringMatching(/^[A-Z].*\.$/) });
/** The skipped list of all projects, with the renamed project's key withheld when asked. */
const skippedOf = async (f: { env: Record<string, string> }, withheld = false, version?: string) =>
  (await allProjectCandidates({ env: f.env, version, piiPatterns: withheld ? ["renamed-l[a-z]b"] : [] })).skipped;

test("a renamed project with only an unreadable older shard is skipped under its current key (#502 AC1)", async () => {
  const f = await fixture({ sharded: true }), old = shardDir(f.memoryDir, project);
  rename(f.memoryDir, project);
  expect(await skippedOf(f)).toEqual([]);
  if (process.getuid?.() !== 0) {
    chmodSync(old, 0o000);
    try { expect(await skippedOf(f)).toEqual([named(renamed)]); } finally { chmodSync(old, 0o700); }
  }
  rmSync(join(old, "project.json"));
  expect(await skippedOf(f)).toEqual([named(renamed)]);
  rmSync(join(old, "generation.json"));
  expect(await skippedOf(f)).toEqual([named(renamed)]);
});

test("a shard whose key cannot be learned is skipped by its directory, one that only captured is not (#502 AC2)", async () => {
  const f = await fixture({ sharded: true }), dir = shardDir(f.memoryDir, project), captured = shardDir(f.memoryDir, absent);
  new CaptureStore({ memoryDir: f.memoryDir, project: absent }).close();
  rmSync(join(captured, "project.json")); rmSync(join(dir, "project.json"));
  const list = await listPromotionCandidates({ env: f.env, allProjects: true });
  expect(list).toEqual({ projects: [], skipped: [{ ...named(relative(f.memoryDir, dir)), remedy: expect.stringContaining("project.json") }] });
  // A project that the person archived or forgot stays out.
  for (const op of ["archive", "forget"] as const) {
    const g = await fixture({ sharded: true });
    appendLifecycle(g.memoryDir, { op, key: project, actor: "person", machine: "synthetic" });
    rmSync(join(shardDir(g.memoryDir, project), "project.json"));
    expect(await listPromotionCandidates({ env: g.env, allProjects: true })).toEqual({ projects: [] });
  }
});

test("with a withheld key the shard that failed is named, and none when the failure is no shard's (#502 AC3, AC4)", async () => {
  for (const damaged of ["older", "current"] as const) for (const file of ["project.json", "generation.json"]) {
    const f = await fixture({ sharded: true });
    openShardStore({ memoryDir: f.memoryDir, project: renamed, deferPromotions: true }).close();
    rename(f.memoryDir, project);
    const dir = shardDir(f.memoryDir, damaged === "older" ? project : renamed);
    rmSync(join(dir, file));
    expect(await skippedOf(f, true)).toEqual([named(relative(f.memoryDir, dir))]);
    expect(await skippedOf(f)).toEqual([named(renamed)]);
  }
  // A file that agent-mem does not read says nothing about the current shard.
  if (process.getuid?.() !== 0) {
    const f = await fixture({ sharded: true }), old = shardDir(f.memoryDir, project);
    openShardStore({ memoryDir: f.memoryDir, project: renamed, deferPromotions: true }).close();
    rename(f.memoryDir, project);
    const log = join(shardDir(f.memoryDir, renamed), "log"); mkdirSync(log, { recursive: true });
    writeFileSync(join(log, "ignored.bak"), "x", { mode: 0o000 }); rmSync(join(old, "project.json"));
    expect(await skippedOf(f, true)).toEqual([named(relative(f.memoryDir, old))]);
  }
  // Both shards are healthy, but this agent-mem cannot merge them.
  const f = await fixture({ sharded: true });
  openShardStore({ memoryDir: f.memoryDir, project: renamed, deferPromotions: true }).close();
  rename(f.memoryDir, project);
  expect(await skippedOf(f, true, "0.51.0")).toEqual([{ project: "(withheld)", cause: "curated-unavailable", remedy: "Update agent-mem to 0.52.0 or later." }]);
  // The same next step when the pattern or an older key is a word of it, and when a shard is damaged as well.
  rename(f.memoryDir, "agent-mem");
  writeFileSync(join(shardDir(f.memoryDir, project), "machine.json"), "{broken");
  expect((await allProjectCandidates({ env: f.env, version: "0.51.0", piiPatterns: ["renamed-l[a-z]b", "agent-mem"] })).skipped).toEqual([{ project: "(withheld)", cause: "curated-unavailable", remedy: "Update agent-mem to 0.52.0 or later." }]);
  // Each store can be read, but not the project's together with the shared one.
  const g = await fixture({ sharded: true }), read = MemoryStore.prototype.vaultEntries;
  const spy = spyOn(MemoryStore.prototype, "vaultEntries").mockImplementation(function (this: MemoryStore, key: string) { if (this.profile.shardKey === project) throw new Error("too many entries together"); return read.call(this, key); });
  try { expect((await allProjectCandidates({ env: g.env, piiPatterns: ["promo-l[a-z]b"] })).skipped).toEqual([{ project: "(withheld)", cause: "curated-unavailable", remedy: "Run amem doctor." }]); } finally { spy.mockRestore(); }
});

// Damage inside the older shard, which the current one is not named for, also in a home that has no shared shard yet.
for (const shared of [true, false]) test(`damage inside an older shard names that shard, ${shared ? "with" : "without"} a shared one (#502 AC3, AC4)`, async () => {
  const damage: [file: string, content: string | undefined][] = [["generation-seal.json", "{broken"], ["machine.json", "{}"], ["project.json", JSON.stringify({ key: project })], ["machine.json", undefined], ["log", undefined]];
  for (const [file, content] of damage) {
    const f = await fixture({ sharded: true }), dir = shardDir(f.memoryDir, project), path = join(dir, file);
    openShardStore({ memoryDir: f.memoryDir, project: renamed, deferPromotions: true }).close();
    rename(f.memoryDir, project);
    if (content !== undefined) writeFileSync(path, content);
    else { const moved = join(f.root, "moved"); if (existsSync(path)) renameSync(path, moved); else mkdirSync(moved); symlinkSync(moved, path); }
    if (!shared) rmSync(join(f.memoryDir, "user"), { recursive: true });
    expect([file, shared, await skippedOf(f, true)]).toEqual([file, shared, [{ ...named(relative(f.memoryDir, dir)), remedy: "Run amem doctor." }]]);
  }
});

test("the directory and the next step are of the same shard (#502 AC4)", async () => {
  const f = await fixture({ sharded: true }), old = shardDir(f.memoryDir, project), moved = join(f.root, "moved");
  openShardStore({ memoryDir: f.memoryDir, project: renamed, deferPromotions: true }).close();
  rename(f.memoryDir, project);
  renameSync(old, moved); symlinkSync(moved, old); rmSync(join(shardDir(f.memoryDir, renamed), "project.json"));
  expect(await skippedOf(f, true)).toEqual([{ ...named(relative(f.memoryDir, shardDir(f.memoryDir, renamed))), remedy: "Run amem doctor." }]);
});

test("the listing does not read the alias log again for every older key (#502)", async () => {
  const f = await fixture({ sharded: true }), log = join(f.memoryDir, "aliases.jsonl");
  const reads = async () => { const spy = spyOn(fs, "readFileSync"); try { await allProjectCandidates({ env: f.env }); return spy.mock.calls.filter(([path]) => String(path) === log).length; } finally { spy.mockRestore(); } };
  const add = (from: number, to: number) => { for (let i = from; i < to; i++) appendAlias(f.memoryDir, { alias: `${absent}-old-${i}`, key: `${absent}-${i}`, actor: "person", machine: "synthetic" }); };
  add(0, 1); const one = await reads(); add(1, 12);
  expect([one > 0, await reads()]).toEqual([true, one]);
  // Older keys of one project with entries.
  const more = (from: number, to: number) => { for (let i = from; i < to; i++) rename(f.memoryDir, `${absent}-was-${i}`, project); };
  more(0, 1); const first = await reads(); more(1, 12);
  expect(await reads()).toBe(first);
});

test("an archived older key is never the reported directory (#502 AC5)", async () => {
  const f = await fixture({ sharded: true }), archived = shardDir(f.memoryDir, absent), failed = shardDir(f.memoryDir, project);
  openShardStore({ memoryDir: f.memoryDir, project: absent, deferPromotions: true }).close();
  appendLifecycle(f.memoryDir, { op: "archive", key: absent, actor: "person", machine: "synthetic" });
  rename(f.memoryDir, absent, project);
  rmSync(join(archived, "project.json"));
  for (const withheld of [false, true]) expect(await skippedOf(f, withheld)).toEqual([]);
  rmSync(join(failed, "generation.json"));
  expect(await skippedOf(f, true)).toEqual([named(relative(f.memoryDir, failed))]);
});

test("a linked shard is reported and not followed, and a linked projects directory ends the command (#502 AC6)", async () => {
  const f = await fixture({ sharded: true }), dir = shardDir(f.memoryDir, project), outside = join(f.root, "outside");
  renameSync(dir, outside); symlinkSync(outside, dir);
  const before = tree(outside), link = { remedy: expect.stringContaining("symbolic link") };
  const calls = (["readFileSync", "openSync", "readdirSync", "opendirSync"] as const).map(name => spyOn(fs, name));
  const through = () => calls.flatMap(spy => spy.mock.calls.map(([path]) => String(path))).filter(path => path.startsWith(dir) || path.startsWith(outside));
  expect(await listPromotionCandidates({ env: f.env, allProjects: true })).toEqual({ projects: [], skipped: [{ ...named(relative(f.memoryDir, dir)), ...link }] });
  // With a key from the alias log the project is named; an empty or missing target is not taken for a project without entries.
  rename(f.memoryDir, project);
  expect(await skippedOf(f)).toEqual([{ ...named(renamed), ...link }]);
  expect(await skippedOf(f, true)).toEqual([{ ...named(relative(f.memoryDir, dir)), ...link }]);
  await expect(openAmem({ env: f.env, project: renamed })).rejects.toThrow("symbolic link");
  expect([calls.slice(0, 3).map(spy => spy.mock.calls.length > 0), through()]).toEqual([[true, true, true], []]);
  for (const spy of calls) spy.mockRestore();
  expect(tree(outside)).toEqual(before);
  rmSync(outside, { recursive: true });
  expect(await skippedOf(f)).toEqual([named(renamed)]);
  const g = await fixture({ sharded: true }), moved = join(g.root, "moved");
  renameSync(join(g.memoryDir, "projects"), moved); symlinkSync(moved, join(g.memoryDir, "projects"));
  for (const which of [{ project }, { allProjects: true }]) await expect(listPromotionCandidates({ env: g.env, ...which })).rejects.toThrow("projects directory of this memory home is a symbolic link");
});

test("--link-to accepts a note that starts with Korean text or a BOM (#489 AC2)", async () => {
  const f = await fixture(), options = { env: f.env, project };
  writeFileSync(join(f.vault, "notes", "korean.md"), "한국어로 시작하는 합성 노트.\n");
  writeFileSync(join(f.vault, "notes", "marked.md"), "\uFEFF---\ntype: insight\ndescription: Synthetic note with a byte order mark.\n---\n# Marked\n");
  for (const [linkTo, id] of [["korean", f.id], ["notes/marked.md", f.other]] as const) {
    const request = { vault: "mine", id, linkTo }, path = `notes/${linkTo.replace(/^notes\/|\.md$/g, "")}.md`;
    const preview = await promoteFromAmem(f.home, request, options);
    expect(preview).toMatchObject({ ok: true, preview: true, action: "link", path, alreadyLinked: false });
    expect(await promoteFromAmem(f.home, { ...request, confirm: true, fingerprint: preview.fingerprint }, options)).toMatchObject({ ok: true, applied: true, linked: path });
  }
});

test("an entry linked to several notes reports each link, and a repeated confirm changes nothing (#489 AC3)", async () => {
  const f = await fixture(), options = { env: f.env, project }, links = () => {
    const store = new MemoryStore({ memoryDir: f.memoryDir, deferPromotions: true });
    try { return store.vaultLinks(project).length; } finally { store.close(); }
  };
  for (const name of ["first", "second", "third"]) writeFileSync(join(f.vault, "notes", `${name}.md`), `---\ntype: insight\ndescription: Synthetic ${name} note.\n---\n# ${name}\n`);
  for (const linkTo of ["first", "second", "third"]) {
    const request = { vault: "mine", id: f.id, linkTo }, preview = await promoteFromAmem(f.home, request, options);
    expect(preview).toMatchObject({ ok: true, alreadyLinked: false });
    expect(await promoteFromAmem(f.home, { ...request, confirm: true, fingerprint: preview.fingerprint }, options)).toMatchObject({ ok: true, applied: true });
    // The first link stays first, so from the second note on the same confirm can be repeated as it is.
    if (linkTo !== "first") expect(await promoteFromAmem(f.home, { ...request, confirm: true, fingerprint: preview.fingerprint }, options)).toMatchObject({ ok: true, applied: false, alreadyLinked: true });
  }
  expect(links()).toBe(3);
  for (const linkTo of ["first", "second", "third"]) {
    const request = { vault: "mine", id: f.id, linkTo }, path = `notes/${linkTo}.md`, preview = await promoteFromAmem(f.home, request, options);
    expect(preview).toMatchObject({ ok: true, preview: true, alreadyLinked: true, linked: path });
    expect(await promoteFromAmem(f.home, { ...request, confirm: true, fingerprint: preview.fingerprint }, options)).toMatchObject({ ok: true, applied: false, alreadyLinked: true, linked: path });
  }
  expect(links()).toBe(3);
});

test("a note path agent-mem refuses to link is refused before anything is written (#489 AC4)", async () => {
  const f = await fixture(), options = { env: f.env, project }, file = join(f.home, CONFIG_FILE), config = JSON.parse(readFileSync(file, "utf8"));
  config.piiPatterns = ["hidden-name"]; writeFileSync(file, JSON.stringify(config));
  writeFileSync(join(f.vault, "notes", "hidden-name.md"), "---\ntype: insight\ndescription: Synthetic existing note.\n---\n# Existing\n");
  const notes = tree(f.vault);
  for (const extra of [{ stem: "about-hidden-name" }, { linkTo: "hidden-name" }]) for (const confirm of [false, true]) {
    const result = await promoteFromAmem(f.home, { vault: "mine", id: f.id, ...f.meta, ...extra, confirm }, options);
    expect(result).toMatchObject({ ok: false, applied: false, issues: [{ code: "AMEM", message: expect.stringContaining("another stem") }] });
    expect(result.fingerprint).toBeUndefined();
  }
  expect(tree(f.vault)).toEqual(notes);
  expect(await promoteFromAmem(f.home, { vault: "mine", id: f.id, ...f.meta }, options)).toMatchObject({ ok: true, preview: true });
  // The check is agent-mem's own: what it refuses here it refuses when the link is recorded.
  const store = new MemoryStore({ memoryDir: f.memoryDir, deferPromotions: true });
  try {
    expect(store.vaultLinks(project)).toEqual([]);
    await expect(recordVaultLink(store, f.id, "notes/about-hidden-name.md", { project, policy: createStandalonePolicy({ piiPatterns: ["hidden-name"] }) })).rejects.toThrow();
  } finally { store.close(); }
});

test("a saved link is refused too once the policy rejects its path (#489 AC4)", async () => {
  const f = await fixture(), options = { env: f.env, project }, file = join(f.home, CONFIG_FILE);
  writeFileSync(join(f.vault, "notes", "later-hidden.md"), "---\ntype: insight\ndescription: Synthetic existing note.\n---\n# Existing\n");
  const request = { vault: "mine", id: f.id, linkTo: "later-hidden" }, preview = await promoteFromAmem(f.home, request, options);
  const confirm = { ...request, confirm: true, fingerprint: preview.fingerprint };
  expect(await promoteFromAmem(f.home, confirm, options)).toMatchObject({ ok: true, applied: true });
  expect(await promoteFromAmem(f.home, request, options)).toMatchObject({ ok: true, alreadyLinked: true });
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), piiPatterns: ["later-hidden"] }));
  for (const attempt of [request, confirm]) expect(await promoteFromAmem(f.home, attempt, options)).toMatchObject({ ok: false, applied: false, issues: [{ code: "AMEM", message: expect.stringContaining("another stem") }] });
});

test("a seam without checkLink asks for an adapter update, not for another note name (#489)", async () => {
  const f = await fixture();
  const seam: SeamFactory = async options => Object.assign(await openAmem(options), { checkLink: undefined as never });
  await expect(promoteFromAmem(f.home, { vault: "mine", id: f.id, ...f.meta }, { env: f.env, project, seam })).rejects.toThrow(/update the adapter/);
});

test("shared-v1 (non-generation) memory refuses promotion and listing", async () => {
  const f = await fixture({ generation: false });
  await expect(listPromotionCandidates({ env: f.env, project })).rejects.toThrow("generation");
  await expect(promoteFromAmem(f.home, { vault: "mine", id: f.id }, { env: f.env, project })).rejects.toThrow("generation");
});

test("CLI is non-TTY and agent-runnable: list, preview, --body -, confirm", async () => {
  const f = await fixture();
  const list = await f.run(["promote-from-amem", "mine", "--project", project, "--json"]);
  expect(JSON.parse(list.text).projects[0].candidates.length).toBe(2);
  const bodyFile = join(f.root, "body.md");
  writeFileSync(bodyFile, "# Prefer explicit generation witnesses\n\nCustom body.\n\n## Topics\n\n- [[storage]]\n");
  const args = ["promote-from-amem", "mine", `mem:${f.id}`, "--project", project, "--type", "decision", "--domain", "research", "--topics", "storage", "--stem", "explicit-generation-witnesses", "--body", bodyFile, "--json"];
  const preview = JSON.parse((await f.run(args)).text);
  expect(preview).toMatchObject({ ok: true, preview: true });
  expect(preview.text).toContain("Custom body.");
  const done = await f.run([...args, "--confirm", "--fingerprint", preview.fingerprint]);
  expect(done.code).toBe(0);
  expect(readFileSync(join(f.vault, "notes", "explicit-generation-witnesses.md"), "utf8")).toContain("Custom body.");
  // --edit without a TTY is a no-op: never blocks, never opens an editor.
  const edit = await runAsync(["promote-from-amem", "mine", f.other, "--project", project, "--edit", "--type", "insight", "--domain", "research", "--topics", "storage", "--json"], { ...f.env, EDITOR: "false" }, { stdinIsTTY: false });
  expect(JSON.parse(edit.text)).toMatchObject({ preview: true });
  await expect(f.run(["promote-from-amem", "mine", f.id, "--all-projects"])).rejects.toThrow();
  const bin = Bun.spawnSync([process.execPath, "bin/vmem.js", "promote-from-amem", "mine", "--project", project, "--json"], { env: { ...process.env, ...f.env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  expect(bin.exitCode).toBe(0);
  expect(JSON.parse(bin.stdout.toString()).projects[0].candidates).toHaveLength(1);
});

test("MCP and CLI report a failed link-only step as LINK, absent or unconfirmed, never as a refusal (#487 AC1)", async () => {
  for (const cli of [false, true]) for (const readable of [true, false]) {
    const f = await fixture();
    writeFileSync(join(f.vault, "notes/rollout-checklist.md"), EXISTING);
    const server = createVaultMcp(f.home, f.env);
    const args = { vault: "mine", id: `mem:${f.id}`, project, linkTo: "rollout-checklist" };
    const preview = await server.handlers.vmem_promote_from_amem!(args) as any;
    const links = spyOn(MemoryStore.prototype, "vaultLinks");
    const record = spyOn(MemoryStore.prototype, "recordVaultLink").mockImplementation(() => {
      if (!readable) links.mockImplementation(() => { throw new Error("injected read failure"); });
      throw new Error("injected link failure");
    });
    try {
      let result: any;
      if (cli) {
        const done = await f.run(["promote-from-amem", "mine", args.id, "--project", project, "--link-to", args.linkTo, "--confirm", "--fingerprint", preview.fingerprint, "--json"]);
        expect(done.code).toBe(1);
        result = JSON.parse(done.text);
      } else result = await server.handlers.vmem_promote_from_amem!({ ...args, confirm: true, fingerprint: preview.fingerprint });
      // agent-mem's vault-promote reads `applied: false` as proof that nothing was saved, so an unknown outcome must not say it.
      expect(result).toMatchObject({ ok: false, applied: readable ? false : null, action: "link", issues: [{ code: "LINK" }] });
      expect(result.refused).toBeUndefined();
      expect(result.issues[0].message).toContain(readable ? "was not recorded" : "could not be confirmed");
    } finally { record.mockRestore(); links.mockRestore(); }
  }
});

test("MCP vmem_promote_from_amem is two-step with a current fingerprint and requires write=mcp", async () => {
  const f = await fixture();
  const server = createVaultMcp(f.home, f.env), input = new PassThrough(), output = new PassThrough(); let text = "";
  output.on("data", c => { text += c; });
  const done = serveMcp({ tools: server.tools, handlers: server.handlers, input, output });
  const send = (frame: object) => input.write(JSON.stringify(frame) + "\n");
  send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: {} } });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  const args = { id: f.id, project, type: "decision", domain: "research", topics: ["storage"], stem: "explicit-generation-witnesses" };
  send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "vmem_promote_from_amem", arguments: args } });
  send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "vmem_promote_from_amem", arguments: { ...args, confirm: true } } });
  input.end(); await done;
  const [, first, second] = text.trim().split("\n").map(l => JSON.parse(l)), preview = JSON.parse(first.result.content[0].text);
  expect(preview).toMatchObject({ ok: true, preview: true });
  expect(JSON.parse(second.result.content[0].text)).toMatchObject({ refused: true, issues: [{ code: "V09" }] });
  const confirmed = await server.handlers.vmem_promote_from_amem!({ ...args, confirm: true, fingerprint: preview.fingerprint }) as any;
  expect(confirmed).toMatchObject({ ok: true, applied: true });
  expect(readLog(f.home, { vault: "mine" }).lines).toHaveLength(1);
});

test("the agent-mem root loads only through the seam and only when promotion runs", () => {
  const probe = (code: string) => Bun.spawnSync([process.execPath, "-e", code], { stdout: "pipe", stderr: "pipe" }).stdout.toString().trim();
  const loaded = `Object.keys(require.cache).filter(k => /@staix\\/agent-mem\\/src\\/(index|memory\\/store)\\.ts$/.test(k)).length`;
  expect(probe(`await import("./src/cli.ts"); await import("./src/mcp-vault.ts"); await import("./src/promote.ts"); console.log(${loaded})`)).toBe("0");
  expect(probe(`await import("./src/amem/seam.ts"); console.log(${loaded})`)).toBe("0");
  expect(probe(`const s = await import("./src/amem/seam.ts"); await s.openAmem({ env: { AMEM_HOME: "/nonexistent-vmem-probe" }, project: "x/y" }).catch(() => {}); console.log(${loaded} > 0 ? 1 : 0)`)).toBe("1");
});

const entry = (kind: string, title: string | null, text: string, about: string[] = []) => ({ id: "c".repeat(32), project, kind, title, text, about, at: "2026-11-13T00:00:00.000Z" });
const sections = (text: string) => [...text.matchAll(/^## (.+)$/gm)].map(match => match[1]);
test("#222 a fix-titled finding drafts as a method with Cause, Fix and Anchors", () => {
  const draft = draftNote(entry("finding", "fix: stale lock -> clear on open", "stale lock after crash -> clear the lock on open", ["path:src/lock.ts", "symbol:open@src/lock.ts", "path:src/cli.ts"]), {});
  expect(draft.frontmatter).toMatchObject({ type: "method", title: "fix: stale lock -> clear on open", description: "stale lock after crash" });
  expect(sections(draft.text)).toEqual(["Cause", "Fix", "Anchors", "Relevant Notes", "Topics"]);
  expect(draft.text).toContain("## Cause\n\nstale lock after crash\n\n## Fix\n\nclear the lock on open\n\n## Anchors\n\n- src/lock.ts#open\n- src/cli.ts\n\n## Relevant Notes\n\n\n## Topics");
});
test("#222 a Record-derived fail note drops empty fields and anchors its Evidence already lists", () => {
  const text = "Approach: \nSymptom: queue stalls under load\nCause: \nEvidence: src/queue.ts#drain\nRetry when: retry after the queue drains";
  const draft = draftNote(entry("fail", "queue stalls under load", text, ["path:src/queue.ts", "symbol:drain@src/queue.ts", "path:src/extra.ts"]), {});
  expect(draft.frontmatter).toMatchObject({ type: "method", description: "queue stalls under load" });
  expect(sections(draft.text)).toEqual(["Symptom", "Evidence", "Retry when", "Anchors", "Relevant Notes", "Topics"]);
  expect(draft.text).toContain("## Anchors\n\n- src/extra.ts\n\n");
  expect(draft.text).not.toContain("Approach");
});
test("#222 anchors keep paths and symbols that contain @", () => {
  const about = ["path:node_modules/@scope/pkg/index.ts", "symbol:load@v2@node_modules/@scope/pkg/index.ts", "path:docs/a@b.md", "symbol:orphan@nowhere.ts"];
  const draft = draftNote(entry("finding", "fix: scoped import", "wrong scoped import -> pin the scope", about), {});
  expect(draft.text).toContain("## Anchors\n\n- node_modules/@scope/pkg/index.ts#load@v2\n- docs/a@b.md\n- symbol:orphan@nowhere.ts\n\n");
});
test("#222 other entries draft as before and explicit metadata wins", () => {
  const plain = draftNote(entry("finding", "fix: no arrow here", "a finding without the record arrow", ["path:src/a.ts"]), {});
  expect(plain.frontmatter.type).toBe("insight");
  expect(plain.text).toContain("# fix: no arrow here\n\na finding without the record arrow\n\n## Relevant Notes\n\n- path:src/a.ts\n");
  for (const kind of ["decision", "contract", "finding"]) expect(sections(draftNote(entry(kind, "Plain", "a -> b"), {}).text)).toEqual(["Relevant Notes", "Topics"]);
  expect(draftNote(entry("fail", "free text", "a fail note that is not labelled"), {}).frontmatter.type).toBe("method");
  const fix = entry("finding", "fix: x", "cause text -> fix text");
  expect(draftNote(fix, { type: "insight" }).frontmatter.type).toBe("insight");
  expect(draftNote(fix, { body: "# Own\n\nOwn body.\n" }).text).toContain("# Own\n\nOwn body.\n");
});
test("#222 a promote preview on a fixture home shows the structured fix draft", async () => {
  const f = await fixture();
  const store = new MemoryStore({ memoryDir: f.memoryDir, deferPromotions: true });
  const id = store.note({ ...lesson, kind: "finding", title: "fix: lock left behind after crash", text: "lock left behind after crash -> clear stale locks on open", about: ["path:src/lock.ts", "symbol:open@src/lock.ts"] });
  store.close();
  const preview = await promoteFromAmem(f.home, { vault: "mine", id, domain: "research", topics: ["storage"], stem: "stale-lock-fix" }, { env: f.env, project });
  expect(preview).toMatchObject({ ok: true, preview: true, applied: false });
  expect(parseFrontmatter(preview.text!).data).toMatchObject({ type: "method" });
  expect(preview.text!).toContain("## Cause\n\nlock left behind after crash\n\n## Fix\n\nclear stale locks on open\n\n## Anchors\n\n- src/lock.ts#open\n");
});
