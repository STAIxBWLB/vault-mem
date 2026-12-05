import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, realpathSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { isDenied } from "./platform.ts";
import { parseFrontmatter } from "./frontmatter.ts";
import { piiPolicy } from "./pii.ts";
import { loadRegistry } from "./registry.ts";
import { logBinding, matchesBinding } from "./vault-log.ts";
import type { LogBinding } from "./log-types.ts";
import type { VaultSpec, VmemConfig } from "./config.ts";
import { screenContent, NOTE_TYPES } from "./write-validation.ts";

const TTL = 7 * 24 * 60 * 60 * 1000;
const MAX_ROWS = 2048;
const TIMEOUT = 500;
const QUESTION = "vmem.type.v1";
const STATE_BYTES = 2048;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const scope = (b: LogBinding) => hash([b.vault.id, b.vault.path, b.dev, b.ino]);
const currentBinding = (config: VmemConfig, b: LogBinding) =>
  config.vaults.some(vault => vault.id === b.vault.id && vault.decide?.noteType === "shadow") && matchesBinding(config, b.vault.id, b);
const noteKey = (path: string) => hash(path.replace(/^notes\//, ""));
type Note = { path: string; source: string };
type Pending = { key: string; note: string; decision: string | null; caller: string; observed: string | null; at: number };
type Outcome = "pending" | "sent" | "abstained" | "failed";

function database(home: string, deny: string[], create: boolean): Database {
  const dir = join(realpathSync(home), "note-type-shadow"), file = join(dir, "state.sqlite");
  const requested = join(home, "note-type-shadow", "state.sqlite");
  if (isDenied(requested, deny) || isDenied(file, deny)) throw new Error("shadow storage is denied or has unsafe ownership or permissions; inspect the private VMEM_HOME shadow store");
  if (create) {
    try { mkdirSync(dir, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  const owner = process.getuid?.(), info = lstatSync(dir);
  if (!info.isDirectory() || realpathSync(dir) !== dir || info.mode & 0o077 || (owner !== undefined && owner !== info.uid)) throw new Error("shadow storage is denied or has unsafe ownership or permissions; inspect the private VMEM_HOME shadow store");
  const fd = openSync(file, constants.O_NOFOLLOW | constants.O_NONBLOCK | (create ? constants.O_CREAT | constants.O_RDWR : constants.O_RDONLY), 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o077 || (owner !== undefined && owner !== stat.uid)) throw new Error("shadow storage is denied or has unsafe ownership or permissions; inspect the private VMEM_HOME shadow store");
  } finally { closeSync(fd); }
  const db = new Database(file, { readonly: !create });
  try {
    if (create) db.exec(`CREATE TABLE IF NOT EXISTS shadow (
      key TEXT PRIMARY KEY, vault TEXT NOT NULL, note TEXT NOT NULL, at INTEGER NOT NULL,
      caller TEXT NOT NULL, observed TEXT, decision TEXT, outcome TEXT NOT NULL
    )`);
    return db;
  } catch (error) { db.close(); throw error; }
}

function withDatabase<T>(home: string, b: LogBinding, work: (db: Database) => T): T {
  const db = database(home, b.denyPaths, true);
  try { return work(db); } finally { db.close(); }
}

/** Fixed numeric loopback, direct HTTP, no redirects, retries or proxy discovery. */
function post(path: "/v1/systemone" | "/v1/shadow/label", data: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(data);
    const request = http.request({ hostname: "127.0.0.1", port: 8740, path, method: "POST", agent: false,
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, response => {
      const parts: Buffer[] = [];
      let size = 0;
      response.on("error", reject);
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 16 * 1024) request.destroy(new Error("shadow response too large"));
        else parts.push(chunk);
      });
      response.on("end", () => {
        if (response.statusCode !== 200) { reject(new Error("shadow request refused")); return; }
        try { resolve(JSON.parse(Buffer.concat(parts).toString("utf8"))); } catch (error) { reject(error); }
      });
    });
    const timeout = setTimeout(() => request.destroy(new Error("shadow request timed out")), TIMEOUT);
    request.on("error", reject);
    request.on("close", () => clearTimeout(timeout));
    request.end(body);
  });
}

function deferred(work: () => Promise<void>): void {
  setImmediate(() => { void work().catch(() => { /* Shadow telemetry never enters a write or lint receipt. */ }); });
}

function takeLabels(home: string, b: LogBinding, notes: readonly Note[]): { id: string; label: string }[] {
  return withDatabase(home, b, db => db.transaction(() => {
    const items = db.query("SELECT key, note, decision, caller, observed, at FROM shadow WHERE vault = ? AND (outcome = 'pending' OR decision IS NOT NULL)")
      .all(scope(b)) as Pending[];
    const byNote = new Map(items.map(item => [item.note, undefined as string | undefined]));
    if (byNote.size) for (const note of notes) {
      const key = noteKey(note.path);
      if (!byNote.has(key)) continue;
      try {
        const { type } = parseFrontmatter(note.source).data;
        if (typeof type === "string" && NOTE_TYPES.has(type)) byNote.set(key, type);
      } catch { /* An unparsable note has no label. */ }
    }
    const labels: { id: string; label: string }[] = [];
    for (const item of items) {
      const label = item.observed ?? byNote.get(item.note) ?? (Date.now() - item.at >= TTL ? item.caller : undefined);
      if (!label) continue;
      if (item.decision === null || labels.length >= 16) db.run("UPDATE shadow SET observed = ? WHERE key = ?", [label, item.key]);
      else {
        db.run("UPDATE shadow SET decision = NULL WHERE key = ?", [item.key]);
        labels.push({ id: item.decision, label });
      }
    }
    return labels;
  }).immediate());
}

async function label(home: string, b: LogBinding, notes: readonly Note[]): Promise<void> {
  const labels = takeLabels(home, b, notes);
  await Promise.allSettled(labels.map(item => post("/v1/shadow/label", item)));
}

export function queueNoteTypeLabels(home: string, b: LogBinding, notes: readonly Note[]): void {
  if (b.vault.decide?.noteType !== "shadow") return;
  deferred(async () => {
    if (currentBinding(loadRegistry(home), b)) await label(home, b, notes);
  });
}

export function queueNoteTypeCreate(home: string, b: LogBinding, note: Note): void {
  if (b.vault.decide?.noteType !== "shadow") return;
  deferred(async () => {
    const config = loadRegistry(home);
    if (!currentBinding(config, b) || isDenied(join(b.vault.path, note.path), config.denyPaths)) return;
    const { data, body } = parseFrontmatter(note.source), current = data.type;
    if (typeof current !== "string" || !NOTE_TYPES.has(current)) return;
    const policy = piiPolicy(b.vault);
    const denies = [policy.email.notes, policy.phone.notes, policy.custom.notes, ...policy.patterns.map(p => p.action.notes)];
    const person = current === "person" || data.domain === "people";
    const pii = b.vault.kind === "personal" || person || denies.some(action => action !== "deny");
    const parts = [data.title, data.description, body].map(part => typeof part === "string" ? part : "");
    const excerpt = parts.map(part => part.slice(0, STATE_BYTES / 3)).join("\n");
    const state = new TextDecoder().decode(Buffer.from(excerpt).subarray(0, STATE_BYTES), { stream: true });
    // Deny cells still apply when the note was allowed through a local exception.
    const strictVault = typeof b.vault.pii === "object" ? { ...b.vault, pii: { ...b.vault.pii, allow: [] } } : b.vault;
    const withheld = (person && b.vault.kind === "org" && denies.includes("deny"))
      || screenContent(parts.join("\n"), strictVault, config).some(issue => issue.severity === "error")
      || screenContent(state, strictVault, config).some(issue => issue.severity === "error");
    const key = randomUUID(), at = Date.now();
    withDatabase(home, b, db => db.transaction(() => {
      db.run("INSERT INTO shadow VALUES (?, ?, ?, ?, ?, NULL, NULL, 'pending')", [key, scope(b), noteKey(note.path), at, current]);
      db.run("DELETE FROM shadow WHERE key IN (SELECT key FROM shadow ORDER BY at DESC, rowid DESC LIMIT -1 OFFSET ?)", [MAX_ROWS]);
    }).immediate());
    let outcome: Outcome = "failed", decision: string | null = null;
    try {
      const result = await post("/v1/systemone", {
        state: withheld ? "" : state,
        questions: { decision: { type: "choice", instructions: "Classify the vault note by its primary purpose.", criteria: Object.fromEntries([...NOTE_TYPES].map(type => [type, null])) } },
        adec: { questionId: QUESTION, current, pii, ...(/\p{Script=Hangul}/u.test(state) ? { tags: ["ko"] } : {}) },
      }) as { adec?: { id?: unknown; questionId?: unknown; abstain?: unknown } } | null;
      const answer = result?.adec;
      if (answer?.questionId === QUESTION && typeof answer.id === "string" && /^[a-f0-9]{32}$/.test(answer.id) && typeof answer.abstain === "boolean") {
        outcome = answer.abstain ? "abstained" : "sent";
        decision = answer.id;
      }
    } catch { /* Unavailable or invalid adec response. Record only its outcome class. */ }
    withDatabase(home, b, db => db.run("UPDATE shadow SET outcome = ?, decision = ? WHERE key = ?", [outcome, decision, key]));
    if (currentBinding(loadRegistry(home), b)) await label(home, b, []);
  });
}

export function noteTypeStatus(home: string, vault: VaultSpec, config: VmemConfig): { enabled: boolean; sent: number; abstained: number; failed: number } {
  const result = { enabled: vault.decide?.noteType === "shadow", sent: 0, abstained: 0, failed: 0 };
  if (!result.enabled) return result;
  try {
    const b = logBinding(vault, config);
    const db = database(home, b.denyPaths, false);
    try {
      const rows = db.query("SELECT outcome, count(*) AS count FROM shadow WHERE vault = ? AND at >= ? GROUP BY outcome")
        .all(scope(b), Date.now() - TTL) as { outcome: Outcome; count: number }[];
      for (const row of rows) if (row.outcome === "sent" || row.outcome === "abstained" || row.outcome === "failed") result[row.outcome] = row.count;
      result.sent += result.abstained;
    } finally { db.close(); }
  } catch { /* Missing telemetry does not affect vault health. */ }
  return result;
}
