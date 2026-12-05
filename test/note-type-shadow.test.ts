import { serve } from "@staix/agent-decide";
import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../src/cli.ts";
import { CONFIG_FILE, CONFIG_VERSION, parseConfig, type VaultSpec } from "../src/config.ts";
import { addVault, loadRegistry, setVaultPii } from "../src/registry.ts";
import { applyWrite } from "../src/writer.ts";
import { noteTypeStatus } from "../src/note-type-shadow.ts";
import type { WriteOp } from "../src/write-types.ts";

const roots: string[] = [];
const sockets: Bun.Server<undefined>[] = [];
let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  restore = undefined;
  for (const server of sockets.splice(0)) server.stop(true);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture(kind: VaultSpec["kind"] = "org", enabled = false, pii?: VaultSpec["pii"]) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vmem-shadow-"))); roots.push(root);
  const home = join(root, "home"), path = join(root, "vault");
  mkdirSync(join(path, "notes"), { recursive: true });
  writeFileSync(join(path, "notes", "research.md"), "---\ntype: moc\ndescription: Synthetic topic.\n---\n# Research\n");
  const vault = addVault(home, { id: "test", path, kind, write: "mcp", ...(enabled ? { decide: { noteType: "shadow" } } : {}), ...(pii === undefined ? {} : { pii }) });
  const config = () => loadRegistry(home);
  const status = () => noteTypeStatus(home, config().vaults[0]!, config());
  const operation = (op: WriteOp, dryRun = false) => applyWrite(home, { vault: "test", operation: op, dryRun }, { now: new Date("2026-12-05T00:00:00Z") });
  return { home, path, vault, config, status, operation };
}
function create(stem = "synthetic-note", type = "insight", domain = "research", body?: string): Extract<WriteOp, { op: "create" }> {
  return { op: "create", path: stem, frontmatter: { title: `합성 테스트 ${stem}`, type, domain, description: "Synthetic classification fixture.", topics: ["[[research]]"] },
    ...(body === undefined ? {} : { body: `# 합성 테스트 ${stem}\n\n${body}\n\n## Topics\n\n- [[research]]\n` }) };
}
const DECISION = "a".repeat(32);
function fake(handler?: (request: Request) => Promise<Response>) {
  const requests: { path: string; data: any }[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const path = new URL(request.url).pathname;
    requests.push({ path, data: await request.clone().json() });
    if (handler) return handler(request);
    return Response.json(path === "/v1/systemone"
      ? { adec: { id: DECISION, questionId: "vmem.type.v1", abstain: false, choice: "project" } }
      : { ok: true });
  } });
  sockets.push(server);
  redirectAdec(Number(server.url.port));
  return requests;
}
function redirectAdec(port: number) {
  const request = http.request.bind(http);
  const spy = spyOn(http, "request").mockImplementation(((options: http.RequestOptions, callback: (r: http.IncomingMessage) => void) => {
    expect(options.hostname).toBe("127.0.0.1");
    expect(options.port).toBe(8740);
    return request({ ...options, port }, callback);
  }) as typeof http.request);
  restore = () => spy.mockRestore();
}
async function until(ready: () => boolean) {
  for (let i = 0; i < 200 && !ready(); i++) await Bun.sleep(10);
  expect(ready()).toBe(true);
}

test("shadow is opt-in; create receipt, note, and log are identical", async () => {
  const requests = fake(), f = fixture();
  const off = f.operation(create()), note = join(f.path, "notes", "synthetic-note.md"), log = join(f.path, "log");
  expect(off.ok).toBe(true);
  const bytes = [readFileSync(note), readFileSync(log)];
  await Bun.sleep(20);
  expect(requests).toHaveLength(0);
  expect(existsSync(join(f.home, "note-type-shadow"))).toBe(false);
  rmSync(note); rmSync(log);
  const config = f.config(); config.vaults[0]!.decide = { noteType: "shadow" };
  writeFileSync(join(f.home, CONFIG_FILE), JSON.stringify({ ...config, version: 7 }));
  expect(f.operation(create(), true).preview).toBe(true);
  const on = f.operation(create());
  expect(JSON.stringify(on)).toBe(JSON.stringify(off));
  expect([readFileSync(note), readFileSync(log)]).toEqual(bytes);
  expect(requests).toHaveLength(0);
  await until(() => f.status().sent === 1);
  expect(requests).toHaveLength(1);
  expect(requests[0]!.data.adec).toEqual({ questionId: "vmem.type.v1", current: "insight", pii: false, tags: ["ko"] });
  expect(Object.keys(requests[0]!.data.questions.decision.criteria)).toEqual(["insight", "decision", "observation", "person", "project", "method", "moc", "reference"]);
  const patch = f.operation({ op: "frontmatter", path: "synthetic-note", set: { type: "observation" } });
  expect(patch.applied).toBe(true);
  await until(() => requests.length === 2);
  expect(requests[1]).toEqual({ path: "/v1/shadow/label", data: { id: DECISION, label: "observation" } });
  const status = JSON.parse(run(["status", "--json"], { VMEM_HOME: f.home }).text);
  expect(status.noteTypeShadow).toEqual([{ vault: "test", enabled: true, sent: 1, abstained: 0, failed: 0 }]);
});

test("personal, person and people notes are PII; org denied text is omitted even with an allow-list exception", async () => {
  const requests = fake();
  const personal = fixture("personal", true);
  const org = fixture("org", true, { allow: ["contact@example.invalid"] });
  expect(personal.operation(create("personal")).ok).toBe(true);
  expect(org.operation(create("person", "person")).ok).toBe(true);
  expect(org.operation(create("people", "insight", "people")).issues).toEqual([]);
  expect(org.operation(create("allowed", "insight", "research", "contact@example.invalid")).ok).toBe(true);
  await until(() => org.status().sent === 3 && personal.status().sent === 1);
  expect(requests).toHaveLength(4);
  expect(requests.map(r => [r.data.adec.current, r.data.adec.pii, r.data.state.length > 0])).toEqual(expect.arrayContaining([
    ["insight", true, true], ["person", true, false], ["insight", true, false], ["insight", false, false],
  ]));
  expect(JSON.stringify(requests)).not.toContain("contact@example.invalid");
});

test("timeout is fail-open and starts after the receipt without retry", async () => {
  const requests = fake(async () => { await Bun.sleep(1000); return Response.json({}); });
  const f = fixture("org", true);
  const receipt = f.operation(create());
  expect(receipt.ok && receipt.applied && receipt.logged).toBe(true);
  expect(requests).toHaveLength(0);
  await until(() => f.status().failed === 1);
  expect(requests).toHaveLength(1);
  expect(receipt.ok && receipt.applied && receipt.logged).toBe(true);
});

test("lint and expiry post current and caller labels; same decision is consumed once", async () => {
  const requests = fake(), f = fixture("org", true);
  expect(f.operation(create()).ok).toBe(true);
  await until(() => f.status().sent === 1);
  const path = join(f.path, "notes", "synthetic-note.md");
  writeFileSync(path, readFileSync(path, "utf8").replace('"type": "insight"', '"type": "observation"'));
  run(["lint", "test", "--note", "notes/synthetic-note.md", "--json"], { VMEM_HOME: f.home });
  await until(() => requests.length === 2);
  expect(requests[1]!.data.label).toBe("observation");
  expect(f.operation(create("other-note", "decision")).ok).toBe(true);
  await until(() => f.status().sent === 2);
  const db = new Database(join(f.home, "note-type-shadow", "state.sqlite"));
  db.run("UPDATE shadow SET at = ? WHERE decision IS NOT NULL", [Date.now() - 8 * 86400000]);
  db.close();
  run(["lint", "test", "--note", "notes/synthetic-note.md", "--json"], { VMEM_HOME: f.home });
  await until(() => requests.length === 4);
  expect(requests[3]).toEqual({ path: "/v1/shadow/label", data: { id: DECISION, label: "decision" } });
});

test("shadow settings are strict and stamped as format 7", () => {
  const f = fixture("org", true);
  expect(f.config().version).toBe(7);
  expect(() => parseConfig({ vaults: [{ ...f.vault, decide: { noteType: "enforce" } }] })).toThrow("expected shadow");
  expect(() => parseConfig({ version: 7, vaults: [{ ...f.vault, decide: { noteType: "shadow", url: "https://example.invalid" } }] })).toThrow("url");
  // A newer format's mode is kept for write-back and leaves shadowing off instead of refusing the config.
  const future = parseConfig({ version: CONFIG_VERSION + 1, vaults: [{ ...f.vault, decide: { noteType: "enforce", level: 2 } }] });
  expect(future.vaults[0]!.decide as unknown).toEqual({ noteType: "enforce", level: 2 });
  expect(noteTypeStatus(f.home, future.vaults[0]!, future).enabled).toBe(false);
  // A registry write by this build keeps the newer version, the unknown mode and its sibling fields.
  const file = join(f.home, CONFIG_FILE), raw = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...raw, version: CONFIG_VERSION + 1, vaults: raw.vaults.map((v: VaultSpec) => ({ ...v, decide: { noteType: "enforce", level: 2 } })) }));
  setVaultPii(f.home, "test", "allow", true);
  const written = JSON.parse(readFileSync(file, "utf8"));
  expect(written.version).toBe(CONFIG_VERSION + 1);
  expect(written.vaults[0]).toMatchObject({ pii: "allow", decide: { noteType: "enforce", level: 2 } });
});

test("adec 0.2.0 abstains before contacting an off-prem provider for private state", async () => {
  let calls = 0;
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    calls++;
    return Response.json({ unexpected: true }, { status: 500 });
  } });
  sockets.push(provider);
  const adecHome = realpathSync(mkdtempSync(join(tmpdir(), "vmem-shadow-adec-"))); roots.push(adecHome);
  writeFileSync(join(adecHome, "config.json"), JSON.stringify({
    providers: { fixture: { kind: "systemone", endpoint: provider.url.toString(), model: "synthetic", onPrem: false } },
    default: "fixture",
  }));
  const adec = await serve({ home: adecHome, port: 0 });
  try {
    redirectAdec(adec.port);
    const f = fixture("personal", true);
    expect(f.operation(create("on-prem-only")).applied).toBe(true);
    await until(() => f.status().abstained === 1);
    expect(f.status()).toMatchObject({ sent: 1, failed: 0 });
    expect(calls).toBe(0);
  } finally { adec.stop(); }
});

test("a symlinked VMEM_HOME uses the canonical shadow store for creates and status", async () => {
  const requests = fake(), f = fixture("personal", true);
  const alias = join(f.home, "..", "linked-home");
  symlinkSync(f.home, alias, "dir");
  const saved = applyWrite(alias, { vault: "test", operation: create() });
  expect(saved.ok && saved.applied && saved.logged).toBe(true);
  await until(() => f.status().sent === 1);
  expect(existsSync(join(f.home, "note-type-shadow", "state.sqlite"))).toBe(true);
  expect(requests).toHaveLength(1);
  const status = JSON.parse(run(["status", "--json"], { VMEM_HOME: alias }).text);
  expect(status.noteTypeShadow).toEqual([{ vault: "test", enabled: true, sent: 1, abstained: 0, failed: 0 }]);
});
