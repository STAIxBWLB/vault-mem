import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { screenAssertion } from "../src/assertion-policy.ts";
import type { AssertionItem } from "../src/assertions.ts";
import type { VaultSpec, VmemConfig } from "../src/config.ts";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

test("current policy withholds only denied evidence and rechecks values", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vmem-assertion-policy-"))); roots.push(root);
  const vaultRoot = join(root, "vault"), notes = join(vaultRoot, "notes"); mkdirSync(notes, { recursive: true });
  writeFileSync(join(root, "workspace.config.yaml"), "name: fixture\n");
  const text = "a synthetic source quote\n", sha256 = createHash("sha256").update(text).digest("hex");
  writeFileSync(join(notes, "allowed.md"), text); writeFileSync(join(notes, "denied.md"), text);
  const vault: VaultSpec = { id: "test", path: vaultRoot, kind: "personal", write: "none", registry: join(root, "projects.yaml"), pii: "deny" };
  const config: VmemConfig = { vaults: [vault], denyPaths: [join(notes, "denied.md")] };
  const sources = ["vault/notes/allowed.md", "vault/notes/denied.md"];
  const item: AssertionItem = { id: "a:1234567890abcdef:1", rev: 1, op: "assert", subject: "s:test", relation: "email", hash: "a".repeat(64), recordedAt: "2026-01-01T00:00:00Z", value: "person@example.test", source: sources,
    evidence: sources.map(source => ({ source, sha256, quote: "synthetic source" })) };
  const screened = screenAssertion(item, vault, config, new Map(), { remainingBytes: 1024, remainingFiles: 5 });
  expect(screened.value).toEqual({ withheld: "pii_policy" });
  expect(screened.source).toEqual([sources[0]!, { withheld: true }]);
  expect(screened.evidence).toEqual([{ source: sources[0], sha256, quote: "synthetic source", status: "verified" }, { status: "withheld", reason: "denied_by_current_policy" }]);
  expect(JSON.stringify(screened)).not.toContain("denied.md");
  rmSync(join(notes, "allowed.md"));
  expect(screenAssertion(item, vault, config, new Map(), { remainingBytes: 1024, remainingFiles: 5 }).evidence?.[0]).toEqual({ source: sources[0], status: "unavailable" });
});

test("read policy withholds a same-vault source after its note becomes denied", async () => {
  const { appendAssertions } = await import("../src/assertions.ts");
  const { readAssertions } = await import("../src/assertion-read.ts");
  const { addVault, loadRegistry } = await import("../src/registry.ts");
  const { CONFIG_FILE } = await import("../src/config.ts");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vmem-local-evidence-deny-"))); roots.push(root);
  const home = join(root, "home"), path = join(root, "vault"), notes = join(path, "notes"), file = join(notes, "example.md");
  mkdirSync(notes, { recursive: true });
  writeFileSync(file, "# Synthetic note\n");
  addVault(home, { id: "test", path, kind: "personal", write: "mcp" });
  const source = "vault:test/example";
  expect(appendAssertions(home, { vault: "test", ops: [
    { op: "declare", subject: "s:example" },
    { op: "assert", subject: "s:example", relation: "status", kind: "state", value: "active", from: "2026", to: "open", source: [source] },
  ] })).toMatchObject({ applied: true, ok: true });
  expect(readAssertions(home, { vault: "test", subject: "s:example" }).items[0]?.source).toEqual([source]);
  const config = loadRegistry(home);
  for (const denied of [source, "notes/example.md", file]) {
    writeFileSync(join(home, CONFIG_FILE), JSON.stringify({ ...config, denyPaths: [denied] }));
    expect(readAssertions(home, { vault: "test", subject: "s:example" }).items[0]?.source).toEqual([{ withheld: true }]);
  }
});
