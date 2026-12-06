import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../src/cli.ts";
import { addVault } from "../src/registry.ts";
import { writeEnrichmentRecord } from "../src/enrichment-store.ts";

function fixture(write: "cli" | "mcp" = "cli") {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "vmem-enrichment-cli-")));
  const home = join(root, "home"), path = join(root, "vault"), notes = join(path, "notes");
  fs.mkdirSync(notes, { recursive: true });
  fs.writeFileSync(join(notes, "research.md"), "---\ntype: moc\ndescription: Synthetic research.\n---\n# Research\n");
  const hashes = new Map<string, string>();
  for (const name of ["alpha", "beta", "gamma"]) {
    const text = `---\ntype: insight\ndescription: Synthetic evidence.\ndomain: research\ntopics: ["[[research]]"]\n---\n# ${name}\n\nSample.\n\n## Topics\n\n- [[research]]\n`;
    fs.writeFileSync(join(notes, name + ".md"), text);
    hashes.set(name, createHash("sha256").update(text).digest("hex"));
  }
  const vault = addVault(home, { id: "mine", path, kind: "personal", write, enrichment: { enabled: true } });
  const env = { HOME: root, VMEM_HOME: home }, createdAt = "2026-12-06T00:00:00.000Z";
  const common = { vault: "mine", producer: { skill: "fixture", version: "1", model: "synthetic" }, createdAt };
  const record = (path: string) => ({ ...common, path, contentHash: hashes.get(path)! });
  const file = join(root, "input.json");
  const cli = (args: string[], input: unknown) => {
    fs.writeFileSync(file, JSON.stringify(input));
    const result = run([...args, file], env);
    return { code: result.code, value: JSON.parse(result.text) };
  };
  return { root, home, vault, env, record, cli };
}

test("JSON CLI work, partial batch intake, get and similar accept 4096 dimensions", () => {
  const f = fixture();
  try {
    expect(f.cli(["enrichment", "work"], { kind: "embedding" }).value.items).toContainEqual({
      path: "notes/alpha.md", contentHash: f.record("alpha").contentHash,
    });
    const vector = Array.from({ length: 4096 }, (_, index) => Number.EPSILON * (index + 1));
    const embedding = (path: string) => ({ ...f.record(path), kind: "embedding", value: vector });
    expect(f.cli(["enrichment", "intake"], embedding("gamma"))).toMatchObject({ code: 0, value: { applied: true, ok: true } });
    const original = fs.openSync;
    let locks = 0, replays = 0;
    const hook = spyOn(fs, "openSync").mockImplementation(((file, flags, mode) => {
      if (typeof flags === "number" && String(file).endsWith("/config.lock") && (flags & fs.constants.O_CREAT)) locks++;
      if (typeof flags === "number" && String(file).endsWith(".delta") && !(flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR))) replays++;
      return original(file, flags, mode);
    }) as typeof fs.openSync);
    try {
      expect(f.cli(["enrichment", "intake"], [embedding("alpha"), { ...embedding("beta"), contentHash: "f".repeat(64) }, embedding("beta")]))
        .toMatchObject({ code: 1, value: [{ applied: true, ok: true }, { refused: true, issues: [expect.objectContaining({ code: "REFUSED" })] }, { applied: true, ok: true }] });
    } finally { hook.mockRestore(); }
    expect({ locks, replays }).toEqual({ locks: 1, replays: 1 });
    const read = f.cli(["enrichment", "get"], [{ kind: "embedding", path: "alpha" }, { kind: "embedding", path: "beta" }]);
    expect(read.value.map((result: { status: string; value: number[] }) => [result.status, result.value.length])).toEqual([["current", 4096], ["current", 4096]]);
    const result = Bun.spawnSync([process.execPath, "bin/vmem.js", "similar", "-"], {
      env: f.env, stdin: Buffer.from(JSON.stringify({ path: "alpha" })), stdout: "pipe", stderr: "pipe",
    });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.toString()).hits.map((hit: { path: string }) => hit.path)).toEqual(["beta.md", "gamma.md"]);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("batch inferred-link reservations persist independently and reconcile remains two-step", () => {
  const f = fixture();
  try {
    const link = (target: string) => ({ ...f.record("alpha"), kind: "inferred-link", value: { target } });
    const intake = f.cli(["enrichment", "intake"], [link("beta"), link("beta"), link("gamma")]);
    expect(intake).toMatchObject({ code: 1, value: [
      { applied: true, receipt: { stored: true } }, { refused: true, issues: [expect.objectContaining({ code: "REFUSED", message: expect.stringContaining("already has an intake record") })] },
      { applied: true, receipt: { stored: true } },
    ] });
    expect(intake.value[0].receipt.id).not.toBe(intake.value[2].receipt.id);
    const { vault: _, ...record } = f.record("beta");
    const token = randomUUID();
    writeEnrichmentRecord(f.home, f.vault, { ...record, path: "notes/beta.md", kind: "inferred-link", value: { state: "pending", token } }, () => {});
    const request = { kind: "inferred-link", path: "beta", resolution: "not_published" };
    const preview = f.cli(["enrichment", "reconcile"], request);
    expect(preview).toMatchObject({ code: 0, value: { applied: false, intakeId: token } });
    expect(f.cli(["enrichment", "reconcile"], { ...request, confirm: true, fingerprint: "a".repeat(64) })).toMatchObject({ code: 1, value: { refused: true, issues: [expect.objectContaining({ code: "REFUSED" })] } });
    expect(f.cli(["enrichment", "reconcile"], { ...request, confirm: true, fingerprint: preview.value.fingerprint }))
      .toMatchObject({ code: 0, value: { ok: true, applied: true } });
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("CLI refusal receipts match the MCP guard and identify unregistered vaults", async () => {
  const { createVaultMcp } = await import("../src/mcp-vault.ts");
  const f = fixture("mcp");
  try {
    const request = { ...f.record("alpha"), kind: "embedding", value: [1], expectedRoot: f.root };
    const mcp = await createVaultMcp(f.home, f.env).handlers.vmem_enrichment_intake!(request);
    expect(mcp).toMatchObject({ refused: true, issues: [{ code: "VAULT_DRIFT", severity: "error" }] });
    expect(f.cli(["enrichment", "intake"], request)).toEqual({ code: 1, value: mcp });
    expect(f.cli(["enrichment", "intake"], [request])).toEqual({ code: 1, value: [mcp] });
    expect(f.cli(["enrichment", "work"], { kind: "embedding", vault: "typo" })).toEqual({
      code: 1, value: { refused: true, issues: [{ code: "V04", severity: "error",
        message: "enrichment vault field names an unregistered vault id; select an id from vmem vaults list" }] },
    });
    const target = join(f.root, "request.json"), link = join(f.root, "link.json");
    fs.writeFileSync(target, JSON.stringify({ kind: "embedding" }));
    fs.symlinkSync(target, link);
    expect(() => run(["enrichment", "work", link], f.env)).toThrow("input links are refused; pass the target file or use - for stdin");
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});
