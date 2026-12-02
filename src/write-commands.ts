import { runtimeEnv } from "./runtime.ts";
import { COMMANDS as COMMAND_USAGE } from "./commands-table.ts";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { canonicalPath, isDenied } from "./platform.ts";
import { loadRegistry } from "./registry.ts";
import { basename } from "node:path";
import { applyWrite, MAX_WRITE_BYTES } from "./writer.ts";
import { notePath } from "./write-operations.ts";
import type { PatchEdit, WriteOp, WriteRequest } from "./write-types.ts";
import type { LogEvent } from "./log-types.ts";
import { LOG_EVENT_SCHEMA } from "./log-format.ts";
import { argumentError } from "./mcp.ts";
import { parseTidyMap, tidyVault, TIDY_RULES } from "./tidy.ts";
import { PLAIN, UsageError, type TextOptions } from "./text-output.ts";
import { renderTidy, renderWriteReceipt } from "./write-output.ts";
const COMMANDS = new Set(["new", "patch", "append", "frontmatter", "link", "supersede", "merge", "move", "delete", "tidy", "report", "check"]);
export function isWriteCommand(command: string): boolean { return COMMANDS.has(command); }
function object(text: string, label: string): Record<string, unknown> {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new UsageError(`${label}: invalid JSON`); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new UsageError(`${label}: expected object`);
  return value as Record<string, unknown>;
}
/** Read a `FILE|-` argument as UTF-8 within the write bound, refusing denied paths; also `vmem assert --batch`. */
export function input(file: string, home: string): string {
  if (file !== "-" && isDenied(canonicalPath(file), loadRegistry(home).denyPaths)) throw new Error("V06: input path denied");
  const fd = file === "-" ? 0 : openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (file !== "-" && (!stat.isFile() || stat.size > MAX_WRITE_BYTES)) throw new Error("input: expected regular file <=256 KiB");
    const buffer = Buffer.alloc(MAX_WRITE_BYTES + 1); let size = 0;
    while (size < buffer.length) { const count = readSync(fd, buffer, size, buffer.length - size, null); if (!count) break; size += count; }
    if (size > MAX_WRITE_BYTES) throw new Error("input: exceeds 256 KiB");
    const bytes = buffer.subarray(0, size), text = bytes.toString("utf8");
    if (!Buffer.from(text).equals(bytes)) throw new Error("input: invalid UTF-8");
    return text;
  } finally { if (file !== "-") closeSync(fd); }
}
/** `--log JSON` checked against the same closed schema as the MCP `log` argument; registry and screening checks follow in applyWrite. */
function logOption(text: string | undefined): { log?: LogEvent } {
  if (text === undefined) return {};
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new UsageError("--log: invalid JSON; expected {\"type\", \"project\", \"source\", \"note\"[, \"dest\"]}"); }
  const error = argumentError(value, LOG_EVENT_SCHEMA, "--log");
  if (error) throw new UsageError(`${error}; expected {"type", "project", "source", "note"[, "dest"]} as for log append`);
  return { log: value as LogEvent };
}
export function runWriteCommand(command: string, args: string[], home: string, env: NodeJS.ProcessEnv = runtimeEnv(), text: TextOptions = PLAIN): { text: string; code: number } {
  const valueOptions: Record<string, string[]> = {
    new: ["--type", "--domain", "--topics", "--description", "--title", "--source", "--confidence", "--status", "--extra", "--body"],
    patch: ["--old", "--new", "--edits", "--expected-sha"], append: ["--section", "--markdown", "--expected-sha"],
    frontmatter: ["--set", "--unset", "--expected-sha"], link: ["--relation", "--context"],
    merge: ["--fingerprint"], move: ["--fingerprint"], delete: ["--fingerprint"], tidy: ["--fingerprint", "--map"], report: ["--body"], check: ["--path"], supersede: [],
  };
  // For tidy, --log selects the log-redaction rule; tidy always writes its own LINT event. Check never appends an event.
  const values = valueOptions[command] ? [...valueOptions[command]!, ...(["tidy", "check"].includes(command) ? [] : ["--log"])] : undefined;
  if (!values) throw new Error("unknown writer command");
  const twoStep = ["merge", "move", "delete", "tidy"].includes(command);
  const booleans = ["--json", "--dry-run", ...(twoStep ? ["--confirm"] : []), ...(command === "link" ? ["--one-way"] : []), ...(command === "tidy" ? TIDY_RULES.map(rule => `--${rule}`).concat("--all") : [])];
  const flags: Record<string, string | boolean> = {}, positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("--")) { positional.push(arg); continue; }
    if (Object.hasOwn(flags, arg) || (!values.includes(arg) && !booleans.includes(arg))) throw new UsageError(`${command}: unknown or repeated option: ${arg}`);
    if (booleans.includes(arg)) flags[arg] = true;
    else {
      const value = args[++i];
      if (value === undefined || value.startsWith("--")) throw new UsageError(`${arg}: value required`);
      flags[arg] = value;
    }
  }
  const required = (name: string): string => { if (typeof flags[name] !== "string") throw new UsageError(`${name}: required`); return flags[name] as string; };
  const optional = (name: string): string | undefined => typeof flags[name] === "string" ? flags[name] as string : undefined;
  const usage = COMMAND_USAGE.find(item => item.name === command)!.usage;
  const targets = usage.slice(command.length).split(/\s+(?:--|\[)/, 1)[0]!.match(/<[^>]+>/g) ?? [];
  if (positional.length !== targets.length) {
    const expected = targets.length === 2 ? `${targets[0]} and one ${targets[1]}` : targets.join(" and ");
    throw new UsageError(`${command}: takes ${expected}; got ${Math.max(0, positional.length - 1)} targets`);
  }
  const vault = positional[0]!, target = positional[1]!;
  if (command === "tidy") {
    const all = flags["--all"] === true, rules = TIDY_RULES.filter(rule => all || flags[`--${rule}`] === true);
    if (all && TIDY_RULES.some(rule => flags[`--${rule}`] === true)) throw new UsageError("tidy: use rule flags or --all, not both");
    if (!rules.length) throw new UsageError("tidy: select at least one rule (--connections --escapes --enums --keys --sources --topics --secrets --log) or --all");
    if (flags["--dry-run"] && flags["--confirm"]) throw new UsageError("tidy: --dry-run and --confirm are exclusive");
    const mapText = optional("--map") !== undefined ? input(required("--map"), home) : undefined;
    const result = tidyVault(home, { vault, rules, ...(mapText !== undefined ? { map: parseTidyMap(mapText), mapText } : {}), confirm: flags["--confirm"] === true && !flags["--dry-run"], fingerprint: optional("--fingerprint"), channel: "cli" }, { env });
    return { text: flags["--json"] ? JSON.stringify(result) : renderTidy(result, text, { argv: [command, ...args], positional }), code: result.ok ? 0 : 1 };
  }
  let operation: WriteOp;
  switch (command) {
    case "new": {
      const frontmatter = optional("--extra") ? object(required("--extra"), "extra") : {};
      for (const key of ["type", "domain", "description", "title", "source", "confidence", "status"]) if (optional(`--${key}`) !== undefined) frontmatter[key] = optional(`--${key}`);
      if(optional("--source")?.trim().startsWith("["))try{frontmatter.source=JSON.parse(required("--source"));}catch{throw new UsageError("--source: expected a string or JSON array of strings");}
      if (optional("--topics") !== undefined) frontmatter.topics = required("--topics").split(",").filter(Boolean).map(value => value.startsWith("[[") ? value : `[[${value}]]`);
      operation = { op: "create", path: target, frontmatter, ...(optional("--body") ? { body: input(required("--body"), home) } : {}) }; break;
    }
    case "patch": {
      // --edits takes the same JSON array as the MCP `edits` argument.
      if (optional("--edits") === undefined) { operation = { op: "patch", path: target, oldString: required("--old"), newString: required("--new"), expectedSha: optional("--expected-sha") }; break; }
      if (optional("--old") !== undefined || optional("--new") !== undefined) throw new UsageError("patch: use --old/--new or --edits, not both");
      const text = input(required("--edits"), home);
      let edits: unknown;
      try { edits = JSON.parse(text); } catch { throw new UsageError("--edits: invalid JSON; expected an array of {oldString, newString}"); }
      if (!Array.isArray(edits)) throw new UsageError("--edits: expected a JSON array of {oldString, newString}");
      operation = { op: "patch", path: target, edits: edits as PatchEdit[], expectedSha: optional("--expected-sha") }; break;
    }
    case "append": operation = { op: "append", path: target, section: required("--section"), markdown: required("--markdown"), expectedSha: optional("--expected-sha") }; break;
    case "frontmatter": operation = { op: "frontmatter", path: target, set: optional("--set") ? object(required("--set"), "set") : {}, unset: optional("--unset")?.split(","), expectedSha: optional("--expected-sha") }; break;
    case "link": operation = { op: "link", from: target, to: positional[2]!, relation: required("--relation") as Extract<WriteOp, { op: "link" }>["relation"], context: optional("--context"), bidirectional: !flags["--one-way"] }; break;
    case "supersede": operation = { op: "supersede", old: target, next: positional[2]! }; break;
    case "merge": operation = { op: "merge", keep: target, absorb: positional[2]! }; break;
    case "move": operation = { op: "move", from: target, to: positional[2]! }; break;
    case "delete": operation = { op: "delete", path: target }; break;
    case "tidy": operation = { op: "tidy" }; break;
    case "report": operation = { op: "report", path: target, text: input(required("--body"), home) }; break;
    case "check": operation = { op: "check", path: notePath(optional("--path") ?? (target === "-" ? "checked-note" : basename(target))), text: input(target, home) }; break;
    default: throw new Error("unknown writer command");
  }
  const request: WriteRequest = { vault, operation, channel: "cli", dryRun: flags["--dry-run"] === true, confirm: flags["--confirm"] === true, fingerprint: optional("--fingerprint"), ...logOption(optional("--log")) };
  const result = applyWrite(home, request, { env });
  return { text: flags["--json"] ? JSON.stringify(result) : renderWriteReceipt(result, text, { argv: [command, ...args], positional }), code: result.ok && result.log?.ok !== false ? 0 : 1 };
}
