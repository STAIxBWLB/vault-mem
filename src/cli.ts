import { runEnrichmentCommand } from "./enrichment-commands.ts";
import { enrichmentUsage } from "./enrichment-store.ts";
import { pruneEnrichment } from "./enrichment.ts";
import { homeUnassignedEnrichment, rebindDiagnostics, rebindVault, type RebindWarning } from "./vault-rebind.ts";
import { noteTypeStatus } from "./note-type-shadow.ts";
import { SKILL_NAMES } from "./skills-install.ts";
import { MCP_ENV_KEYS, runtimeEnv } from "./runtime.ts";
import { agentMemInfo } from "./platform.ts";
import { runBriefCommand } from "./vault-brief.ts";
import { runProposalCommand } from "./proposal-commands.ts";
import { runSpecCommand, specTools } from "./mcp-spec.ts";
import { tidyVault, TIDY_RULES } from "./tidy.ts";
import { originCheck } from "./sync.ts";
import { registryIds } from "./vault-log.ts";
import { runAnalysisCommand } from "./analysis-commands.ts";
import { runLogCommand } from "./log-commands.ts";
import { runAssertCommand } from "./assert-command.ts";
import { runAssertionsCommand } from "./assertions-command.ts";
import { runOrgCommand } from "./org-commands.ts";
import { isWriteCommand, runWriteCommand } from "./write-commands.ts";
import { isReadCommand, runReadCommand } from "./read-commands.ts";
import { version } from "../package.json";
import { acceptsExpectedRoot, COMMANDS, commandUsage, completionDefinitions, completionScript, help, usageLines } from "./commands-table.ts";
import { VMEM_TOOL_NAMES, vaultTools } from "./mcp-vault.ts";
import { CONFIG_VERSION, effectiveDomains } from "./config.ts";
import { runSetup, type SetupMode } from "./setup.ts";
import { resolveHome, type ResolvedHome } from "./home.ts";
import { changeSettings, settingsSnapshot, addVault, addSpec, removeSpec, specStatus, effectivePii, loadRegistry, recoverRegistry, registryStatus, removeVault, setVaultPii } from "./registry.ts";
import { piiPolicy } from "./pii.ts";
import { vaultStats } from "./vault-stats.ts";
import { errorLine, paint, EXIT, terminalText } from "@staix/cli-output";
import { absoluteExpectedRoot, ExpectedRootError, expectedRootFlags, withExpectedRoot } from "./expected-root.ts";
import { renderWriteReceipt } from "./write-output.ts";
import { PLAIN, UsageError, shellWord, takeColorFlag, textOptions, type TextOptions } from "./text-output.ts";
import { renderDoctor, renderManifest, renderRecover, renderSettings, renderSkillsExport, renderRemove, renderSetup, renderSpecAdd, renderSpecsList, renderStats, renderStatus, renderVaultAdd, renderEnrichmentPrune, renderVaultRebind, renderVaultPii, renderVaultsList, type Manifest, type StatusResult } from "./cli-output.ts";
function parse(args: string[], allowed: string[], values: string[]) {
  const flags: Record<string, string | boolean> = {}, positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!;
    if (!word.startsWith("-")) { positional.push(word); continue; }
    if (!allowed.includes(word) || word in flags) throw new UsageError(`unknown or repeated option: ${word}`);
    if (values.includes(word)) {
      const value = args[++i];
      if (!value || value.startsWith("--")) throw new UsageError(`${word}: value required`);
      flags[word] = value;
    } else flags[word] = true;
  }
  return { flags, positional };
}
/** `vmem help <command>` and `<command> --help|-h`: that command's help entries. */
function commandHelp(args: string[], o: TextOptions): string | undefined {
  if (args[0] === "help" && args.length > 1) {
    const name = args.slice(1).join(" ");
    const text = commandUsage(name, o);
    if (!text) throw new UsageError(`help: unknown command ${name}; run vmem help for the command list`);
    return text;
  }
  if (args.includes("--")) return undefined;
  if (!["--help", "-h"].includes(args.at(-1) ?? "")) return undefined;
  const name = args.slice(0, -1).join(" ");
  if (!name) return undefined;
  return commandUsage(name, o);
}
type CliResult = { text: string; code: number };

/** The option is stripped at dispatch. Existing command parsers still validate their own flags and operands. */
function guardWriteArgs<T extends CliResult | Promise<CliResult>>(args: string[], env: NodeJS.ProcessEnv, text: TextOptions, work: (forward: string[], boundHome?: ResolvedHome) => T): T {
  if (!args.includes("--expected-root")) return work(args);
  const definitions = completionDefinitions();
  // Analysis accepts options before its subcommand. The other grouped parsers take it first.
  if (args[0] === "graph" && args[1]?.startsWith("--")) {
    const build = definitions.find(item => item.path.join(" ") === "graph build")!;
    let at = 1;
    while (args[at]?.startsWith("--")) {
      const value = build.options[args[at]!]?.value;
      at += value && args[at + 1] !== undefined && !args[at + 1]!.startsWith("--") ? 2 : 1;
    }
    if (args[at] === "build") args = ["graph", "build", ...args.slice(1, at), ...args.slice(at + 1)];
  }
  const command = COMMANDS.find(item => acceptsExpectedRoot(item) && (item.name === args[0] || item.name === args.slice(0, 2).join(" ")));
  if (!command) return work(args);
  const definition = definitions.find(item => item.path.join(" ") === command.name)!;
  const forward = args.slice(0, definition.path.length);
  let expectedRoot: string | undefined, vault: string | undefined, promotionTarget: string | undefined, json = false;
  for (let i = definition.path.length; i < args.length; i++) {
    const word = args[i]!;
    if (word === "--expected-root") {
      if (expectedRoot !== undefined) throw new UsageError("--expected-root: option repeated; pass it once with the absolute vault directory");
      const value = args[++i];
      if (!absoluteExpectedRoot(value)) throw new UsageError("--expected-root: expected an absolute vault directory; pass the path from the preview");
      expectedRoot = value;
      continue;
    }
    forward.push(word);
    if (word === "--json") json = true;
    if (definition.options[word]?.value && args[i + 1] !== undefined && !args[i + 1]!.startsWith("--")) {
      const value = args[++i]!;
      forward.push(value);
      if (word === "--to") promotionTarget = value;
    } else if (!word.startsWith("-")) vault ??= word;
  }
  if (expectedRoot === undefined) return work(args);
  const target = command.name === "promote" ? promotionTarget : vault;
  if (!target) return work(forward);
  const boundHome = resolveHome(env);
  try { return withExpectedRoot(boundHome.home, target, expectedRoot, () => work(forward, boundHome)); }
  catch (error) {
    if (!(error instanceof ExpectedRootError)) throw error;
    const receipt = { ok: false, applied: false, changes: [], indexUpdated: false, issues: [{ code: error.code, severity: "error" as const, message: error.message }] };
    return { text: json ? JSON.stringify(receipt) : renderWriteReceipt(receipt, text, { argv: args, positional: [target] }), code: 1 } as T;
  }
}
/** Where the text goes; library callers and tests default to a non-terminal, `main` passes the real stdout. */
export interface Stdout { isTTY?: boolean; columns?: number }
/** Runs one command; `--color=auto|always|never` is taken off first and decides the text options for `stdout`. */
export function run(args: string[], env: NodeJS.ProcessEnv = runtimeEnv(), stdout: Stdout = {}): { text: string; code: number } {
  const taken = takeColorFlag(args);
  const text = textOptions(taken.color, env, stdout, taken.ascii);
  const usage = commandHelp(taken.args, text);
  return usage ? { text: usage, code: 0 } : guardWriteArgs(taken.args, env, text, (args, boundHome) => runWith(args, env, text, boundHome));
}
function runWith(args: string[], env: NodeJS.ProcessEnv, text: TextOptions = PLAIN, boundHome?: ResolvedHome): { text: string; code: number } {
  const homeSelection = () => boundHome ?? resolveHome(env);
  if (!args.length || (args.length === 1 && ["--help", "-h", "help"].includes(args[0]!))) return { text: help(text), code: 0 };
  const usage = commandHelp(args, text);
  if (usage) return { text: usage, code: 0 };
  if (args.length === 1 && args[0] === "--version") return { text: version, code: 0 };
  if (args[0] === "manifest") {
    const { flags, positional } = parse(args.slice(1), ["--json"], []);
    if (positional.length) throw new UsageError("manifest: unexpected arguments");
    // Read-only tools are published as { name, readOnly: true } so installers can approve them without a hard-coded list.
    const readOnly = new Set([...vaultTools([]), ...specTools()].filter(t => t.annotations.readOnlyHint).map(t => t.name));
    const tools = VMEM_TOOL_NAMES.map(name => readOnly.has(name) ? { name, readOnly: true } : name);
    const manifest: Manifest = { name: "@staix/vault-mem", version, configVersion: CONFIG_VERSION, mcp: { server: "vmem", shared: true, env: [...MCP_ENV_KEYS], tools }, commands: COMMANDS.map(c => c.name), skills: SKILL_NAMES.map(name => `skills/${name}`), instructionBlock: "vault-instructions.md" };
    return { text: flags["--json"] ? JSON.stringify(manifest) : renderManifest(manifest, text), code: 0 };
  }
  if (args[0] === "setup") {
    const { flags, positional } = parse(args.slice(1), ["--apply", "--undo", "--json", "--root"], ["--root"]);
    if (positional.length !== 1 || (flags["--apply"] && flags["--undo"])) throw new UsageError("setup: requires one target and at most one of --apply/--undo");
    const mode: SetupMode = flags["--apply"] ? "apply" : flags["--undo"] ? "undo" : "dry-run";
    const report = runSetup(positional[0]!, mode, { home: homeSelection().home, env, ...(typeof flags["--root"] === "string" ? { root: flags["--root"] } : {}) });
    const apply = ["vmem", "setup", positional[0]!, "--apply", ...(typeof flags["--root"] === "string" ? ["--root", flags["--root"]] : [])].map(shellWord).join(" ");
    const failed = [...report.actions, report.console].some(a => a?.change === "refused") || (report.skills ?? []).some(s => s.refused || s.report?.actions.some(a => ["refused", "foreign", "modified"].includes(a.change)));
    const progress = report.applied || (mode === "dry-run" && (report.actions.some(a => ["add", "replace"].includes(a.change)) || (report.skills ?? []).some(s => s.report?.actions.some(a => ["install", "replace"].includes(a.change)))));
    return { text: flags["--json"] ? JSON.stringify(report) : renderSetup(report, text, apply), code: failed && !progress ? 1 : 0 };
  }
  if (args[0] === "completion") {
    if (args.length !== 2) throw new UsageError("completion: requires bash, zsh or fish");
    return { text: completionScript(args[1]!).trimEnd(), code: 0 };
  }
  if (args[0] === "settings") {
    const { flags, positional } = parse(args.slice(1), ["--set", "--confirm", "--fingerprint", "--json"], ["--set", "--fingerprint"]);
    if (positional.length !== 1) throw new UsageError("settings: supply one vault id; use vmem settings <vault> [--set JSON]");
    const home = homeSelection().home, value = flags["--set"];
    if (value === undefined) {
      if (flags["--confirm"] || flags["--fingerprint"]) throw new UsageError("settings: confirmation requires changes; use --set JSON with a preview fingerprint");
      const result = settingsSnapshot(home, positional[0]!);
      return { text: flags["--json"] ? JSON.stringify(result) : renderSettings(result, text), code: 0 };
    }
    let changes: unknown;
    try { changes = JSON.parse(String(value)); } catch { throw new UsageError("settings: invalid JSON; supply an object to --set"); }
    if (Boolean(flags["--confirm"]) !== Boolean(flags["--fingerprint"])) throw new UsageError("settings: --confirm and --fingerprint must be supplied together; preview first");
    const result = changeSettings(home, { vault: positional[0]!, changes: changes as import("./registry.ts").SettingsChanges, confirm: flags["--confirm"] === true, ...(typeof flags["--fingerprint"] === "string" ? { fingerprint: flags["--fingerprint"] } : {}) });
    const next = result.applied ? undefined : ["vmem", "settings", positional[0]!, "--set", String(value), "--confirm", "--fingerprint", result.fingerprint, ...expectedRootFlags()].map(shellWord).join(" ");
    return { text: flags["--json"] ? JSON.stringify({ ...result, ...(next ? { next } : {}) }) : renderSettings(result, text, next), code: 0 };
  }
  if (args[0] === "spec") return runSpecCommand(args.slice(1), env, text);
  if (args[0] === "similar") return runEnrichmentCommand("similar", args.slice(1), homeSelection().home, env);
  if (args[0] === "enrichment" && (args[1] === "work" || args[1] === "intake" || args[1] === "get" || args[1] === "reconcile"))
    return runEnrichmentCommand(args[1], args.slice(2), homeSelection().home, env);
  if (args[0] === "proposal") return runProposalCommand(args.slice(1), homeSelection().home, env, text);
  if (args[0] === "lint" || args[0] === "graph") return runAnalysisCommand(args[0],args.slice(1),homeSelection().home,env,text);
  if (args[0] === "promote" || args[0] === "sync") return runOrgCommand(args[0], args.slice(1), homeSelection().home, env, text);
  if (args[0] === "log") return runLogCommand(args.slice(1), homeSelection().home, env, text);
  if (args[0] === "assertions") return runAssertionsCommand(args.slice(1), homeSelection().home, env, text);
  if (args[0] === "assert") return runAssertCommand(args.slice(1), homeSelection().home, env, text);
  if (isWriteCommand(args[0]!)) return runWriteCommand(args[0]!, args.slice(1), homeSelection().home, env, text);
  if (args[0] === "brief") return runBriefCommand(args.slice(1), homeSelection().home, text);
  if (isReadCommand(args[0]!)) return runReadCommand(args[0]!, args.slice(1), homeSelection().home, text);
  const group = args[0] === "vaults" || args[0] === "specs" || args[0] === "enrichment";
  const command = group ? `${args[0]} ${args[1] ?? ""}` : args[0];
  const tail = args.slice(group ? 2 : 1);
  const options = command === "enrichment prune" ? ["--fingerprint", "--cursor"] : command === "vaults add" ? ["--kind", "--write", "--pii", "--remote", "--registry"] : command === "vaults rebind" ? ["--fingerprint", "--enrichment-from"] : command === "vaults pii" ? ["--set"] : command === "specs add" ? ["--write", "--pii"] : command === "stats" ? ["--days"] : [];
  const { flags, positional } = parse(tail, ["--json", ...options, ...(command === "enrichment prune" || command === "vaults rebind" || command === "vaults remove" || command === "specs remove" || command === "vaults pii" || command === "recover" ? ["--confirm"] : [])], options);
  const home = homeSelection();
  let result: unknown, code = 0, render: () => string;
  switch (command) {
    case "status": case "doctor": {
      if (positional.length) throw new UsageError(`${command}: unexpected arguments`);
      const config = loadRegistry(home.home);
      const unassignedEnrichment = new Set<string>();
      let diagnosed = false;
      const vaults = registryStatus(home.home).map(vault => {
        if (command === "status") {
          const spec = config.vaults.find(item => item.id === vault.id);
          if (vault.healthy && spec?.enrichment?.enabled) {
            return { ...vault, checks: undefined, enrichmentUsage: enrichmentUsage(home.home, spec, config) };
          }
        }
        if (command !== "doctor" || !vault.healthy) return { ...vault, checks: undefined };
        const checks: Record<string, { ok: boolean; issue?: string }> = {};
        let storageWarnings: RebindWarning[] = [];
        const spec = config.vaults.find(item => item.id === vault.id);
        if (spec) {
          try {
            const diagnostics = rebindDiagnostics(home.home, spec, config);
            storageWarnings = diagnostics.warnings;
            for (const binding of diagnostics.unassigned) unassignedEnrichment.add(binding);
            diagnosed = true;
          }
          catch (error) {
            const detail = error instanceof Error ? error.message : "unknown storage failure";
            storageWarnings = [{ code: "STORAGE_UNVERIFIED", message: detail, next: "Inspect the private proposal and enrichment stores and configured deny paths" }];
          }
        }
        if (vault.remote) {
          try {
            const checked = originCheck(vault.path, vault.remote, env, "doctor");
            checks.remote = { ok: checked.ok, ...(checked.issue ? { issue: checked.issue } : {}) };
          } catch (error) { checks.remote = { ok: false, issue: error instanceof Error ? error.message : "git failed" }; }
        }
        if (vault.registry) {
          try { registryIds(vault.registry, config.denyPaths); checks.registry = { ok: true }; }
          catch (error) { checks.registry = { ok: false, issue: error instanceof Error ? error.message : "cannot read project registry" }; }
        }
        let preview: ReturnType<typeof tidyVault> | undefined;
        try {
          if (vault.write !== "none") preview = tidyVault(home.home, { vault: vault.id, rules: [...TIDY_RULES] }, { env, validate: false });
        } catch (error) { checks.tidy = { ok: false, issue: error instanceof Error ? error.message : "cannot preview migration tidy" }; }
        if (preview && !preview.ok) {
          const failures = preview.issues.filter(issue => issue.code !== "POLICY" && issue.code !== "PII_POLICY");
          if (failures.length) checks.tidy = { ok: false, issue: failures.map(issue => `${issue.code}: ${issue.message}`).join("; ") };
        }
        const unparsable = preview?.reported.filter(item => item.message.startsWith("unparsable note skipped")).map(item => item.path) ?? [];
        const tidy = preview?.ok && (preview.notes.length || unparsable.length || Object.values(preview.counts).some(count => count > 0))
          ? { pending: preview.counts, notes: preview.notes.length, unparsable, hint: `Run vmem tidy ${vault.id} --all, then confirm its preview fingerprint to apply the migration.` }
          : undefined;
        return { ...vault, checks: Object.keys(checks).length ? checks : undefined, ...(storageWarnings.length ? { storageWarnings } : {}), ...(tidy ? { tidy } : {}) };
      });
      const sources = command === "doctor" && config.specs !== undefined ? specStatus(home.home, env) : undefined;
      const healthy = vaults.every(v => v.healthy && (!v.checks || Object.values(v.checks).every(check => check.ok))) && (!sources || sources.every(source => source.healthy));
      const shadow = command === "status" && config.vaults.some(vault => vault.decide?.noteType === "shadow")
        ? config.vaults.map(vault => ({ vault: vault.id, ...noteTypeStatus(home.home, vault, config) })) : undefined;
      const homeWarnings: RebindWarning[] = [];
      if (command === "doctor" && !diagnosed) {
        try {
          const found = homeUnassignedEnrichment(home.home, config);
          for (const binding of found.unassigned) unassignedEnrichment.add(binding);
          if (found.unreadable.length) homeWarnings.push({ code: "STORAGE_UNVERIFIED", message: `enrichment ownership cannot be verified for bindings ${found.unreadable.join(", ")}`, next: "Inspect VMEM_HOME/enrichment owner files and VMEM_HOME/proposals before choosing an enrichment binding" });
        }
        catch (error) {
          homeWarnings.push({ code: "STORAGE_UNVERIFIED", message: error instanceof Error ? error.message : "unknown storage failure", next: "Inspect the private proposal and enrichment stores and configured deny paths" });
        }
      }
      const storageWarnings: RebindWarning[] = unassignedEnrichment.size ? [...homeWarnings, {
        code: "UNASSIGNED_ENRICHMENT",
        message: `legacy enrichment sidecars have no verified vault ownership (bindings ${[...unassignedEnrichment].sort().join(", ")}); verify their origin in VMEM_HOME/enrichment before choosing a binding`,
        next: `${homeWarnings.length ? "Resolve the storage verification warning first, since rebind refuses while any sidecar owner is unreadable; then, a" : "A"}fter verifying ownership, run vmem vaults rebind <vault> --enrichment-from <binding> (vmem doctor --json prints each binding unwrapped) or move the sidecar aside under VMEM_HOME`,
      }] : homeWarnings;
      const status: StatusResult = { ...home, version, agentMem: agentMemInfo, healthy, vaults, ...(storageWarnings.length ? { storageWarnings } : {}), ...(shadow ? { noteTypeShadow: shadow } : {}), ...(config.specs !== undefined ? { specs: sources ?? config.specs } : {}) };
      result = status;
      render = () => command === "doctor" ? renderDoctor(status, text) : renderStatus(status, text);
      if (command === "doctor" && !healthy) code = 1;
      break;
    }
    case "enrichment prune": {
      if (positional.length !== 1) throw new UsageError("enrichment prune: choose one registered vault id; see vmem vaults list");
      const cursor = typeof flags["--cursor"] === "string" ? flags["--cursor"] : undefined;
      const pruned = pruneEnrichment(home.home, positional[0]!, {
        cursor,
        confirm: flags["--confirm"] === true,
        fingerprint: typeof flags["--fingerprint"] === "string" ? flags["--fingerprint"] : undefined,
      });
      result = pruned;
      render = () => renderEnrichmentPrune(pruned, text, expectedRootFlags(), cursor);
      break;
    }
    case "stats": {
      if (positional.length !== 1) throw new UsageError("stats: requires one vault id; use vmem stats <vault> [--days 1..3650]");
      const days = flags["--days"];
      if (days !== undefined && !/^[0-9]+$/.test(String(days))) throw new UsageError("stats: --days expects an integer 1..3650; omit it for the 30-day default");
      const stats = vaultStats(home.home, positional[0]!, days === undefined ? {} : { days: Number(days) });
      result = stats; render = () => renderStats(stats, text);
      if (stats.log.issues.length) code = 1;
      break;
    }
    case "recover": {
      if (positional.length) throw new UsageError("recover: unexpected arguments");
      const report = recoverRegistry(home.home, flags["--confirm"] === true);
      result = report; render = () => renderRecover(report, text);
      if (report.blocked) code = 1;
      break;
    }
    case "specs list": {
      if (positional.length) throw new UsageError("specs list: unexpected targets; use vmem specs list [--json]");
      const specs = loadRegistry(home.home).specs ?? [];
      result = specs; render = () => renderSpecsList(specs, text);
      break;
    }
    case "specs add": {
      if (positional.length !== 2) throw new UsageError("specs add: requires id and absolute repository root; use vmem specs add <id> <absolute-path> [--write mcp|cli|none] [--pii allow|deny]");
      const value: Record<string, unknown> = { id: positional[0], path: positional[1] };
      for (const option of options) if (flags[option] !== undefined) value[option.slice(2)] = flags[option];
      const added = { applied: true, spec: addSpec(home.home, value, env) };
      result = added; render = () => renderSpecAdd(added, text);
      break;
    }
    case "specs remove": {
      if (positional.length !== 1) throw new UsageError("specs remove: requires one id; use vmem specs list, then vmem specs remove <id> [--confirm]");
      const removed = removeSpec(home.home, positional[0]!, flags["--confirm"] === true);
      result = removed; render = () => renderRemove("specs", removed, text);
      break;
    }
    case "vaults list": {
      if (positional.length) throw new UsageError("vaults list: unexpected arguments");
      const vaults = loadRegistry(home.home).vaults.map(v => ({ ...v, domains: effectiveDomains(v), pii: effectivePii(v), piiPolicy: piiPolicy(v) }));
      result = vaults; render = () => renderVaultsList(vaults, text);
      break;
    }
    case "vaults add": {
      if (positional.length !== 2) throw new UsageError("vaults add: requires id and absolute path");
      const value: Record<string, unknown> = { id: positional[0], path: positional[1] };
      for (const option of options) if (flags[option] !== undefined) value[option.slice(2)] = flags[option];
      const added = { applied: true, vault: addVault(home.home, value) };
      result = added; render = () => renderVaultAdd(added, text);
      break;
    }
    case "vaults pii": {
      if (positional.length !== 1) throw new UsageError("vaults pii: requires id");
      const raw = flags["--set"];
      if (raw === undefined && flags["--confirm"] === true) throw new UsageError("vaults pii: --confirm requires --set");
      let value: unknown;
      if (typeof raw === "string") { if (raw === "allow" || raw === "deny") value = raw; else { try { value = JSON.parse(raw); } catch { throw new UsageError("vaults pii: --set expects allow, deny or a JSON policy object"); } } }
      const pii = setVaultPii(home.home, positional[0]!, value, flags["--confirm"] === true);
      const confirm = typeof raw === "string" ? ["vmem", "vaults", "pii", positional[0]!, "--set", raw, "--confirm", ...expectedRootFlags()].map(shellWord).join(" ") : undefined;
      result = pii; render = () => renderVaultPii(pii, text, confirm);
      break;
    }
    case "vaults rebind": {
      if (positional.length !== 1) throw new UsageError("vaults rebind: choose one registered vault id; see vmem vaults list");
      const enrichmentFrom = typeof flags["--enrichment-from"] === "string" ? flags["--enrichment-from"] : undefined;
      const rebound = rebindVault(home.home, positional[0]!, {
        confirm: flags["--confirm"] === true,
        fingerprint: typeof flags["--fingerprint"] === "string" ? flags["--fingerprint"] : undefined,
        enrichmentFrom,
      });
      result = rebound;
      render = () => renderVaultRebind(rebound, text, [...(enrichmentFrom ? ["--enrichment-from", enrichmentFrom] : []), ...expectedRootFlags()]);
      break;
    }
    case "vaults remove": {
      if (positional.length !== 1) throw new UsageError("vaults remove: requires id");
      const removed = removeVault(home.home, positional[0]!, flags["--confirm"] === true);
      result = removed; render = () => renderRemove("vaults", removed, text);
      break;
    }
    default: throw new UsageError(`unknown command: ${command}; use --help`);
  }
  return { text: flags["--json"] ? JSON.stringify(result) : render(), code };
}
/** Parse the transport options before loading the MCP provider. */
export async function runMcp(args: string[] = []): Promise<void> {
  const { flags, positional } = parse(args, ["--listen", "--idle-exit-ms"], ["--listen", "--idle-exit-ms"]);
  const socket = typeof flags["--listen"] === "string" ? flags["--listen"] : undefined;
  const idle = flags["--idle-exit-ms"];
  if (positional.length || (idle !== undefined && !socket)) throw new UsageError("mcp: unexpected arguments or idle limit without a socket; use vmem help mcp");
  if (idle !== undefined && (typeof idle !== "string" || !/^[0-9]+$/.test(idle) || Number(idle) > 2_147_483_647)) {
    throw new UsageError("--idle-exit-ms is outside the timer range; pass an integer from 0 to 2147483647");
  }
  const { runMcpTransport } = await import("./mcp-session.ts");
  await runMcpTransport(socket, idle === undefined ? undefined : Number(idle));
}
/** Async commands. Only `promote-from-amem` and `skills mine` load the agent-mem seam, and only when they run. */
export async function runAsync(argv: string[], env: NodeJS.ProcessEnv = runtimeEnv(), io: { stdinIsTTY?: boolean; stdout?: Stdout } = {}): Promise<{ text: string; code: number }> {
  const taken = takeColorFlag(argv), args = taken.args, text = textOptions(taken.color, env, io.stdout ?? {}, taken.ascii);
  const usage = commandHelp(args, text);
  if (usage) return { text: usage, code: 0 };
  if (args[0] === "skills" && args[1] === "export") {
    const { flags, positional } = parse(args.slice(2), ["--json"], []);
    if (positional.length !== 1) throw new UsageError("skills export: provide one destination directory; use vmem skills export <dir>");
    const { exportSkills } = await import("./skills-install.ts");
    const report = exportSkills(positional[0]!);
    const failed = report.actions.some(a => ["refused", "foreign", "modified"].includes(a.change));
    const changed = report.actions.some(a => ["install", "replace"].includes(a.change));
    return { text: flags["--json"] ? JSON.stringify(report) : renderSkillsExport(report, text), code: failed && !changed ? 1 : 0 };
  }
  if (args[0] === "skills") {
    const { runSkillsCommand } = await import("./skills-mine.ts");
    return runSkillsCommand(args.slice(1), resolveHome(env).home, env, text);
  }
  if (args[0] === "evidence" && args.includes("--cross-store")) {
    const { runCrossStoreEvidence } = await import("./evidence-command.ts");
    return runCrossStoreEvidence(args.slice(1), resolveHome(env).home, env, text);
  }
  if (args[0] !== "promote-from-amem") return guardWriteArgs(args, env, text, (forward, boundHome) => runWith(forward, env, text, boundHome));
  const { runPromoteCommand } = await import("./promote-command.ts");
  return guardWriteArgs(args, env, text, (forward, boundHome) => runPromoteCommand(forward.slice(1), (boundHome ?? resolveHome(env)).home, env, io, text));
}
export async function mainAsync(args: string[]): Promise<number> {
  try { const output = await runAsync(args, runtimeEnv(), { stdinIsTTY: process.stdin.isTTY === true, stdout: process.stdout }); console.log(output.text); return output.code; }
  catch (error) { return reportError(error, args); }
}
export function main(args: string[]): number {
  try { const output = run(args, runtimeEnv(), process.stdout); console.log(output.text); return output.code; }
  catch (error) { return reportError(error, args); }
}

export function reportError(error: unknown, args: string[]): number {
  let color: string | undefined, ascii = false;
  try { ({ color, ascii = false } = takeColorFlag(args)); } catch { color = "never"; }
  let options: TextOptions;
  try { options = textOptions(color, runtimeEnv(), process.stderr, ascii); } catch { options = PLAIN; }
  const line = errorLine("vmem", terminalText(error instanceof Error ? error.message : "operation failed", { singleLine: true }), "", { tty: process.stderr.isTTY === true, ascii: options.ascii === true })[0]!;
  console.error(paint([{ text: line, role: "error" }], options.color));
  if (!(error instanceof UsageError)) return EXIT.fail;
  let words = args;
  try { words = takeColorFlag(args).args; } catch { /* invalid color still receives a general usage */ }
  const entry = [...COMMANDS].sort((a, b) => b.name.length - a.name.length).find(item => item.name.split(" ").every((word, i) => words[i] === word));
  // The usage within 80 columns (standard v1), or its short form when it would take more than four lines.
  for (const line of usageLines(entry?.name, options.columns)) console.error(line);
  console.error(`Run 'vmem help${entry ? ` ${entry.name}` : ""}' for details.`);
  return EXIT.usage;
}
