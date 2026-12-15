import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { addVault, setVaultPii } from "../src/registry.ts";
import { run } from "../src/cli.ts";
import { argumentError, serveMcp } from "../src/mcp.ts";
import { createVaultMcp } from "../src/mcp-vault.ts";

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vmem-proposal-transport-"))), home = join(root, "home"), vault = join(root, "vault"), notes = join(vault, "notes");
  mkdirSync(notes, { recursive: true });
  writeFileSync(join(notes, "research.md"), "---\ntype: moc\ndescription: Synthetic research directory.\n---\n# Research\n");
  addVault(home, { id: "test", path: vault, kind: "personal", write: "mcp" });
  return { root, home, vault, notes, env: { VMEM_HOME: home, LANG: "C" } };
}
function operation(path: string, bodyExtra = "") {
  return { op: "create", path, frontmatter: { type: "insight", domain: "research", description: "Synthetic finding.", topics: ["[[research]]"], source: "https://example.invalid/source", evidence: [{ source: "https://example.invalid/source", sha256: "a".repeat(64), quote: "Synthetic quote" }] }, body: `# ${path}\n\nSynthetic ${bodyExtra}\n\n## Topics\n\n- [[research]]\n` };
}
async function session(home: string, frames: (string | object)[]) {
  const server = createVaultMcp(home, { VMEM_HOME: home });
  const input = new PassThrough(), output = new PassThrough(); let text = "";
  output.on("data", chunk => { text += chunk.toString(); });
  const done = serveMcp({ tools: server.tools, handlers: server.handlers, input, output });
  const init = [{ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } }, { jsonrpc: "2.0", method: "notifications/initialized" }];
  for (const frame of [...init, ...frames]) input.write((typeof frame === "string" ? frame : JSON.stringify(frame)) + "\n");
  input.end(); await done;
  return text.trim().split("\n").map(line => JSON.parse(line)).slice(1);
}
const call = (id: string | number, name: string, args: Record<string, unknown>) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
const payload = (response: any) => JSON.parse(response.result.content[0].text);

test("CLI submits, pages, applies and rejects through one provider", () => {
  const f = fixture();
  try {
    const file = join(f.root, "operation.json"), first = operation("candidate"); writeFileSync(file, JSON.stringify(first));
    const submitted = JSON.parse(run(["proposal", "submit", "test", file, "--agent-label", "test-agent", "--json"], f.env).text);
    expect(existsSync(join(f.notes, "candidate.md"))).toBe(false);
    const listed = JSON.parse(run(["proposal", "list", "test", "--json"], f.env).text);
    expect(listed.items.map((item: { id: string }) => item.id)).toEqual([submitted.id]);
    expect(run(["proposal", "list", "test"], f.env).text).toContain(submitted.id);
    expect(run(["proposal", "list", "test"], { ...f.env, COLUMNS: "80" }).text).toContain(submitted.id);
    const shown = JSON.parse(run(["proposal", "show", "test", submitted.id, "--json"], f.env).text);
    expect(JSON.parse(shown.content)).toMatchObject({ ...first, path: "notes/candidate.md" });
    expect(shown.agentLabelUnverified).toBe("test-agent");
    expect(run(["proposal", "show", "test", submitted.id], f.env).text.endsWith(shown.content)).toBe(true);
    const preview = JSON.parse(run(["proposal", "apply", "test", submitted.id, "--json"], f.env).text);
    const applied = run(["proposal", "apply", "test", submitted.id, "--confirm", "--fingerprint", preview.fingerprint, "--json"], f.env);
    expect(JSON.parse(applied.text)).toMatchObject({ ok: true, applied: true, state: "applied" });
    expect(existsSync(join(f.notes, "candidate.md"))).toBe(true);
    writeFileSync(file, JSON.stringify(operation("discarded")));
    const next = JSON.parse(run(["proposal", "submit", "test", file, "--json"], f.env).text);
    const rejectPreview = JSON.parse(run(["proposal", "reject", "test", next.id, "--reason", "not needed", "--json"], f.env).text);
    expect(JSON.parse(run(["proposal", "reject", "test", next.id, "--reason", "not needed", "--confirm", "--fingerprint", rejectPreview.fingerprint, "--json"], f.env).text)).toMatchObject({ ok: true, rejected: true });
    expect(existsSync(join(f.notes, "discarded.md"))).toBe(false);
    const bin = join(import.meta.dir, "..", "bin", "vmem.js"), invalid = Bun.spawnSync([process.execPath, bin, "proposal", "list", "test", "--limit", "0"], { env: { ...process.env, ...f.env }, stdout: "pipe", stderr: "pipe" });
    expect(invalid.exitCode).toBe(2);
    expect(invalid.stderr.toString()).toContain("proposal list");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("recovery pages the same screened summaries over CLI and MCP at the directory ceiling", async () => {
  const f = fixture();
  try {
    const file = join(f.root, "operation.json");
    const ids = ["one", "two"].map(path => {
      writeFileSync(file, JSON.stringify(operation(path, "not in a listing")));
      return JSON.parse(run(["proposal", "submit", "test", file, "--json"], f.env).text).id as string;
    }).sort();
    const base = join(f.home, "proposals"), active = join(base, fs.readdirSync(base)[0]!);
    const snapshot = () => fs.readdirSync(active).sort().map(name => [name, fs.readFileSync(join(active, name), "utf8")]);
    const before = snapshot(), args = ["proposal", "list", "test", "--recovery", "--state", "pending", "--limit", "1"];
    expect(() => run([...args, "--recovery"], f.env)).toThrow("repeated option");
    expect(() => run(["proposal", "show", "test", ids[0]!, "--recovery"], f.env)).toThrow("unknown option");
    expect(run(args, { ...f.env, COLUMNS: "180" }).text).toContain("vmem " + [...args, "--after", ids[0]].join(" "));
    // Supply only the receipt names virtually. All provider reads and transport calls use the real store.
    let extra = 25000 - before.length;
    const open = fs.opendirSync;
    const hook = spyOn(fs, "opendirSync").mockImplementation(((...params: Parameters<typeof fs.opendirSync>) => {
      const dir = open(...params);
      if (String(params[0]) === active) {
        const read = dir.readSync.bind(dir);
        let n = extra;
        dir.readSync = () => n > 0 ? { name: `${ids[0]}.${(--n).toString(16).padStart(64, "0")}.receipt.json` } as fs.Dirent : read();
      }
      return dir;
    }) as typeof fs.opendirSync);
    try {
      const request = { vault: "test", state: "pending", limit: 1, recovery: true };
      const [normal, first, second, invalid] = await session(f.home, [
        call(1, "vmem_proposal_list", { ...request, recovery: false }),
        call(2, "vmem_proposal_list", request),
        call(3, "vmem_proposal_list", { ...request, after: ids[0] }),
        call(4, "vmem_proposal_list", { ...request, recovery: "true" }),
      ]);
      expect(payload(normal)).toMatchObject({ refused: true, issues: [{ message: expect.stringContaining("--recovery") }] });
      expect(invalid.error.code).toBe(-32602);
      const page = JSON.parse(run([...args, "--json"], f.env).text);
      expect(payload(first)).toEqual(page);
      expect(page.nextCursor).toBe(ids[0]);
      expect(payload(second).nextCursor).toBeNull();
      expect([...page.items, ...payload(second).items].map(item => item.id)).toEqual(ids);
      expect(JSON.stringify([first, second])).not.toContain("not in a listing");
      extra++;
      expect(() => run(args, f.env)).toThrow("25,000-entry recovery bound");
      const [overflow] = await session(f.home, [call(5, "vmem_proposal_list", request)]);
      expect(payload(overflow)).toMatchObject({ refused: true, issues: [{ message: expect.stringContaining("inspect the backup") }] });
    } finally { hook.mockRestore(); }
    expect(snapshot()).toEqual(before);
    expect(fs.readdirSync(f.notes)).toEqual(["research.md"]);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("recovery refuses a directory change while reading a page", () => {
  const f = fixture();
  try {
    const file = join(f.root, "operation.json");
    writeFileSync(file, JSON.stringify(operation("candidate")));
    const { id } = JSON.parse(run(["proposal", "submit", "test", file, "--json"], f.env).text);
    const base = join(f.home, "proposals"), active = join(base, fs.readdirSync(base)[0]!);
    fs.utimesSync(active, 1, 1); // Detect the change even on filesystems with coarse timestamp resolution.
    const open = fs.openSync;
    const hook = spyOn(fs, "openSync").mockImplementation(((...params: Parameters<typeof fs.openSync>) => {
      if (String(params[0]) === join(active, id + ".json")) writeFileSync(join(active, "late-entry"), "");
      return open(...params);
    }) as typeof fs.openSync);
    try { expect(() => run(["proposal", "list", "test", "--recovery"], f.env)).toThrow("store changed during recovery"); }
    finally { hook.mockRestore(); }
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("MCP shares the provider and refuses a changed startup binding", async () => {
  const f = fixture();
  try {
    const server = createVaultMcp(f.home, f.env), definition = server.tools.find(tool => tool.name === "vmem_proposal_submit")!, args = { vault: "test", operation: operation("candidate") };
    expect(argumentError(args, definition.inputSchema)).toBeUndefined();
    const submitted = await server.handlers.vmem_proposal_submit!(args) as { id: string };
    const preview = await server.handlers.vmem_proposal_apply!({ vault: "test", id: submitted.id }) as { fingerprint: string };
    const applied = await server.handlers.vmem_proposal_apply!({ vault: "test", id: submitted.id, confirm: true, fingerprint: preview.fingerprint });
    expect(applied).toMatchObject({ applied: true, state: "applied" });
    setVaultPii(f.home, "test", "deny", true);
    expect(await server.handlers.vmem_proposal_list!({ vault: "test" })).toMatchObject({ refused: true });
    expect(await server.handlers.vmem_proposal_list!({ vault: "test", recovery: true })).toMatchObject({ refused: true });
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("MCP refuses a root replaced at the same registered path", async () => {
  const f = fixture();
  try {
    const server = createVaultMcp(f.home, f.env);
    renameSync(f.vault, `${f.vault}-old`);
    mkdirSync(join(f.vault, "notes"), { recursive: true });
    const result = await server.handlers.vmem_proposal_list!({ vault: "test" });
    expect(result).toMatchObject({ refused: true });
    expect(JSON.stringify(result)).toContain("MCP startup");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("CLI preview and MCP confirmation reconcile a durable writer refusal", async () => {
  const f = fixture();
  try {
    const server = createVaultMcp(f.home, f.env), submitted = await server.handlers.vmem_proposal_submit!({ vault: "test", operation: operation("candidate") }) as { id: string };
    const preview = await server.handlers.vmem_proposal_apply!({ vault: "test", id: submitted.id }) as { fingerprint: string };
    const child = Bun.spawnSync([process.execPath, join(import.meta.dir, "fixtures", "proposal-fail-before.ts"), f.home, f.vault, submitted.id, preview.fingerprint, "candidate"], { stdout: "pipe", stderr: "pipe" });
    expect(child.exitCode).toBe(0);
    expect(JSON.parse(child.stdout.toString())).toMatchObject({ applied: false, state: "apply_unknown" });
    const review = JSON.parse(run(["proposal", "reconcile", "test", submitted.id, "--json"], f.env).text);
    expect(review).toMatchObject({ receiptEvidence: "available", proposedState: "pending" });
    const confirmed = await server.handlers.vmem_proposal_reconcile!({ vault: "test", id: submitted.id, confirm: true, fingerprint: review.fingerprint });
    expect(confirmed).toMatchObject({ ok: true, resolved: true, state: "pending" });
    expect(existsSync(join(f.notes, "candidate.md"))).toBe(false);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("MCP enforces the complete 48 KiB request and show response bounds", async () => {
  const f = fixture();
  try {
    const server = createVaultMcp(f.home, f.env), submitted = await server.handlers.vmem_proposal_submit!({ vault: "test", operation: operation("candidate", '"'.repeat(13000)) }) as { id: string };
    const id = "\n".repeat(200), small = call(1, "vmem_proposal_list", { vault: "test" }), line = JSON.stringify(small);
    const atLimit = line + " ".repeat(48 * 1024 - Buffer.byteLength(line) - 1);
    const overLimit = atLimit + " ";
    const [allowed, refused, shown] = await session(f.home, [atLimit, overLimit, call(id, "vmem_proposal_show", { vault: "test", id: submitted.id })]);
    expect(payload(allowed).items).toHaveLength(1);
    expect(refused.error).toMatchObject({ code: -32600 });
    expect(refused.error.message).toContain("48 KiB");
    expect(Buffer.byteLength(JSON.stringify(shown)) + 1).toBeLessThanOrEqual(48 * 1024);
    expect(payload(shown)).toMatchObject({ id: submitted.id, truncated: true });
    const oversized = call(2, "vmem_proposal_submit", { vault: "test", operation: operation("oversized", '"'.repeat(25000)) });
    expect(Buffer.byteLength(JSON.stringify(oversized)) + 1).toBeGreaterThan(48 * 1024);
    expect(Buffer.byteLength(JSON.stringify(oversized)) + 1).toBeLessThan(65536);
    const [rejected] = await session(f.home, [oversized]);
    expect(rejected.error).toMatchObject({ code: -32600 });
    expect(existsSync(join(f.notes, "oversized.md"))).toBe(false);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("#304: a library-level refusal reaches the MCP client as {refused, issues} with its message, not the package opaque text", async () => {
  const f = fixture();
  try {
    mkdirSync(join(f.vault + "-cli", "notes"), { recursive: true });
    addVault(f.home, { id: "cli", path: f.vault + "-cli", kind: "personal", write: "cli" });
    const [response] = await session(f.home, [call(1, "vmem_proposal_list", { vault: "cli" })]);
    expect(payload(response)).toEqual({ refused: true, issues: [{ code: "REFUSED", severity: "error", message: "proposal: vault write policy refuses this channel; choose an authorized vault or channel" }] });
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});
