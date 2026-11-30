import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addVault, loadRegistry } from "../src/registry.ts";
import { readGraphLayout, saveGraphLayout } from "../src/ui/graph-layout-store.ts";
import { resolveLayoutPage, type GraphSnapshotAssembly } from "../src/ui/graph-snapshot.ts";
import { plugin, type GraphLayoutRequest, type LayoutGraphPage } from "../src/ui/plugin.ts";

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vmem-graph-layout-")));
  const home = join(root, "home"), notes = join(root, "vault", "notes"), cache = join(home, "graph-layouts");
  mkdirSync(notes, { recursive: true });
  addVault(home, { id: "mine", path: join(root, "vault"), kind: "personal", write: "none" });
  const config = loadRegistry(home), vault = config.vaults[0]!;
  const close = () => rmSync(root, { recursive: true, force: true });
  return { root, home, notes, cache, config, vault, close };
}

const revision = "a".repeat(64);
const structural = { kind: "structural" } as const;
const position = { id: ["alpha"], x: [10], y: [-20] };
const save = { vault: "mine", revision, layout: "structural", params: null, positions: position };

test("invalid layouts and unsafe cache directories are refused before writing", () => {
  const f = fixture();
  try {
    const saveInput = (input: unknown) => saveGraphLayout(f.home, f.vault, f.config, input);
    for (const x of [NaN, Infinity, 1_000_001, -1_000_001]) {
      expect(() => saveInput({ ...save, positions: { ...position, x: [x] } })).toThrow(/finite x and y/);
    }
    expect(() => saveInput({ ...save, positions: { id: ["alpha", "alpha"], x: [1, 2], y: [3, 4] } })).toThrow(/duplicate node ids/);
    const oversized = Array.from({ length: 10_001 }, (_, index) => index);
    expect(() => saveInput({ ...save, positions: { id: oversized.map(String), x: oversized, y: oversized } })).toThrow(/at most 10000/);
    expect(() => saveInput({ ...save, layout: "semantic", params: { k: 21, minScore: 0 } })).toThrow(/k 1\.\.20/);
    expect(() => saveGraphLayout(f.home, f.vault, { ...f.config, denyPaths: [f.cache] }, save)).toThrow(/denied/);
    expect(existsSync(f.cache)).toBe(false);
    mkdirSync(f.cache);
    chmodSync(f.cache, 0o755);
    expect(() => saveInput(save)).toThrow(/not private/);
    expect(existsSync(join(f.cache, "mine"))).toBe(false);
    chmodSync(f.cache, 0o700);
    symlinkSync(f.notes, join(f.cache, "mine"));
    expect(() => saveInput(save)).toThrow(/linked/);
    expect(() => readGraphLayout(f.home, f.vault, f.config, structural)).toThrow(/linked/);
    expect(existsSync(join(f.notes, "structural.json"))).toBe(false);
    unlinkSync(join(f.cache, "mine"));
    saveInput(save);
    const file = join(f.cache, "mine", "structural.json"), first = readFileSync(file, "utf8");
    expect(() => saveInput({ ...save, positions: { ...position, y: [] } })).toThrow(/equal-length/);
    expect(readFileSync(file, "utf8")).toBe(first);
  } finally { f.close(); }
});

test.each(["direct", "symlinked"] as const)("console round trip and revision drift with a %s home", async (mode) => {
  const f = fixture(), prior = process.env.VMEM_HOME;
  try {
    const alias = join(f.root, "home-link");
    if (mode === "symlinked") symlinkSync(f.home, alias);
    process.env.VMEM_HOME = mode === "symlinked" ? alias : f.home;
    for (const id of ["alpha", "beta"]) writeFileSync(join(f.notes, id + ".md"), "# Synthetic\n");
    const provider = await plugin.open({ home: f.root, log: () => {} });
    try {
      const page = async (layout: GraphLayoutRequest) => await provider.snapshot({ panel: "graph", vault: "mine", layout, after: 0 }) as Record<string, unknown> & LayoutGraphPage & { cursor: number };
      const empty = await page(structural);
      expect(empty).toMatchObject({ kind: "positions", savedRevision: "", savedAt: "", count: 0, next: null });
      expect(existsSync(f.cache)).toBe(false);
      expect(plugin.manifest.capabilities?.actions).toContain("graph-layout-save");
      expect(await provider.action({ ...save, action: "graph-layout-save", revision: empty.revision,
        positions: { id: ["alpha", "beta", "unknown"], x: [10, 30, 50], y: [-20, 40, 60] },
      })).toEqual({ ok: true });
      const first = await page(structural);
      expect(first).toMatchObject({ savedRevision: empty.revision, count: 2, positions: { id: ["alpha", "beta"], x: [10, 30], y: [-20, 40] } });
      expect(Date.parse(first.savedAt)).toBeGreaterThan(0);
      const savedPage = await provider.snapshot({ panel: "graph", vault: "mine", layout: structural, after: empty.cursor });
      expect(savedPage).toMatchObject({ kind: "positions", count: 2 });
      const { cursor } = savedPage as { cursor: number };
      expect(await provider.snapshot({ panel: "graph", vault: "mine", layout: structural, after: cursor })).toEqual({ changed: false, cursor });
      expect((await page({ kind: "semantic", k: 2, minScore: 0.5 })).count).toBe(0);
      expect(await provider.action({ ...save, action: "graph-layout-save", revision: first.revision,
        layout: "semantic", params: { k: 2, minScore: 0.5 },
      })).toEqual({ ok: true });
      expect((await page({ kind: "semantic", k: 2, minScore: 0.5 })).positions).toEqual(position);
      expect((await page({ kind: "semantic", k: 3, minScore: 0.5 })).count).toBe(0);
    } finally { await provider.close?.(); }
    unlinkSync(join(f.notes, "beta.md"));
    writeFileSync(join(f.notes, "gamma.md"), "# Synthetic\n");
    const reopened = await plugin.open({ home: f.root, log: () => {} });
    try {
      const current = await reopened.snapshot({ panel: "graph", vault: "mine", layout: structural, after: 0 }) as Record<string, unknown> & LayoutGraphPage;
      expect(current.revision).not.toBe(current.savedRevision);
      expect(current.positions).toEqual(position);
    } finally { await reopened.close?.(); }
  } finally {
    if (prior === undefined) delete process.env.VMEM_HOME; else process.env.VMEM_HOME = prior;
    f.close();
  }
});

test("the pinned console action route saves 10,000 graph positions in one request", async () => {
  // The console typechecks its server with DOM types. Keep its source out of vmem's typecheck.
  const consoleServer = "../node_modules/@staix/agent-console/src/server.ts";
  type Provider = Awaited<ReturnType<typeof plugin.open>>;
  const { startServer } = await import(consoleServer) as {
    startServer(options: {
      plugins: { tool: string; file: string; status: "ready"; manifest: typeof plugin.manifest; provider: Provider }[];
      version: string;
      pluginsDir: string;
      log: () => void;
    }): { origin: string; issue(): string; stop(): Promise<void> };
  };
  const f = fixture(), prior = process.env.VMEM_HOME;
  let provider: Provider | undefined;
  let server: ReturnType<typeof startServer> | undefined;
  try {
    process.env.VMEM_HOME = f.home;
    provider = await plugin.open({ home: f.root, log: () => {} });
    server = startServer({
      plugins: [{ tool: "vmem", file: "fixture", status: "ready", manifest: plugin.manifest, provider }],
      version: "test",
      pluginsDir: f.root,
      log: () => {},
    });
    const { origin } = server;
    const headers = { Origin: origin, "Content-Type": "application/json" };
    const ticket = new URL(server.issue()).hash.slice(1);
    const session = await fetch(origin + "/session", {
      method: "POST", headers, body: JSON.stringify({ ticket }),
    });
    expect(session.status).toBe(200);
    const cookie = session.headers.get("set-cookie")?.split(";", 1)[0];
    expect(cookie).toBeString();
    const id = Array.from({ length: 10_000 }, (_, index) => `node-${index}`);
    const positions = { id, x: id.map((_, index) => index), y: id.map((_, index) => -index - 1) };
    const body = JSON.stringify({ ...save, action: "graph-layout-save", positions });
    expect(Buffer.byteLength(body)).toBeGreaterThan(32 * 1024);
    const response = await fetch(origin + "/p/vmem/action", {
      method: "POST", headers: { ...headers, Cookie: cookie! }, body,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(readGraphLayout(f.home, f.vault, f.config, structural)).toMatchObject({ savedRevision: revision, positions });
  } finally {
    try {
      if (server) await server.stop();
      else await provider?.close?.();
    } finally {
      if (prior === undefined) delete process.env.VMEM_HOME; else process.env.VMEM_HOME = prior;
      f.close();
    }
  }
});

test("positions paginate by bytes and cursors bind revision, layout, parameters and saved data", () => {
  const id = Array.from({ length: 10_000 }, (_, i) => `node-${i}-${"a".repeat(120)}`);
  const positions = { id, x: id.map(() => 1), y: id.map(() => 2) };
  const saved = { savedRevision: revision, savedAt: new Date().toISOString(), positions };
  const assembly = { revision, vault: "mine", pages: [{ kind: "nodes", columns: { id } }] } as GraphSnapshotAssembly;
  const layout = { kind: "semantic", k: 2, minScore: 0.5 } as const;
  const rows: string[] = [];
  let page = resolveLayoutPage(assembly, layout, saved);
  const token = page.next!;
  expect(token).toBeString();
  for (;;) {
    expect(Buffer.byteLength(JSON.stringify({ ...page, cursor: Number.MAX_SAFE_INTEGER }))).toBeLessThanOrEqual(1_048_576);
    rows.push(...page.positions.id);
    if (!page.next) break;
    page = resolveLayoutPage(assembly, layout, saved, page.next);
  }
  expect(rows).toEqual(id);
  expect(() => resolveLayoutPage(assembly, layout, saved, token + "=")).toThrow(/restart from the first page/);
  expect(() => resolveLayoutPage({ ...assembly, revision: "b".repeat(64) }, layout, saved, token)).toThrow(/expired/);
  expect(() => resolveLayoutPage({ ...assembly, vault: "other" }, layout, saved, token)).toThrow(/expired/);
  expect(() => resolveLayoutPage(assembly, { ...layout, minScore: 0 }, saved, token)).toThrow(/expired/);
  expect(() => resolveLayoutPage(assembly, structural, saved, token)).toThrow(/expired/);
  expect(() => resolveLayoutPage(assembly, layout, { ...saved, savedAt: "changed" }, token)).toThrow(/expired/);
});
