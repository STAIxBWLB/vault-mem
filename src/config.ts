import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export const CONFIG_FILE = "vmem.config.json";
export const MAX_CONFIG_BYTES = 64 * 1024;
/** A flat note table; keyColumn is 1-based and bounded to 1..64. */
export interface CanonTableSpec { path: string; keyColumn?: number }
export interface VaultSpec {
  id: string;
  path: string;
  kind: "personal" | "org";
  write: "mcp" | "cli" | "none";
  pii?: "allow" | "deny" | PiiSpec;
  remote?: string;
  registry?: string;
  domains?: string[];
  canonTables?: CanonTableSpec[];
  graph?: { resolution?: number };
  enrichment?: { enabled: boolean };
  /** Only `noteType: "shadow"` enables shadowing; another value comes from a newer config format and is kept off. */
  decide?: { noteType?: unknown };
}
/** Advisory canonical tables and note-type shadowing do not participate in mutation identity or policy. */
export function mutationVault(vault: VaultSpec): Omit<VaultSpec, "canonTables" | "decide"> {
  const { canonTables: _, decide: _shadow, ...mutation } = vault;
  return mutation;
}
/** Canonical built-ins; vault declarations add ids without replacing these. */
export const BUILTIN_DOMAINS: readonly string[] = Object.freeze(["research", "projects", "teaching", "operations", "people", "ai-practice"]);
export function effectiveDomains(vault: Pick<VaultSpec, "domains">): string[] {
  return [...new Set([...BUILTIN_DOMAINS, ...(vault.domains ?? [])])];
}
/** A named, actionable domain refusal shared by writers and promotion targets. */
export function domainProblem(value: unknown, vault: VaultSpec): string | undefined {
  const domains = effectiveDomains(vault);
  if (typeof value !== "string" || !/^[a-z][a-z0-9-]{0,31}(?![\s\S])/.test(value)) return `domain is missing or not a valid id for vault ${vault.id}; set domain to one of ${domains.join(", ")}`;
  if (domains.includes(value)) return undefined;
  return `domain ${value} is not declared for vault ${vault.id}; choose ${domains.join(", ")} or add the id to this vault's domains in ${CONFIG_FILE}`;
}
export type PiiAction = "allow" | "warn" | "deny";
export const PII_SURFACES = ["notes", "log", "promotion"] as const;
export type PiiSurface = typeof PII_SURFACES[number];
export type PiiCell = PiiAction | Partial<Record<PiiSurface, PiiAction>>;
export interface PiiPattern { name: string; regex: string; action?: PiiCell }
/** Fine-grained PII policy: per category, optionally per surface; omitted cells take the vault default. */
export interface PiiSpec { email?: PiiCell; phone?: PiiCell; custom?: PiiCell; patterns?: PiiPattern[]; allow?: string[] }
/**
 * The config format this build writes. A build that adds a key bumps it. A config whose `version` is newer
 * than this build is read tolerantly: unknown keys are kept as they are and written back unchanged, so an
 * older vmem can share a config with a newer one. At or below this version unknown keys stay errors (typos).
 * An absent `version` means 1. Registry writes add format 2 for `specs`, 3 for vault `domains`, 4 for vault `canonTables`, and 5 for default vault or graph options, 6 for enrichment, and 7 for decision shadowing; otherwise they keep the existing version field.
 */
export const CONFIG_VERSION = 7;
export interface SpecSourceSpec { id: string; path: string; write: "mcp" | "cli" | "none"; pii: "allow" | "deny" }
export interface VmemConfig { version?: number; home?: string; vaults: VaultSpec[]; specs?: SpecSourceSpec[]; denyPaths?: string[]; piiPatterns?: string[]; defaultVault?: string }
const controls = /[\x00-\x1f\x7f]/;
function object(value: unknown, keys: string[], label: string, tolerant = false): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label}: expected object`);
  const record = value as Record<string, unknown>;
  if (!tolerant) for (const key of Object.keys(record)) if (!keys.includes(key)) throw new Error(`${label}: unknown key ${key}`);
  return record;
}
/** True when `config` is in a format newer than this build: its unknown keys are kept, not refused. */
export function newerFormat(config: unknown): boolean {
  const version = config && typeof config === "object" ? (config as { version?: unknown }).version : undefined;
  return typeof version === "number" && Number.isSafeInteger(version) && version > CONFIG_VERSION;
}
/** The keys of `record` this build does not know, kept only when the config is newer than this build. */
function unknown(record: Record<string, unknown>, keys: string[], tolerant: boolean): Record<string, unknown> {
  return tolerant ? Object.fromEntries(Object.entries(record).filter(([key]) => !keys.includes(key))) : {};
}
function string(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim() || controls.test(value)) throw new Error(`${label}: expected nonempty string without control characters`);
  return value;
}
export function absolute(value: unknown, label: string): string {
  const text = string(value, label);
  if (!isAbsolute(text)) throw new Error(`${label}: expected absolute path`);
  return text;
}
function strings(value: unknown, label: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 64) throw new Error(`${label}: expected at most 64 strings`);
  return value.map((item) => {
    const text = string(item, label);
    if (Buffer.byteLength(text) > 256) throw new Error(`${label}: item exceeds 256 bytes`);
    return text;
  });
}
const ACTIONS = new Set(["allow", "warn", "deny"]);
function cell(value: unknown, label: string, tolerant = false): PiiCell {
  if (typeof value === "string") {
    if (!ACTIONS.has(value)) throw new Error(`${label}: expected allow, warn or deny`);
    return value as PiiAction;
  }
  const record = object(value, [...PII_SURFACES], label, tolerant), result = unknown(record, [...PII_SURFACES], tolerant) as Partial<Record<PiiSurface, PiiAction>>;
  for (const surface of PII_SURFACES) if (record[surface] !== undefined) {
    if (typeof record[surface] !== "string" || !ACTIONS.has(record[surface] as string)) throw new Error(`${label}.${surface}: expected allow, warn or deny`);
    result[surface] = record[surface] as PiiAction;
  }
  return result;
}
/** Validate `vault.pii`: the `allow`/`deny` shorthand or a PiiSpec object. */
export function parsePii(value: unknown, tolerant = false): "allow" | "deny" | PiiSpec {
  if (value === "allow" || value === "deny") return value;
  if (typeof value === "string") throw new Error("vault.pii: expected allow, deny or a policy object");
  const raw = object(value, PII_KEYS, "vault.pii", tolerant), spec: PiiSpec = unknown(raw, PII_KEYS, tolerant);
  for (const key of ["email", "phone", "custom"] as const) if (raw[key] !== undefined) spec[key] = cell(raw[key], `vault.pii.${key}`, tolerant);
  if (raw.patterns !== undefined) {
    if (!Array.isArray(raw.patterns) || raw.patterns.length > 32) throw new Error("vault.pii.patterns: expected at most 32 patterns");
    const names = new Set<string>();
    spec.patterns = raw.patterns.map((item, index) => {
      const p = object(item, PATTERN_KEYS, `vault.pii.patterns[${index}]`, tolerant);
      const name = string(p.name, "vault.pii.patterns.name"), regex = string(p.regex, "vault.pii.patterns.regex");
      if (!/^[a-z][a-z0-9-]{0,31}$/.test(name) || names.has(name)) throw new Error(`vault.pii.patterns: invalid or duplicate name ${name.slice(0, 40)}`);
      if (Buffer.byteLength(regex) > 256) throw new Error("vault.pii.patterns.regex: exceeds 256 bytes");
      try { new RegExp(regex, "u"); } catch { throw new Error(`vault.pii.patterns.${name}: invalid regular expression`); }
      names.add(name);
      return { ...unknown(p, PATTERN_KEYS, tolerant), name, regex, ...(p.action !== undefined ? { action: cell(p.action, `vault.pii.patterns.${name}.action`, tolerant) } : {}) };
    });
  }
  if (raw.allow !== undefined) spec.allow = strings(raw.allow, "vault.pii.allow");
  return spec;
}
const PII_KEYS = ["email", "phone", "custom", "patterns", "allow"], PATTERN_KEYS = ["name", "regex", "action"];
/** Members of a parsed policy that this build does not know (kept from a newer-format config), as dotted paths. */
export function piiExtensions(pii: VaultSpec["pii"]): string[] {
  if (!pii || typeof pii !== "object") return [];
  const extra = (value: unknown, keys: readonly string[], at: string) => value && typeof value === "object" ? Object.keys(value).filter(key => !keys.includes(key)).map(key => at + key) : [];
  const record = pii as Record<string, unknown>;
  return [...extra(record, PII_KEYS, ""), ...(["email", "phone", "custom"] as const).flatMap(key => extra(record[key], PII_SURFACES, `${key}.`)),
    ...(pii.patterns ?? []).flatMap(p => [...extra(p, PATTERN_KEYS, `patterns.${p.name}.`), ...extra(p.action, PII_SURFACES, `patterns.${p.name}.action.`)])];
}
/**
 * Fail closed: a vault whose PII policy has members this build does not know (kept from a newer-format config)
 * cannot be screened as that policy asks, so every write and log append on it is refused with this reason.
 */
export function unenforceablePii(vault: VaultSpec): string | undefined {
  const members = piiExtensions(vault.pii);
  return members.length ? `vault ${vault.id}: PII policy has members this vmem cannot enforce (${members.slice(0, 8).join(", ")}); write with the newer vmem that wrote the policy` : undefined;
}
function parseCanonTables(value: unknown, tolerant: boolean): CanonTableSpec[] {
  try {
    if (!Array.isArray(value) || value.length > 16) throw new Error("vault.canonTables: expected at most 16 table entries");
    const seen = new Set<string>();
    return value.map(item => {
      const keys = ["path", "keyColumn"], raw = object(item, keys, "vault.canonTables entry", tolerant);
      const path = raw.path;
      if (typeof path !== "string" || Buffer.byteLength(path) > 256 || !/^notes\/[^/]+\.md$/.test(path) || path.slice(6).startsWith(".") || path.includes("\\") || /[\p{Cc}]/u.test(path)) throw new Error("vault.canonTables.path: expected a literal flat notes/<name>.md path of at most 256 bytes without traversal, dot paths, backslashes or control characters");
      const keyColumn = raw.keyColumn;
      if (keyColumn !== undefined && (typeof keyColumn !== "number" || !Number.isInteger(keyColumn) || keyColumn < 1 || keyColumn > 64)) throw new Error("vault.canonTables.keyColumn: expected a 1-based integer column from 1 to 64");
      const identity = JSON.stringify([path, keyColumn ?? 1]);
      if (seen.has(identity)) throw new Error("vault.canonTables: duplicate path and key column; keep one entry per path and key column");
      seen.add(identity);
      return { ...unknown(raw, keys, tolerant), path, ...(keyColumn !== undefined ? { keyColumn } : {}) };
    });
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : "vault.canonTables: invalid table entries"}; fix canonTables in vmem.config.json`);
  }
}
export function parseVault(value: unknown, tolerant = false): VaultSpec {
  const keys = ["id", "path", "kind", "write", "pii", "remote", "registry", "domains", "canonTables", "graph", "enrichment", "decide"], v = object(value, keys, "vault", tolerant);
  const id = string(v.id, "vault.id");
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(id)) throw new Error("vault.id: invalid id");
  if (v.kind !== "personal" && v.kind !== "org") throw new Error("vault.kind: expected personal or org");
  if (v.write !== "mcp" && v.write !== "cli" && v.write !== "none") throw new Error("vault.write: expected mcp, cli or none");
  const result: VaultSpec = { ...unknown(v, keys, tolerant), id, path: absolute(v.path, "vault.path"), kind: v.kind, write: v.write };
  if (v.pii !== undefined) result.pii = parsePii(v.pii, tolerant);
  if (v.remote !== undefined) result.remote = string(v.remote, "vault.remote");
  if (v.registry !== undefined) result.registry = absolute(v.registry, "vault.registry");
  if (v.domains !== undefined) {
    if (!Array.isArray(v.domains) || v.domains.length > 16 || v.domains.some(id => typeof id !== "string" || !/^[a-z][a-z0-9-]{0,31}(?![\s\S])/.test(id))) {
      throw new Error("vault.domains: expected at most 16 ids matching [a-z][a-z0-9-]{0,31}; fix domains in vmem.config.json");
    }
    result.domains = [...v.domains];
  }
  if (v.canonTables !== undefined) result.canonTables = parseCanonTables(v.canonTables, tolerant);
  if (v.enrichment !== undefined) {
    const enrichment = object(v.enrichment, ["enabled"], "vault.enrichment", tolerant);
    if (typeof enrichment.enabled !== "boolean") throw new Error("vault.enrichment.enabled: expected true or false; correct the vault setting");
    result.enrichment = { ...unknown(enrichment, ["enabled"], tolerant), enabled: enrichment.enabled };
  }
  if (v.decide !== undefined) {
    const decide = object(v.decide, ["noteType"], "vault.decide", tolerant);
    // A newer format may add modes: keep its value for write-back; only "shadow" turns shadowing on here.
    if (decide.noteType !== "shadow" && !tolerant) throw new Error("vault.decide.noteType: expected shadow; remove decide to turn shadowing off");
    result.decide = { ...decide };
  }
  if (v.graph !== undefined) {
    const graph = object(v.graph, ["resolution"], "vault.graph", tolerant);
    if (graph.resolution !== undefined && (typeof graph.resolution !== "number" || !Number.isFinite(graph.resolution) || graph.resolution <= 0 || graph.resolution > 100)) throw new Error("vault.graph.resolution: expected a number above 0 and at most 100; set a valid graph resolution");
    result.graph = { ...unknown(graph, ["resolution"], tolerant), ...(graph.resolution !== undefined ? { resolution: graph.resolution as number } : {}) };
  }
  return result;
}
/** Spec sources have their own registry shape; they are not vaults. */
export function parseSpec(value: unknown, tolerant = false): SpecSourceSpec {
  try {
    const keys = ["id", "path", "write", "pii"], raw = object(value, keys, "spec source", tolerant);
    const id = string(raw.id, "spec source.id");
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(id)) throw new Error("spec source.id: expected a lowercase letter followed by at most 31 lowercase letters, digits or hyphens");
    const write = raw.write === undefined ? "none" : raw.write, pii = raw.pii === undefined ? "deny" : raw.pii;
    if (write !== "mcp" && write !== "cli" && write !== "none") throw new Error("spec source.write: expected mcp, cli or none");
    if (pii !== "allow" && pii !== "deny") throw new Error("spec source.pii: expected allow or deny");
    return { ...unknown(raw, keys, tolerant), id, path: absolute(raw.path, "spec source.path"), write, pii };
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : "invalid spec source"}; use vmem specs add <id> <absolute-path> with --write mcp|cli|none and --pii allow|deny`);
  }
}
export function parseConfig(value: unknown): VmemConfig {
  const keys = ["version", "home", "vaults", "specs", "denyPaths", "piiPatterns", "defaultVault"];
  const version = (value as Record<string, unknown> | null)?.version;
  if (version !== undefined && (!Number.isSafeInteger(version) || (version as number) < 1)) throw new Error("config.version: expected a positive integer");
  const tolerant = newerFormat(value), raw = object(value, keys, "config", tolerant);
  const stamp = version === undefined ? {} : { version: version as number };
  if (raw.home !== undefined) {
    if (["vaults", "specs", "denyPaths", "piiPatterns", "defaultVault"].some(key => raw[key] !== undefined)) throw new Error("config: home pointer must not contain vaults, specs or policy; put source entries in the pointed-to home config");
    return { ...unknown(raw, keys, tolerant), ...stamp, home: absolute(raw.home, "config.home"), vaults: [] };
  }
  const vaultInput = raw.vaults === undefined && raw.specs !== undefined ? [] : raw.vaults;
  if (!Array.isArray(vaultInput)) throw new Error("config.vaults: expected array");
  const vaults = vaultInput.map(item => parseVault(item, tolerant));
  if (raw.specs !== undefined && !Array.isArray(raw.specs)) throw new Error("config.specs: expected an array; list spec source entries in specs");
  const specs = (raw.specs as unknown[] | undefined)?.map(item => parseSpec(item, tolerant));
  if (specs && new Set([...vaults, ...specs].map(source => source.id)).size !== vaults.length + specs.length) throw new Error("config: duplicate source id across vaults/specs; give each registered source a unique id");
  if (specs && new Set(specs.map(source => source.path)).size !== specs.length) throw new Error("config: duplicate spec source path; keep only one entry for each repository root");
  if (new Set(vaults.map(v => v.id)).size !== vaults.length) throw new Error("config: duplicate vault id");
  if (new Set(vaults.map(v => v.path)).size !== vaults.length) throw new Error("config: duplicate vault path");
  const defaultVault = raw.defaultVault === undefined ? undefined : string(raw.defaultVault, "config.defaultVault");
  if (defaultVault !== undefined && !/^[a-z][a-z0-9-]{0,31}$/.test(defaultVault)) throw new Error("config.defaultVault: invalid vault id; choose an id from vmem vaults list");
  const denyPaths = strings(raw.denyPaths, "denyPaths"), piiPatterns = strings(raw.piiPatterns, "piiPatterns");
  for (const pattern of piiPatterns ?? []) {
    try { new RegExp(pattern); } catch { throw new Error("piiPatterns: invalid regular expression"); }
  }
  return { ...unknown(raw, keys, tolerant), ...stamp, vaults, ...(defaultVault !== undefined ? { defaultVault } : {}), ...(specs !== undefined ? { specs } : {}), ...(denyPaths ? { denyPaths } : {}), ...(piiPatterns ? { piiPatterns } : {}) };
}
/** Bounded descriptor read: reject links, devices and oversized/growing files. */
export function readConfig(home: string): VmemConfig {
  const file = join(home, CONFIG_FILE);
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { vaults: [] };
    throw new Error(`${file}: cannot read plain config file`, { cause: error });
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) throw new Error(`${file}: expected plain file <= ${MAX_CONFIG_BYTES} bytes`);
    const buffer = Buffer.alloc(MAX_CONFIG_BYTES + 1);
    let size = 0;
    while (size < buffer.length) {
      const n = readSync(fd, buffer, size, buffer.length - size, null);
      if (!n) break;
      size += n;
    }
    if (size > MAX_CONFIG_BYTES) throw new Error(`${file}: config too large`);
    let parsed: unknown;
    // Do not echo parser messages: they can quote config content.
    try { parsed = JSON.parse(buffer.subarray(0, size).toString("utf8")); }
    catch { throw new Error(`${file}: invalid JSON`); }
    try { return parseConfig(parsed); }
    catch (error) { throw new Error(`${file}: ${error instanceof Error ? error.message : "invalid config"}`, { cause: error }); }
  } finally { closeSync(fd); }
}
