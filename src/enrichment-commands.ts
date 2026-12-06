import { validArguments } from "@staix/mcp-stdio";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { canonicalPath, isDenied } from "./platform.ts";
import { loadRegistry } from "./registry.ts";
import { vaultOperationRefusal, vaultTools } from "./mcp-vault.ts";
import { absoluteExpectedRoot, ExpectedRootError, withExpectedRoot } from "./expected-root.ts";
import { intakeEnrichment, listEnrichmentWork, readEnrichment, reconcileEnrichment, withEnrichmentIntakeBatch, type EnrichmentIntakeRequest } from "./enrichment.ts";
import type { EnrichmentWriteSession } from "./enrichment-store.ts";
import { similarNotes } from "./enrichment-query.ts";
import { VaultIndex } from "./vault-index.ts";
import { UsageError } from "./text-output.ts";

const MAX_INPUT_BYTES = 2 * 1024 * 1024;
const MAX_BATCH_ITEMS = 32;
const tools = { work: "vmem_enrichment_work", intake: "vmem_enrichment_intake", get: "vmem_enrichment_get", reconcile: "vmem_enrichment_reconcile", similar: "vmem_similar" } as const;
type Action = keyof typeof tools;

function readInput(file: string, deny: string[]): unknown {
  if (file !== "-" && isDenied(canonicalPath(file), deny)) throw new UsageError("enrichment input is denied; choose an allowed file");
  let fd = 0;
  if (file !== "-") {
    try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) {
      if (["ELOOP", "EMLINK"].includes((error as NodeJS.ErrnoException).code ?? ""))
        throw new UsageError("enrichment input links are refused; pass the target file or use - for stdin");
      throw error;
    }
  }
  try {
    if (file !== "-") {
      const info = fstatSync(fd);
      if (!info.isFile() || info.size > MAX_INPUT_BYTES) throw new UsageError("enrichment input must be a regular file at most 2 MiB; split larger batches");
    }
    const bytes = Buffer.alloc(MAX_INPUT_BYTES + 1);
    let size = 0, count = 0;
    while (size < bytes.length && (count = readSync(fd, bytes, size, bytes.length - size, null)) > 0) size += count;
    if (size > MAX_INPUT_BYTES) throw new UsageError("enrichment input exceeds 2 MiB; split the batch");
    try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size))); }
    catch { throw new UsageError("enrichment input is not UTF-8 JSON; supply an object or array of request objects"); }
  } finally { if (file !== "-") closeSync(fd); }
}

const refused = vaultOperationRefusal;
const unregisteredVault = () => refused(Object.assign(new Error("enrichment vault field names an unregistered vault id; select an id from vmem vaults list"), { code: "V04" }));

/** CLI JSON avoids the MCP frame bound while using the same argument schemas and providers. */
export function runEnrichmentCommand(action: Action, args: string[], home: string, env: NodeJS.ProcessEnv) {
  const files = args.filter(arg => arg !== "--json");
  if (files.length !== 1 || args.length - files.length > 1 || (files[0] !== "-" && files[0]!.startsWith("-")))
    throw new UsageError("enrichment expects one JSON file or - for standard input; see the command help");
  const config = loadRegistry(home), ids = config.vaults.map(vault => vault.id);
  const defaultVault = ids.includes(config.defaultVault ?? "") ? config.defaultVault : (config.vaults.find(vault => vault.kind === "personal") ?? config.vaults[0])?.id;
  const schema = vaultTools(ids).find(tool => tool.name === tools[action])!.inputSchema;
  const input = readInput(files[0]!, config.denyPaths ?? []), batch = Array.isArray(input);
  const items = batch ? input : [input];
  if (!items.length || items.length > MAX_BATCH_ITEMS) throw new UsageError("enrichment batch must have 1..32 requests; split larger batches");

  const receipts: Record<string, unknown>[] = [];
  const accepted = items.flatMap((item: unknown, index: number) => {
    const requestedVault = (item as { vault?: unknown } | null)?.vault;
    if (typeof requestedVault === "string" && !ids.includes(requestedVault)) {
      receipts[index] = unregisteredVault();
      return [];
    }
    if (!validArguments(item, schema)) {
      receipts[index] = refused(new UsageError("enrichment request does not match the tool schema; check the command reference and correct the fields"));
      return [];
    }
    const request = item as Record<string, unknown>, vault = config.vaults.find(spec => spec.id === (request.vault ?? defaultVault));
    if (!vault) {
      receipts[index] = unregisteredVault();
      return [];
    }
    return [{ request, index, vault }];
  });
  const dispatch = ({ request, vault }: typeof accepted[number], session?: EnrichmentWriteSession): Record<string, unknown> => {
    const { expectedRoot, ...input } = request;
    const selected = { ...input, vault: vault.id };
    const invoke = () => {
      switch (action) {
        case "work": return listEnrichmentWork(home, selected as unknown as Parameters<typeof listEnrichmentWork>[1]);
        case "get": return readEnrichment(home, selected as unknown as Parameters<typeof readEnrichment>[1]);
        case "intake": return intakeEnrichment(home, { ...selected, channel: "cli" } as EnrichmentIntakeRequest, { env, session });
        case "reconcile": return reconcileEnrichment(home, { ...selected, channel: "cli" } as Parameters<typeof reconcileEnrichment>[1]);
        case "similar": {
          const index = new VaultIndex(home, vault, config.vaults.map(spec => spec.path));
          try { index.scan(); return { hits: similarNotes(home, vault.id, index, input.path as string, input.limit as number | undefined) }; }
          finally { index.close(); }
        }
      }
    };
    if (expectedRoot === undefined) return invoke();
    if (!session) return withExpectedRoot(home, vault.id, expectedRoot, invoke);
    if (!absoluteExpectedRoot(expectedRoot)) throw new ExpectedRootError("V01", "expected root must be an absolute path; supply the previewed vault directory");
    let matches = false;
    try { matches = realpathSync(expectedRoot) === vault.path; } catch { /* An unavailable path cannot match. */ }
    if (!matches) throw new ExpectedRootError("VAULT_DRIFT", "vault is registered elsewhere or its root is unavailable; check vmem vaults list, then preview again");
    return invoke();
  };

  const runItem = (item: typeof accepted[number], session?: EnrichmentWriteSession) => {
    try { receipts[item.index] = dispatch(item, session); }
    catch (error) { receipts[item.index] = refused(error); }
  };
  const first = accepted[0];
  if (batch && action === "intake" && first) {
    const group = accepted.filter(item => {
      if (item.vault.id === first.vault.id) return true;
      receipts[item.index] = refused(new UsageError("intake batch must target one vault; submit a separate batch for each vault"));
      return false;
    });
    try { withEnrichmentIntakeBatch(home, first.vault.id, session => { for (const item of group) runItem(item, session); }); }
    catch (error) {
      const failure = refused(error);
      const remaining = group.filter(item => !receipts[item.index]);
      for (const item of remaining) receipts[item.index] = failure;
      if (!remaining.length) {
        const index = group.at(-1)!.index;
        receipts[index] = { ...receipts[index], ok: false, issue: failure.issues[0]!.message };
      }
    }
  } else {
    for (const item of accepted) runItem(item);
  }
  return { text: JSON.stringify(batch ? receipts : receipts[0]), code: receipts.some(receipt => receipt.ok === false || receipt.refused === true) ? 1 : 0 };
}
