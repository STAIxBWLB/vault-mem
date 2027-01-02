# Changelog

## [Unreleased]

## [0.26.9] - 2027-01-02

- `vmem skills mine` hides whole paths whose names hold spaces or other signs (#506): in quotes up to the closing one, and a drive path without quotes up to the last name on its line that a `\` comes before. Text between such a path and a later `\` on the same line is hidden with it. A quote right before a path counts as an opening one even where it closed an earlier text, so what follows up to the next quote is hidden too. A page break ends a path.
- `vmem skills mine` hides a lowercase drive path that follows Korean, Chinese or Japanese text without a space, one that follows a longer compiler flag such as `-isystem` with either separator, and one that a further drive path continues (#507). Parts of them stayed in the samples.
- `vmem skills mine` looks for configured patterns in a record with and without the blank ends that it drops, so a pattern that needs the last line break matches too (#507).
- `vmem promote-from-amem --all-projects` reports under `skipped` a renamed project that has only an unreadable shard of its older key, and a shard whose `project.json` is missing, by its directory (#502). Both were left out without a word. Where the policy withholds a project's key, the directory of a shard with damaged descriptor files is named instead of `(withheld)`, and the next step is shown.
- Promotion reports a symbolic link in place of a project shard and refuses a memory home split into shards whose `projects` directory is one (#502).
- The compiled executable bundles agent-mem 0.73.1; 0.26.8 bundled 0.73.0 (#513). vmem finds and records the same vault links with both, also for shared entries saved under an older key of a renamed project.

## [0.26.8] - 2027-01-02

- `vmem skills mine` applies the memory home's own `piiPatterns` and `denyPaths` to curated entries and captured rows, and stops when that configuration cannot be read (#498). `vmem evidence --cross-store` applies them with every supported agent-mem version.
- Promotion and cross-store evidence match vmem's `piiPatterns` as regular expressions too (#499). They were only compared as literal text, so an entry that a pattern refuses in a note could still be listed. A project that `--all-projects` skips and whose key they withhold is reported as `(withheld)`.
- `vmem skills mine` masks emails and Windows paths in every character width, with a lowercase drive letter and with invisible characters in them (#503). A path still ends at a space or another sign in a name (#506). Samples are masked again as the one line that is shown, which has no terminal sequences, and after the cut, and the memory home's own policy is compared with that line too (#504).
- Promotion compares the memory home's own policy with the title and draft it makes out of an entry, as it does vmem's `piiPatterns`, and the console leaves out a candidate whose title matches once it is cut to 160 characters (#504).
- A log of renamed projects (`aliases.jsonl`) that exists and cannot be read ends promotion and mining, and makes `vmem evidence --cross-store` report its agent-mem entries as unverified (#504). It was read as if no project had been renamed.

## [0.26.7] - 2027-01-02

- `vmem promote-from-amem --all-projects` now refuses a missing memory home and one without a generation profile, as `--project` does; it used to report no candidates, or candidates that no preview accepted (#494). The console still shows an empty list without a memory home.
- `--all-projects` names the projects it could not read, in `skipped` with `--json` and under "Not read" in the text output, and includes the shared entries of projects without a shard (#494). Both were left out without a word.
- Entries kept under an aliased older project key are listed, previewed and linked under the current key (#494). `--all-projects` lists them once, under the current key. This needs agent-mem 0.52.0 or later. An older key given with `--project` or by the checkout now means the current one.
- Promotion applies the memory home's own PII policy with every supported agent-mem version, and `--all-projects` stops when the home's configuration changes while it reads (#494).
- `vmem promote-from-amem --link-to` is refused with `PII_POLICY` when the vault's PII policy has members this vmem does not know, as the configuration reference already said (#494).

## [0.26.6] - 2027-01-02

- Previewing a promotion and listing the candidates of one project no longer create a memory home or a project shard (#489). A project without a shard is read from the shared shard, so its shared entries are still listed and can be promoted. A missing memory home, an unfinished split migration, and a project or shared shard that lost its `generation.json` are refused with a message that names the problem.
- `vmem promote-from-amem --link-to` accepts a note that starts with Korean text or a byte order mark; it failed with `max-bytes: cannot fit the next UTF-8 character` (#489).
- For an entry linked to several notes, `alreadyLinked` is now correct for each of them, and confirming an existing link again reports `applied: false` (#489).
- A note path that agent-mem would refuse to link, for example one that matches `piiPatterns`, is refused with `AMEM` at preview and before the note is written. Before, the confirm wrote the note and then failed to link it (#489).
- An archived or forgotten project is refused for promotion in an unsplit memory home too, as it already was in a split one (#489).
- Package consumers: an `AmemSeam` passed to `promoteFromAmem` must now implement `checkLink(id, path)`, which throws when `recordLink` would refuse the path and writes nothing (#489).
- The compiled executable bundles agent-mem 0.73.0; 0.26.5 bundled 0.72.0 (#495). The parts vmem uses are the same in both: shard opening, candidate selection, vault links, capture reading, host API 1 and the curated index format.

## [0.26.5] - 2027-01-02

- Promotion from agent-mem accepts only entries that agent-mem's own durable selection accepts (#487). Before, an entry that `vmem promote-from-amem <vault>` does not list, such as a task-status note, could be previewed by id; confirming created a note whose link could never be recorded, or with `--link-to` ended in an uncaught error. Preview and confirm now refuse it with `AMEM`. Confirm also reads the entry again, from a newly opened store, just before the note is written, and refuses with `AMEM` when it cannot be read. When recording the link fails, confirm checks whether the link was saved after all: a saved link counts as success, and otherwise a link-only confirm returns a `LINK` issue instead of an uncaught error, with `applied: false` when the link is absent and `applied: null` when that could not be checked. Fingerprints and arguments are unchanged.
- The compiled executable bundles agent-mem 0.72.0, the newest version the npm installation resolves; 0.26.4 bundled 0.67.0 (#490, #491). In synthetic memory homes, promotion candidates and mining records are the same as with 0.67.0, including with an unknown key in `settings.json`; with an invalid `settings.json`, reads that open a curated store still refuse and name what to fix, while mining a home that holds only captures is unaffected. Symbolic links in a project's `machine` directory, which agent-mem does not create, are handled differently by `vmem skills mine`: when any entry in `machine` is a link, all captures of that project are now left out, where 0.67.0 left out only the linked entry; and a `machine` directory that is itself a link, left out in both versions, no longer counts as unreadable. Neither case is reported, so replace such links with real directories before mining. Host API 1 and the curated index format are unchanged.

## [0.26.4] - 2026-12-24

- The compiled executable bundles agent-mem 0.67.0, the newest version the npm installation resolves; 0.26.3 bundled 0.66.0 (#484, #485). It fixes a refusal in the 0.26.3 executable: when `settings.json` in the memory home held a key added in agent-mem 0.67.0, such as `ui.undo_ms`, listing promotion candidates and mining a home with a curated store were refused. Unknown settings keys no longer cause a refusal. With an invalid `settings.json`, those reads still refuse and name what to fix; curated lookup by id and mining a home that holds only captures are unaffected, as in 0.26.3. Host API 1 and the curated index format are unchanged.

## [0.26.3] - 2026-12-23

- The compiled executable bundles agent-mem 0.66.0, the newest version the npm installation resolves; 0.26.2 bundled 0.65.0 (#481, #482). Host API 1 and the curated index format are unchanged. agent-mem 0.66.0 reads an optional `settings.json` in the memory home. If that file is invalid, vmem reads that open a curated amem store now refuse and name what to fix; curated lookup by id and mining a home that holds only captures return the same result as before.

## [0.26.2] - 2026-12-22

- The compiled executable bundles agent-mem 0.65.0, the newest version the npm installation resolves; 0.26.1 bundled 0.64.1 (#478, #480). Host API 1 and the curated index format are unchanged. agent-mem 0.65.0 shortens the default capture retention to 45 days for authored rows and 14 days for tool events; its writers and `amem gc` apply that to the shared capture store whichever version vmem bundles, so once older rows are evicted `vmem skills mine --days` beyond those windows finds fewer capture records.

## [0.26.1] - 2026-12-20

- The compiled executable bundles agent-mem 0.64.1, the version the npm installation resolves; 0.26.0's compiled build bundled 0.44.0 from a stale lockfile (#469).
- Development: `bun run release:tag` refuses to tag while `bun.lock` pins an agent-mem older than the newest published in the declared range, since the compiled release bundles the locked version (#469).

## [0.26.0] - 2026-12-20

- N-1: 0.25.0 and 0.26.0 share the note and spec index files, the proposal store and archive format, the enrichment sidecar format and config format 7, so both can run against the same vmem home in either order. CLI commands and MCP tool names and arguments are unchanged. 0.26.0 requires Bun 1.5.0 or later, which 0.25.0 also accepts. A compiled 0.26.0 executable registers itself as the `vmem` MCP command; the npm installation of either version registers its Bun entry.

- GitHub releases include a standalone `vmem` archive and SHA-256 checksum for macOS arm64 and Linux x64. The compiled CLI registers itself for MCP. Console plugins still use the npm or Suite installation (#455).
- Requires Bun 1.5.0 or later; CI and `@types/bun` pin 1.5.0, and the declared floor, the `vmem` startup guard and the setup docs move with it (#452).
- Development: `bun scripts/aot-measure.ts` measures a compiled vmem against the JIT CLI and MCP server, and its `--check` mode compares their outputs; the release build runs `--check` before packaging (#453, #455).
- Development: the skills-mine test fixtures pin the capture clock, so the capture store's 90-day retention cannot evict their dated rows (#454).

## [0.25.0] - 2026-12-16

- N-1: 0.24.1 and 0.25.0 share the note and spec index files, the proposal store and archive format, the enrichment sidecar format and config format 7, so both can run against the same vmem home in either order. 0.25.0 adds the CLI `vmem proposal list --recovery` and `vmem enrichment prune --cursor` options, the optional MCP `vmem_proposal_list` `recovery` argument, and `coverage` and `nextCursor` in prune JSON; 0.24.1 refuses those options and does not accept a 0.25.0 prune cursor. The enrichment prune fingerprint changed, so a prune preview made by one version is refused as stale by the other: preview again with the version that confirms. Other MCP tool names and arguments are unchanged.

- When ordinary proposal listing reaches its directory limit, use `vmem proposal list --recovery` or pass `recovery: true` to `vmem_proposal_list` on each page. Recovery can inspect stores with up to 25,000 directory entries without changing pending proposals or their decisions (#436).
- Assertion pages reuse unchanged same-vault evidence on recognized local filesystems, so repeated quotes no longer consume the source's byte budget each time. The first recent source may wait up to 20 ms. Retry the page after in-place edits if it reports `changed_during_read` (#434).
- `vault-extract` and unattended `vault-sync` now accept nonblank descriptions of 1-200 Unicode code points, including valid descriptions under 10 characters. Extraction rechecks user choices and edits with `vmem_check` before writing them to the source or vault (#431).
- `vmem enrichment prune` processes records by sorted path within its 128 MiB hash budget, reports deferred paths, and returns a `nextCursor` to resume with `--cursor` after a no-op or confirmed page (#437).
- Development: `bun run release:verify` recomputes idle RSS and the sampled RSS or VmHWM peak from cgroup report samples and names the failing measurement (#435).
- Development: tag validation passes the staged npm tarball to the check step, so package smoke installs the artifact that is published (#448).

## [0.24.1] - 2026-12-07

- `vault-extract` resolves a missing `description`, `domain` or `topics` from cited evidence and writes it back to the source, or recommends up to 3 ranked candidates and waits while other sources proceed; unattended `vault-sync` fills only evidence-resolved fields and refuses the rest as `fields-unresolved` (#427).

- `vmem-status` names the project directory for the Antigravity (`agy`) asuite repair (#424).

- Report the linked package version and asuite repair options in `vmem-status` on suite-managed hosts (#424).

## [0.24.0] - 2026-12-06

- N-1: 0.23.0 and 0.24.0 share the note and spec index files, the proposal store format and config format 7. Enrichment sidecar: 0.24.0 stores a `valueDigest` with each fact or inferred-link intake, and 0.23.0 refuses a sidecar holding such a record as invalid; upgrade every vmem install that shares the vmem home before the first fact or link intake under 0.24.0. 0.23.0 ignores the private `proposal-archive/` directory, so proposals archived by `vmem proposal prune` do not appear in its listings. MCP: tool names and arguments are unchanged. `vmem_enrichment_intake` accepts distinct fact and link values for the same note version and refuses an identical value; a note version whose completed intake of that kind 0.23.0 recorded without a digest refuses further intakes of that kind until the note changes, and `vmem_proposal_list` may add a `PROPOSAL_STORE_NEAR_LIMIT` warning. CLI: adds `vmem proposal prune`, `vmem enrichment work|intake|get|reconcile|prune` and `vmem similar`; `vmem status --json` adds an optional per-vault `enrichmentUsage` field.

- Allow distinct fact and inferred-link intakes for the same note version and refuse identical values by digest (#401).
- Preview and prune obsolete enrichment records with `vmem enrichment prune`, and show live usage against both caps in status (#403).
- Preview and archive old decided proposals with `vmem proposal prune` before the listing bound (#404).
- Verify same-vault evidence references against the registered vault root, including standalone vaults (#405).
- Add JSON CLI enrichment and similar commands, including same-vault intake batches and 4,096-dimension vectors (#402).
- `vmem doctor` reports unassigned legacy enrichment sidecars even when no registered vault can be diagnosed, for example after the last vault is unregistered (#411).
- Development: release performance evidence records the installed agent-mem version, and the rebind permission fixtures skip under root (#411).

## [0.23.0] - 2026-12-06

- N-1: 0.22.1 and 0.23.0 share the note and spec index files, the proposal store format, the enrichment sidecar format and config format 7. 0.23.0 writes a `<binding>.owner` file beside each enrichment sidecar it writes and keeps rebind backups in the private `rebind-backups/` directory; 0.22.1 ignores both. After `vaults rebind` moves stores to the current root binding, 0.22.1 reads them there as usual. MCP: tool names, arguments and receipt fields are unchanged. CLI: adds `vmem vaults rebind`; `vmem doctor` adds optional per-vault and top-level `storageWarnings` fields.

- Add fingerprint-bound recovery of orphaned proposal and enrichment stores with `vmem vaults rebind`, and report orphaned or unresolved local state in doctor (#406). Doctor names unassigned legacy enrichment bindings, and a confirm refused before any store moves removes its staged copies (#409).

## [0.22.1] - 2026-12-05

- `applyWrite` forwards its `now` to the vault log append, so a write's log line uses the same clock as its date stamps (#397). `promote-from-amem` passes its command-start clock, so its LEARN line now records the minute the command started, the same clock as `promoted_at`, instead of the minute of the append. Other CLI and MCP writes pass no clock and are unchanged. Tests that fix the clock now get deterministic log lines.

## [0.22.0] - 2026-12-05

- N-1: 0.21.0 and 0.22.0 share the note and spec index files, the enrichment sidecar and the private `graph-layouts/` console cache; 0.21.0 ignores the new private `note-type-shadow/` store. Config: a vault's `decide` bumps an older config to format 7, and later registry writes keep that version even after `decide` is removed; 0.21.0 reads a format 7 config as a newer format, keeps `decide` on its registry writes and does not shadow. `vmem manifest --json` reports `configVersion` 7. MCP: tool names, arguments and receipt fields are unchanged. CLI: commands and options are unchanged; `vmem status` adds a Note type shadow section and, when a vault opts in, the JSON `noteTypeShadow` field.

- Optionally shadow the caller's note type after create with loopback adec and report recent shadow activity. Per-vault `decide.noteType` uses config format 7 (#389).
- A config written by a newer format may set another `decide.noteType` value: this build keeps it on registry writes and leaves shadowing off instead of refusing the config. The exported `VaultSpec` type follows: `decide.noteType` is typed `unknown`, so TypeScript callers compare it with `"shadow"` before use.
- Pin `@staix/cli-output` to 0.1.6 and `@staix/agent-hosts` to 0.7.0. The kiro host is not offered as a setup target.
- Development: `check-docs` comes from `@staix/repo-tools` 0.1.3 with `allowSourceExport`, so a source export without Git metadata skips history checks in default mode as the removed local script did (#390). The closing-reference check runs in a separate `Repository gates` workflow, so a PR title or body edit no longer reruns the check matrix.

## [0.21.0] - 2026-12-04

- N-1: 0.20.0 and 0.21.0 share the note and spec index files, the enrichment sidecar, the private `graph-layouts/` console cache and config format 6. MCP: tool names, arguments and receipt fields are unchanged. CLI: commands and options are unchanged. `vmem manifest --json` adds `skills`; a consumer that rejects unknown manifest keys must accept it. On suite-managed hosts, setup now reports skills as asuite-managed on apply, hands over unmodified vmem skill copies on undo while keeping the MCP entry, receipt and console manifest, and leaves the console manifest to asuite when any selected host is suite-managed.

- Declare bundled skill paths in the manifest and let suite-managed setup hand over unmodified vmem skill copies without changing the suite registration or shared console manifest (#386).

## [0.20.0] - 2026-12-04

- N-1: 0.19.2 and 0.20.0 share the note and spec index files, the enrichment sidecar, the private `graph-layouts/` console cache and config format 6. MCP: tool names, arguments and receipt fields are unchanged. CLI: commands and options are unchanged. Only the bundled `vault-sync` skill changes, and its unattended mode uses only `proposal` and `promote-from-amem` commands that 0.19.x already provides.

- Keep unattended vault-sync from resubmitting a work revision or agent-mem entry that a reviewer rejected (#381).
- Add `vault-sync --unattended` to queue screened proposals from workspace changes and agent-mem for review (#379).

## [0.19.2] - 2026-12-03

- Let a suite-installed vmem register a non-suite installation with `setup --root`; the versioned-suite refusal now checks the installation being registered, not the running one (#375).

## [0.19.1] - 2026-12-03

- Resolve Claude and Codex MCP setup in managed Orca profiles to the personal configuration file, so `vmem setup` refuses an asuite-owned entry with `suite-managed` there as it does outside Orca, and refuse to register a versioned agent-suite installation, including one selected with `--root` (#373).

## [0.19.0] - 2026-12-03

- N-1: 0.18.0 and 0.19.0 share the note and spec index files, the enrichment sidecar, the private `graph-layouts/` console cache and config format 6. MCP: tool names and receipt fields are unchanged. Every vault-writing tool accepts an optional `expectedRoot` argument, which a 0.18.0 server rejects as an unknown argument. Stateless discovery and unsupported-version replies advertise only `2026-07-28`; initialize-era negotiation is unchanged. Providers read only the environment keys listed in the manifest's `mcp.env`, on stdio as well as sockets. Registration-drift refusals now say to reconnect the MCP session (or restart `vmem mcp`), and unknown-vault refusals name `vmem status`; refusal codes are unchanged. CLI: commands are unchanged. Commands that write to a registered vault accept `--expected-root PATH`, and `vmem mcp` accepts `--listen PATH [--idle-exit-ms N]`. `vmem manifest --json` adds `mcp.shared` and `mcp.env`; a consumer that rejects unknown manifest keys must accept them. Each bundled skill now carries its own `references/vault-adapter.md`.

- Serve isolated MCP sessions over a Unix socket with `vmem mcp --listen`, and declare `mcp.shared` and the forwarded `mcp.env` keys in the manifest (#361).
- Pin `@staix/mcp-stdio` to 1.2.1; stateless discovery and unsupported-version replies advertise only `2026-07-28` (#361).
- Add `--expected-root` and MCP `expectedRoot` to bind vault writes to the directory the caller previewed (#348).
- Include the Vault adapter in each bundled skill so direct links to packaged skill directories can resolve it (#349).

## [0.18.0] - 2026-12-02

- N-1: 0.17.0 and 0.18.0 share the note and spec index files, the enrichment sidecar, the private `graph-layouts/` console cache and config format 6. MCP: tool names, arguments and receipt fields are unchanged. CLI: commands and options are unchanged, with three differences. `vmem manifest --json` adds an `instructionBlock` field naming the package-relative `vault-instructions.md`, and plain `vmem manifest` shows it under Package; a consumer that rejects unknown manifest keys must accept it. `vmem setup` follows agent-hosts 0.6.0 (0.17.0 pinned 0.5.0): with a vmem setup receipt, `vmem setup <host> --undo` now runs the suite receipt checks that apply already ran, so it refuses an asuite-owned entry with `suite-managed`, an unreadable, malformed or mismatched suite receipt with `invalid-receipt`, and a relative `AGENT_SUITE_HOME` (or a relative `AGENTHUB_HOME` when `AGENT_SUITE_HOME` is unset or blank) with `relative-override`, and exits 1 where 0.17.0 could remove or restore the entry, unless another setup step makes progress; without a vmem setup receipt, undo reports no receipt as before. The `invalid-receipt` reason in every mode and the `suite-managed` reason in undo now end with a recovery step, so reason text is longer; refusal codes are unchanged. The package also ships `vault-instructions.md`.

- Show the packaged Vault instruction block path in plain `vmem manifest` output (#364).
- Publish the Vault instruction block and expose its package-relative path in `vmem manifest --json` for agent-suite consumers (#362).
- Pin `@staix/cli-output` to 0.1.5 so terminal text strips astral characters after a stray escape without leaving a lone surrogate.
- Give recovery guidance when MCP setup refuses an invalid receipt and when undo encounters an asuite-owned entry (#356).
- Pin `@staix/agent-hosts` to 0.6.0. Setup undo preserves suite-owned MCP entries and reports suite receipt and path refusals.
- With a vmem setup receipt, `vmem setup <host> --undo` now exits 1 on `suite-managed`, `invalid-receipt` or `relative-override` from suite receipt checks unless another setup step makes progress. In 0.17.0, undo skipped suite receipt checks and could remove or restore an entry that still matched the vmem setup receipt.

## [0.17.0] - 2026-12-01

- N-1: 0.16.0 and 0.17.0 share the note and spec index files, the enrichment sidecar and config format 6. 0.17.0 adds a private `graph-layouts/` cache under the vmem home that only its console reads and writes; 0.16.0 ignores it. CLI: commands and options are unchanged, and `--json` reports add no new fields. Values and outcomes change in three places, and so does which optional fields a cross-store memory entry carries. `vmem evidence --cross-store` now looks up `amem:`/`mem:` entries whose id is exactly 32 lowercase hex digits with agent-mem 0.44.0 or later; 0.16.0 always reported them as `unverified_external` with reason `external_reference`. In 0.17.0 each such entry ends in exactly one of: `verified_amem` with no `reason`; `mismatch_amem` with `section_not_found`, `section_ambiguous`, `quote_not_found`, `quote_ambiguous` or `sha_mismatch`; `missing` with `amem_entry_absent`; `unverified_external` with `amem_index_incomplete` or `amem_lookup_unsupported`; or, when agent-mem returned the entry's text, `unsupported` with `pii_screen` in two cases: the report's vault, of any kind, has a PII policy this vmem cannot enforce, or it is an org vault whose PII screen rejects the entry's text. When a note has at least one lookup-eligible entry and agent-mem refuses the lookup itself (a pending purge, or the running agent-mem is older than the minimum reader recorded by the memory home), the whole call fails instead of returning a report: `vmem evidence --cross-store` exits nonzero with no JSON report and MCP `vmem_evidence` with `crossStore` returns a structured refusal (`refused: true` with issue code `REFUSED`) instead of the report, where 0.16.0 reported those entries as `unverified_external`. Other `amem:`/`mem:` ids, such as `mem:meeting-2025`, are not looked up and keep `unverified_external` with `external_reference` as in 0.16.0. `verified_amem`, `mismatch_amem` and the three `amem_*` reasons are new, so a consumer that validates statuses or reasons against the 0.16.0 set must accept them, must not require `reason`, and must not expect `external_reference` on lookup-eligible entries. An entry whose text was read can carry `observedSha256`, `matches` and `match`, the optional fields same-vault entries already use; a `pii_screen` refusal carries no `observedSha256`. `vmem graph snapshot --json` lists `graph-layout-save` in `capabilities.actions`; that list counts toward the 1 MiB page budget, so page boundaries can shift for graphs near the limit and a page token saved from 0.16.0 can be refused, in which case restart from the first page. `vmem setup` follows agent-hosts 0.5.0 (0.16.0 pinned 0.2.0), which reads the asuite receipt for each host config (under `AGENT_SUITE_HOME`, else `AGENTHUB_HOME/suite`, else `~/.agenthub/suite`) before planning or applying an MCP entry; 0.16.0 never read it. An asuite-owned entry is refused with `suite-managed` (run `asuite sync`), and an existing receipt that is unreadable, malformed or for a different entry is refused with `invalid-receipt` (inspect or restore it before retrying), so in both cases `vmem setup <host> --apply` exits 1 where 0.16.0 succeeded unless another step makes progress. `KIMI_CODE_HOME` is read literally for both the MCP entry and the Kimi skill root, so a value with leading spaces or only spaces, which 0.16.0 trimmed, is now refused and `vmem setup kimi --apply` exits 1 where 0.16.0 succeeded unless another step makes progress, and an absolute value with trailing spaces now selects the directory whose name keeps them instead of the trimmed one. A relative `AGENT_SUITE_HOME`, or a relative `AGENTHUB_HOME` when `AGENT_SUITE_HOME` is unset or blank, now refuses MCP setup for every host with `relative-override` in preview and apply, so `vmem setup <host> --apply` exits 1 there unless another step makes progress; 0.16.0 did not check either variable during MCP setup. MCP: tool names and arguments are unchanged; `vmem_evidence` with `crossStore` returns the same new statuses as the CLI.

- Read `KIMI_CODE_HOME` literally for Kimi skill setup, matching MCP setup and preventing installs into a different profile (#351).
- Pin `@staix/agent-hosts` to 0.5.0. MCP setup respects suite-owned entries and uses Kimi's `KIMI_CODE_HOME` literally.
- `vmem evidence --cross-store` (MCP `crossStore`) now checks `amem:`/`mem:` entries through agent-mem's read-only `readCuratedEntries`, available in agent-mem 0.44.0 or later, the first release whose curated freshness scan is held to a per-call read budget: `verified_amem`, `mismatch_amem`, or `missing`/`amem_entry_absent`. An incomplete index (including a scan that runs out of budget) keeps `unverified_external` (`amem_index_incomplete`), and an older or prerelease agent-mem keeps it with `amem_lookup_unsupported`. Nothing is written to the agent-mem home (#329).
- Pin agent-console to the revision that accepts plugin action JSON bodies up to 4 MiB so the browser can save a 10,000-position graph layout in one request (#343).
- Serve cached graph coordinates in the console as paged positions. The `graph-layout-save` action stores client-computed layouts privately and keeps coordinates for surviving nodes after graph changes (#343).

## [0.16.0] - 2026-11-29

- N-1: 0.15.1 and 0.16.0 share the note and spec index files and config format 6. They do not share the enrichment sidecar: 0.16.0 migrates a legacy sidecar one way to a segmented base and delta on the first intake, and 0.15.x cannot read that sidecar, so upgrade every install sharing the vmem home before enrichment intake. 0.16.0 reads and retires 0.15.x per-host setup receipts. CLI: `vmem graph snapshot` and `vmem evidence --cross-store` are new; `--json` output and exit codes of existing commands are unchanged, except that a refused action in `vmem setup --json` can carry an optional host refusal `code`. MCP: tool names are unchanged, `vmem_evidence` adds `crossStore`, unknown-tool and unknown-argument refusal texts change as described below, and protocols `2025-11-25` and `2026-07-28` are added. Bun 1.4.4 is the minimum runtime.

- Pin `@staix/mcp-stdio` 0.5.0 (exact), matching `@staix/agent-mem` 0.43.0. Unknown-argument refusals from the MCP core now name the accepted fields ("; allowed: ..." or "; no arguments accepted"). Other tool texts and results are unchanged.
- `vmem evidence` binds the report's own note read to the checked vault root and notes directory identities, as `--cross-store` sibling reads already do. A note path swapped during the read is refused. Bash and Zsh completion offer `graph snapshot`. A setup receipt-cleanup warning no longer claims a host change when none was made.
- Use `@staix/mcp-stdio` 0.4.0 (exact pin) as the MCP stdio server core and delete the local JSON-RPC loop and argument validator (#304). Tool names, arguments and results are unchanged, with these recorded protocol differences:
  - `vault-mem-unknown-tool`: an unknown tool is refused with the package text "Invalid tool name or arguments" instead of "unknown tool: <name>".
  - `vault-mem-handler-throw`: a thrown handler failure returns the opaque text "Operation unavailable or refused; no partial result is shown." at the core. vmem tool handlers already turn every thrown error into a structured `{refused, issues}` result with its message, so vmem tool results and skill receipts are unchanged; oversized results keep the LIMIT refusal.
  - The package also negotiates `2025-11-25` (schema failures become `isError` tool results) and the stateless `2026-07-28` revision.
  - Bun 1.4.4 is now the minimum runtime, matching `@staix/mcp-stdio` 0.4.0's engine floor.
- Enrichment uses a checkpointed base and append-only delta. The first intake migrates a legacy sidecar one way. vmem 0.15.x cannot read the segmented sidecar. Upgrade all installs sharing the vmem home before intake. The new version refuses to use coexisting legacy and segmented stores. This format change requires a minor release.
- Add opt-in `vmem evidence --cross-store` and the `vmem_evidence` argument `crossStore`. These verify `vault:<id>/<stem>` entries against registered sibling vaults (`verified_sibling_vault`), read-only and offline. Looser-policy text is used for a stricter vault only after its PII screen (`pii_screen`). `amem:` ids keep their plain status until agent-mem has a read-only curated read. Output without the flag is unchanged (#329).
- Update cli-output to 0.1.4.
- Use `@staix/agent-hosts@0.2.0` for setup, including workspace Antigravity and legacy setup receipts. OpenCode and Gemini register MCP entries as user targets. `QWEN_HOME` expands `~` for MCP setup, an empty `JCODE_HOME` is refused, and JSON setup reports include host refusal codes. Requires Bun 1.4.4.
- Add `vmem graph snapshot [<vault>] [--page TOKEN] [--semantic-k 1..20 --min-score 0..1] [--json]`. It returns the console Graph panel's `GraphSnapshotPage`/`SemanticGraphPage` pages with `capabilities.actions` on the CLI, so desktop callers can page the graph without the console plugin (#331).
- `vmem skills mine` reads only matching capture event kinds and timestamps within its bounded window with agent-mem 0.43.0. Older compatible hosts use the existing bounded read (#329).

## [0.15.1] - 2026-11-24

- Allow Git URL rewrites that preserve the configured vault remote in `vmem doctor` and `vmem sync` (#326).

## [0.15.0] - 2026-11-23

- N-1: 0.14.2 and 0.15.0 share the note and spec index files, config format 6 and the enrichment sidecar format. `--json` output, exit codes, MCP tool names, arguments and receipts, and the console provider are unchanged. Only human CLI text and help differ, and 0.15.0 adds the global `--ascii` flag, which 0.14.2 refuses as an unknown option.

- Update cli-output to 0.1.3 (from 0.1.1) and use its terminal sanitization and layout helpers; the package fixtures cover its expanded cases.

- Add whole-tree CLI conformance tests: every command runs on a synthetic home under color on and off, `COLUMNS=80` and `LC_ALL=C` against the standard-v1 checks and the #312 layout rules.

- Remove Markdown backticks from human lint output and use a neutral marker for spec discovery.
- Standardize assertion, history and proposal human reports and remove the retired local layout helpers; JSON results remain unchanged.

- Standardize spec command human reports and validation summaries; JSON results and spec bodies are unchanged.

- Standardize write, preview, promotion and sync human reports while keeping JSON receipts and exit codes unchanged.

- Standardize read and analysis human reports, including brief and skills mine; JSON and stored lint reports are unchanged.

- Standardize registry and setup human reports, including a readable settings view; JSON output and exit codes are unchanged.

- Help (#312 T2): `vmem help` lists each command as `  <name>  <summary>` per group within 80 columns, on a pipe with or without `COLUMNS`. `vmem help <command>` and `<command> --help` show Usage (every form on its own line), Description, Flags (one line per flag), Examples and Details. Usage lines use one notation (`<required>`, `[optional]`, `a|b`, `...`, uppercase value shapes such as `FILE|-`, `A,B`, `REL`, `CURSOR`). The usage after a usage error wraps within 80 columns or shortens to `[flags]`. The Output note states the real color precedence (`NO_COLOR`, `FORCE_COLOR`, `CLICOLOR_FORCE`, `CLICOLOR`, `TERM`). A new global `--ascii` flag prints ASCII markers. A help lint (`scripts/help-lint.ts`) runs in `bun run check`. `--json`, exit codes and MCP tool descriptions are unchanged.

- Adopt `@staix/cli-output` for CLI output standard v1; the supported Bun floor remains 1.4.2.

## [0.14.2] - 2026-11-23

- Fixed: setup reports an unfollowed linked skill root as not installed instead of refusing the host, and points to skill export.

## [0.14.1] - 2026-11-23

- Fixed: setup accepts an override profile skill root linked to the host's real default skill root; other links remain refused.

## [0.14.0] - 2026-11-22

- N-1: 0.13.1 and 0.14.0 share the note and spec index files, config format 6 and the enrichment sidecar format. CLI commands and MCP tool names, arguments and receipts are unchanged. Only the console provider differs: its Graph snapshot adds the first-page `enrichment` field and the `similar` and `semantic` arguments, which the 0.13.1 provider does not offer.

- Add Graph enrichment capability metadata, similar-note queries and opt-in paged semantic similarity edges; embeddings remain inside the provider.

## [0.13.1] - 2026-11-22

- Add directed `supersedes` and `superseded_by` frontmatter edges to Graph console snapshots. CLI and MCP graph outputs keep their existing behavior.

- Add an opt-in two-step mode to `vmem_link` (`preview`, `confirm`, `fingerprint`; a stale fingerprint returns a fresh preview) and a console `link` action that previews both notes, the relation and the log event before confirming; an existing link is a no-op. Calls without `preview` or `confirm` write in one step as before.

## [0.13.0] - 2026-11-22

- N-1: 0.12.1 and 0.13.0 share the note and spec index files and config format 6. The 0.13.0 CLI adds assertion coverage lines and changes skills-mine filtering and cap reporting; the 0.12.1 CLI keeps its previous behavior. MCP tool names and arguments are unchanged; `vmem_assertions` coverage and `vmem_skills_mine` dropped counts gain additive fields, which 0.12.1 clients may ignore; for an unsupported entry inside an incomplete batch, `coverage.unsupported[].seq` now identifies the first excluded batch entry, as `untrusted[].seq` already did. In 0.12.1 it identifies the unsupported line; `failedSeq` now retains that value. The 0.13.0 console provider adds the Graph panel; an older provider remains usable without it.

- Fixed: assertion coverage counts excluded entries per damaged segment and partial batch, and shows the same coverage messages in CLI text and the console.

- Fixed: the Graph panel says no vault is selected when none is, instead of an empty unknown-vault id, and offers First page next to a page error.

- Add a Graph console panel with revision-bound, byte-bounded snapshot pages, unresolved-link placeholders, and existing neighborhood and path queries.

- `vmem skills mine` skips host-injected `UserPromptSubmit` envelopes (`<task-notification>`, `<channel `, `<agent-message `), counted as `dropped.synthetic`, and no longer fails over 20,000 records or 64 MiB: it keeps the newest records, counts the rest in `dropped.overCap` and names the narrowing step in the report. CLI flags and MCP arguments are unchanged.

## [0.12.1] - 2026-11-22

- Add the bundled `vault-enrich` skill for hash-bound offline enrichment intake, review and reconciliation.

## [0.12.0] - 2026-11-22

- N-1: 0.11.0 shares the note and spec index files; 0.11.0 supports config format 4; format 5 adds default vault and graph options, and format 6 adds per-vault enrichment. Older readers preserve but ignore new keys in newer formats. The older CLI lacks settings and enrichment options; its MCP server lacks the enrichment tools and vector arguments. Older readers ignore local sidecars, may treat inferred links as extracted and do not expose assertion origin metadata; older writers refuse newly introduced `inferred_links` metadata and the `infer-link` proposal operation. Bundled skills and their setup and export commands are new in 0.12.0; 0.11.0 leaves those installed skill directories alone.

- Ship the 13 vmem skills and install or undo them with `vmem setup` for Claude, Codex, Kimi and Qwen. `vmem skills export` prepares self-contained directories for other hosts; ownership markers protect locally modified and foreign skills.

- Add opt-in, hash-bound offline enrichment intake, work and read tools, local Float32 embedding sidecars (128 MiB, 50,000 records), similar-note and hybrid search, and enabled-only vector lint. Inferred links are reviewed as proposals and tagged using unverified `inferred_links` frontmatter declarations; facts retain unverified producer metadata in the assertion journal. Sidecars are local to the home and excluded from vault Git sync; new embeddings, summaries and community labels replace older hashes for the same note.

- Preserve stacks for unexpected CLI load failures while keeping host API refusals concise.
- Add settings snapshots and fingerprint-bound settings changes for default vault, write mode, PII patterns and graph community resolution, through the console and CLI. Config format 5 preserves these keys when 0.10.x or 0.11.x reads and writes it; older versions ignore the new default and graph options. If an older version unregisters the default vault, the newer version falls back to its first personal vault (or first vault). The note index is unchanged, older CLI versions do not have `settings`, and MCP tool names and arguments are unchanged. Restart running MCP and console sessions after changing default vault or write mode.
- Console provider: Proposals (list, show, apply, reject), Assertions and History (note history and changes between two commits) panels, reusing the proposal provider, assertion reader and Git snapshot history through the MCP handlers. Apply and reject keep the preview, fingerprint and confirm flow. `@staix/vault-mem/ui-plugin` exports the `ProposalsSnapshot`, `AssertionsSnapshot` and `HistorySnapshot` types. Only the console provider gains panels and actions; a host loading an older plugin simply lacks them, and the acon plugin manifest must be re-registered with `vmem setup` after upgrading, as for any release.

## [0.11.0] - 2026-11-21

- N-1: 0.10.x pins agent-mem 0.32.0 while 0.11.0 accepts `>=0.33.0 <1.0.0` when its host API includes version 1. Both share the same vault index, configuration, CLI and MCP contracts; 0.11.0 status and doctor additionally report the loaded agent-mem version and host API. Neither release raises agent-mem format floors or changes placement writer attestation.
- Check agent-mem host API compatibility before opening its stores. New compatible agent-mem minors are accepted when vmem is installed or updated; an existing installation retains its resolved version until updated.

## [0.10.2] - 2026-11-21

- Raise the exact `@staix/agent-mem` runtime pin from 0.30.0 to 0.32.0. The 0.31.0 release adds an optional reader lease signature and a held placement outcome; 0.32.0 adds catalog and placement view exports and optional refusal details. Both releases are additive for library consumers, preserve shared storage formats and do not raise the home format floor.

## [0.10.1] - 2026-11-20

- Raise the exact `@staix/agent-mem` runtime pin from 0.29.0 to 0.30.0, allowing the home format floor to be raised after older library hosts stop. The upgrade does not raise the floor automatically.

## [0.10.0] - 2026-11-19

- N-1: 0.9.1 and 0.10.0 share the same note/spec index files (`links2-schema4`, link resolution 2, schema 4) and config format 4; neither version rebuilds the other's note/spec index or changes the config format. CLI: 0.9.1 refuses the new proposal, assertion, history, evidence and graph-explain commands/options, does not relink subject notes on move/merge, and ignores `assertions/` during sync; 0.10.0 stages recognized assertion segments, reports L16/L17, uses the new human-output markers and tables, and uses exit 2 for usage errors (0.9.1 uses 1). Notes remain shared: 0.9.1 treats an unchanged `evidence` field as a warning and refuses newly introduced or explicitly changed unknown evidence metadata. MCP: 0.9.1 exposes 38 tools and rejects unknown tools/arguments, while 0.10.0 exposes 52; existing lint results gain L16/L17, `vmem_read` accepts `revision`, and move/merge receipts may gain `assertions`. Proposal records live under the configured home and the assertion journal lives in the vault; 0.9.1 does not use either. Agent-mem: 0.9.1 pins 0.28.0 and 0.10.0 pins 0.29.0; curated `INDEX_VERSION` moves from 4 to 5, rebuilding a separate derived index while leaving v4 intact for 0.9.1 to keep using; the upgrade does not automatically raise capture, candidate, sync or home format floors. An opt-in admitted placement realm is not recognized by the older reader.

- Raise the exact `@staix/agent-mem` runtime pin from 0.28.0 to 0.29.0. Its curated `INDEX_VERSION` changes from 4 to 5: it rebuilds a separate derived index and leaves v4 intact. Capture, candidate, sync and home formats gain no automatic floor. On index write contention, curated reads can retain already-indexed rows and retry instead of failing; the 0.28.1 home binding also tolerates a macOS device-number change. No used API signature or selection default changes. Activated placement sync scheduling changes upstream, but vmem does not call that sync.

- Add subject `relink` to `vmem assert` and `vmem_assert`. Successful note moves and merges relink current subjects after publication; previews list them and a failed relink leaves the note written with a recovery command in the receipt (#258).
- Add the read-only exposure report for purged payloads that survived in Git: `vmem assertions exposure <vault> [<assertion-id>] [--replace-file PATH] [--json]` and the MCP tool `vmem_assertions_exposure`. The scan walks the commits reachable from local branches, tags and remote-tracking refs, reads only `assertions/*.jsonl` blobs, and reports for each purged entry whether a reachable blob still holds its line with a `payload`, matching by `seg`, `seq` and `hash` with the payload's SHA-256 equal to `payload_sha256`, together with the holding commits, the refs that contain them and the scanned commit, blob and byte counts. It prints position and hash only, never payload text, and works under `write: none`; `denyPaths` on `assertions/` refuses it as it refuses `vmem assertions`. Bounds are the journal's per blob (8 MiB plus one batch of framing) and per commit (64 MiB) with an overall 100000-commit budget: crossing one sets `truncated` with the bound named, and a truncated or otherwise unreadable scan is never `clean: true`. A vault that is not a Git repository reports `clean: null` with `issues: ["not a git repository"]`, and every scan says it covers the local repository only. `--replace-file PATH` (CLI only) writes a `git-filter-repo --replace-text` expressions file mapping each exposed line to its purged form taken byte for byte from the current verified segment; it is created with mode 0600, refuses an existing path and must lie outside the vault, a line that cannot be expressed literally is reported unreplaceable with the manual step, and the receipt says to delete the file after use. The rewrite, force push, reflog expiry and `gc` stay with the owner (`docs/reference/writes.md`); vmem never runs them. The MCP tool count moves from 51 to 52, its request and reply share the 48 KiB frame bound, and an oversized reply drops `exposed[].refs` first, then rows with an `omitted` count (#259).

- Add the two-step assertion purge: `vmem assertions purge <vault> <assertion-id> --reason TEXT [--confirm --fingerprint SHA] [--json]` and the MCP tool `vmem_assertions_purge`. The preview writes nothing and returns every affected entry, each affected segment's verified length and a fingerprint; confirm with that fingerprint holds `assertions.lock` for the whole rewrite, drops `payload` from the assertion's entries, keeps `payload_sha256` and every hashed field and adds `purged: {at, reason}`, so the chain still verifies. The reason is 1..200 UTF-16 units, the unit the verifier counts, and is screened like any other write, so a reason carrying a secret (`V06`) or denied PII (`V07`) is refused instead of adding the content the purge removes. Rewritten bytes are verified before the rename, so a candidate the verifier would reject never replaces a segment. An interrupted rewrite leaves the original segment intact and the same fingerprint finishes the purge; a stale fingerprint is refused with `V09`. The disposable index at `VMEM_HOME/indexes/assertions-<digest>-v1.sqlite` is deleted and rebuilt from the purged journal under the same lock, so the cache keeps no purged payload. Reads then leave the assertion out of `--subject` and `--relation` answers, show it `unavailable` with `purged: true` in an unfiltered `--history` and count it in `coverage.purged`. The reason stays in the journal, and bytes in Git history, other clones or remotes are untouched: complete erasure needs a history rewrite outside vmem. The MCP tool count moves from 50 to 51, and its request and reply share the 48 KiB frame bound (#252).

- Add `vmem assertions` and the read-only MCP tool `vmem_assertions` for verified temporal journal queries, current policy screening, subject-note status and bounded pages. The disposable SQLite index is stored under the configured home and rebuilt from verified journal entries (#251).

- Add the append-only temporal assertion journal and its write contract: `vmem assert <vault> --batch FILE|- [--dry-run] [--log JSON] [--json]` and the MCP write tool `vmem_assert` share one implementation and append 1..32 `declare`, `assert`, `revise` or `retract` operations all-or-nothing as canonical hash-chained lines under `assertions/<16 lowercase hex>.jsonl`, one writer segment per clone under `assertions.lock`. An input `declare` is stored as the entry op `subject`. Every `assert` and `revise` needs evidence verified at append or a source reference, `revise` and `retract` need `expected_heads` equal to the head set computed from the verified segments (not the derived index), and a writer clock behind the segment tail or a parent is refused with `CLOCK` rather than clamped. A torn tail or interrupted batch is truncated back on the next append with a recovery note, a verified-segment mismatch starts a new segment, and the 64 MiB and 100000-entry journal bounds are checked from file sizes before reading. The exported `evaluateAssertions` answers world time and record time purely from verified segments, so a batch writes no note, changes no `updated` stamp and appends no log line unless `--log` is given. `vmem_assert` requests and replies stay within 48 KiB as an encoded JSON-RPC frame: a request is measured on the frame the client sent, and an oversized reply drops the entry rows and names their segment, so a batch already in the journal is never replayed (#250).

- `vmem sync` stages the assertion journal's segments: `assertions/<16 lowercase hex>.jsonl` directly under `assertions/` is committed and pushed like a note, so the journal has a backup. Every other path under `assertions/` (a stray name, uppercase or shortened id, a nested file) and the vault-root `assertions.lock` stay listed under `ignored` and are never staged, and a vault without `assertions/` syncs as before. The staged-path sentence in the sync output, the console's sync detail and the sync reference follow the same list.

- Add opt-in durable note proposals with screened submit, pending list and paged show, fingerprint-bound apply or reject, and read-only reconciliation of uncertain outcomes. `vmem proposal` and six `vmem_proposal_*` tools share the provider; existing direct writes remain unchanged. Proposals live in the configured home and require backup. Interrupted applies stay `apply_unknown`, and an applied note is not replayed when its log or receipt fails (#234).

- Add lint warning L17 for a note whose workspace `source` path changed after the note's `updated` date: a tracked path reports the number of first-parent commits (merges included) that touch it after that day, an untracked path reports `modified` when its mtime is later. Notes without `updated` are counted as unknown age and not flagged. URL, memory-id, denied and missing sources (L14) are skipped. The check reads only git history and file metadata, opens no source file, writes nothing, and checks at most 2000 source paths per run with the rest counted as skipped. `vmem lint --json` and `vmem_lint` carry it; no MCP tool or argument changes.

- Add the read-only `vmem graph explain <vault> <from> <to> [--max-hops 1..6] [--relation REL] [--via-hubs] [--json]` and `vmem_graph_explain` (schemaVersion 1). They take the path `graph path` selects from the same snapshot and list, for each hop, the link occurrences behind its edge: origin note path and sha256, line, UTF-8 byte range, body or frontmatter field, declared relation, authored from/to and forward or reverse traversal. Matches the graph used are `legacy_graph_match`, with `authored` telling whether `extractLinks` also accepts them; anchored and frontmatter references are annotations that add no edge. Output is bounded at 20 occurrences per hop and 48 KiB, with omitted counts, and is byte-identical for the same input. `graph build`, `graph path`, communities and the edge `confidence: 1` are unchanged.

- Add optional version-1 `evidence` frontmatter (`source`, `sha256`, `quote`, optional exact H2 `section`; at most 16 entries and 16 KiB, each source also listed in `source`) and the read-only `vmem evidence <vault> <note> [--json]` / `vmem_evidence` (schemaVersion 1). Flat `notes/*.md` sources in the same vault, resolved through the workspace root of the vault registry, are re-read on every call and reported `verified`, `stale`, `missing`, `ambiguous` or `unsupported` with UTF-8 byte offsets; other references are `unverified_external` without I/O. Newly introduced malformed evidence is a V01 write error; source drift is the new lint warning L16, never a write refusal. Org promotion removes evidence whose source is not retained in the target vault and lists the removals (`evidenceRemoved`, index and reason only). Existing notes and JSON shapes are unchanged.
- Adopt the shared CLI output colors and markers and add lint/check summaries. Invalid color options, unknown commands, and argument errors in registry, read, brief, analysis, write, log, spec, sync, promotion and skills commands now exit 2 instead of 1; operation failures remain exit 1. JSON schemas and report streams are unchanged (#228).
- Add read-only Git snapshot history over the registered vault's own repository: `vmem history` lists one note path's revisions (100 per page, 1000 first-parent commits traversed per request, one 5 s deadline) newest first, `vmem show --revision` reads one historical blob with the current reader's paging, UTF-8, symlink, size and deny rules, and `vmem changes` compares two pinned commits over `notes/` with before/after blob ids and status but no content diff (500 paths per page). MCP gains `vmem_history` and `vmem_changes` and a `revision` option on `vmem_read`, all through the same provider, so the tool count moves from 39 to 41. Every result carries `schemaVersion`, `basis: "git_snapshot"`, the pinned HEAD, `firstParent`, `renamePolicy: "exact_path"`, `timeBasis` and a separate `dirtyNotes` count, and every complete CLI or MCP response stays within 48 KiB including the JSON-RPC envelope and its escaping, so a page shrinks into a continuation instead of overrunning it; non-repositories, a repository above the vault root, unavailable Git, and empty, shallow or pruned repositories are reported as explicit capabilities rather than current content, a pruned or missing object included. Repository settings that would start a program or rewrite the path projection (`log.follow`, `log.showSignature`, `gpg.program`) are pinned off on every call, a clean filter attributed to `notes/` stops the dirty-note count with a stated reason instead of running it, and a note path carrying a control character is refused rather than handed to Git. Revision arguments are one full lowercase commit id reachable from HEAD, and no Git state, note file or log is written (#235).

## [0.9.1] - 2026-11-17

- Keeps the 0.9 line's N-1 with 0.8.0 unchanged: note and spec index files (`links2-schema4`, schema 4), config format 4, link resolution, the pinned MCP `initialize` instructions, the 38 MCP tools and the CLI commands are the same as 0.9.0, and agent-mem 0.28.0 keeps curated `INDEX_VERSION` 4, so both versions still read the same memory home.
- Raise the exact `@staix/agent-mem` pin from 0.25.0 to 0.28.0, so an installed vmem no longer holds a home's `sync` or `home` format floor at 0.25.0 when the person raises it to 0.28.0 with `amem formats raise`. vmem uses none of the APIs whose defaults changed between them (0.27.0 groups curated search hits by task; vmem does not call amem search). 0.26.0-0.28.0 keep the curated index version, capture and candidate formats readable by 0.25.0, and none raises a floor implicitly.

## [0.9.0] - 2026-11-13

- N-1: 0.8.0 runs beside 0.9.0 without either version rebuilding the other's derived state or rewriting the other's configuration: both use the same note and spec index files (`links2-schema4`, schema 4) and config format 4, and note/spec files stay shared. Link resolution, the pinned MCP `initialize` instructions, the 38 MCP tools and the CLI commands are unchanged, and no receipt field or error code changes. The agent-mem pin moves from 0.23.0 to 0.25.0, which changes no agent-mem index or format version, so both versions read the same memory home. The observable differences are additive or draft-only: `vmem_skills_mine` JSON gains `dropped.recordOutsideWindow`, `recordOutsideCapped` and `recordOutsideUnavailable` plus one report line, a promotion preview of a Record-shaped agent-mem entry drafts structured sections (a confirmed note is still validated the same way), and the console manifest gains snapshot-reuse hints that an older acon ignores.

- `vmem promote-from-amem` drafts Record-derived entries as structured notes: a `fix:`-titled finding with `<cause> -> <fix>` (agent-mem 0.25 maps a `fix` Record to it) becomes `type: method` with Cause, Fix and Anchors sections, and an amem fail note's labelled lines become one section per non-empty field, with anchors its Evidence already lists left out. Other entries and explicit `--type`/`--body` draft as before (#222).
- The console plugin declares agent-console 0.2.0 snapshot reuse: `maxAgeMs` 7500 on Overview, Promote, Lint and Log and `inboxMaxAgeMs` 7500 (half the 15 s poll, so the shell cache never holds a reply past the next poll; console actions still drop it, and the provider's own 60 s caches still bound changes made outside the console). Note and Search keep the shell's 2 s default, and an older acon ignores the hints. `@staix/agent-console` (dev) moves from 4c4c1e0 to v0.2.0 (c978b31) (#223).
- Skill mining reports how many main-session `Record` rows within the mining window sat below a truncated capture shard's read window and were not mined: JSON `dropped.recordOutsideWindow`, `recordOutsideCapped` and `recordOutsideUnavailable`, and one Markdown report line. The count comes from agent-mem's index-only bounded seek and reads no row content (#163).
- Raise the exact `@staix/agent-mem` pin from 0.23.0 to 0.25.0 (0.25.0 changes no index or format version). Skill mining skips capture machine directories without a capture database, which 0.24.0 creates for its curated brief cache, instead of counting them as unreadable.
- The skill-mining report line for uncounted shards now says why (no Record index yet, or no bounded index plan) and how to build a missing index (an off-hook `amem search` in the project), with singular/plural agreement (#220).

## [0.8.0] - 2026-11-12

- N-1: 0.7.0 runs beside 0.8.0 without either version rebuilding the other's derived state or rewriting the other's configuration: both use the same note and spec index files (`links2-schema4`, schema 4) and config format 4, and note/spec files stay shared. Link resolution is unchanged, the pinned MCP `initialize` instructions are the same bytes, and no receipt field or error code changes. The surface only gains the CLI `graph path` and the read-only MCP `vmem_graph_path` (37 -> 38 tools), and the only other observable difference is message text: the `graph: use build ...` usage line and the `--relation` option-scope message now also name `graph path`, so a 0.7.0 client sees the same results for every command and tool it already calls.

- Add `vmem graph path` and read-only `vmem_graph_path`: the shortest undirected link path between two notes from the live index (breadth-first, code-point tie order, `moc`/`bu` hubs not used as intermediate steps unless `--via-hubs`/`viaHubs`, optional relation filter, `--max-hops` 1..6). No path within the limit is `found: false`, not an error (#211).

## [0.7.0] - 2026-11-11

- N-1: 0.6.0 runs beside 0.7.0 without either version rebuilding the other's derived state or rewriting the other's configuration: both use the same note and spec index files (`links2-schema4`, schema 4) and config format 4, and note/spec files stay shared. The command set only gains `vmem brief` / `vmem_brief`, and the pinned MCP `initialize` instructions are the same bytes, but receipts a client reads change: `vmem_promote` and `vmem_promote_from_amem` omit `refused: true` when the receipt is applied with errors, the amem promotion receipt reports `applied: true` once the note was written, rollback receipts mark which paths stayed applied and keep the original forward cause instead of the rollback drift, a publication-path permission, storage or descriptor failure is `IO` rather than `V09` (note writes) or `DRIFT` (spec writes), and `LINK` is reserved for the native hard-link operation, so a client keyed on `refused`, `applied` or those codes needs 0.7.0.

- Add `vmem brief` and read-only `vmem_brief`: intent/path-basename FTS/BM25 pointers with CJK matching, marked one-hop neighbors, deny/metadata PII screening and whole-line output within a 256..4096-byte cap (default 1024). Restricted refreshes preserve already-indexed denied rows and links for other readers while skipping new denied files; individual metadata fields and assembled pointers are both screened (including anchored PII patterns), denied metadata consumes no pointer-read budget, and restricted rebuilds refuse before modifying the index. Omission counts and bounded metadata reads keep body content out of brief responses; host injection remains separate (#206).

- Make partial rollback receipts report outstanding paths, keep the original forward cause with one final-state rollback drift diagnostic, and distinguish create rollback from backup restoration. Publication checks preserve I/O failures instead of misclassifying them as drift; amem promotion propagates the note's applied state and both MCP promotion receipts omit the refusal marker after applied errors. Spec-create path-check I/O remains IO; LINK is reserved for the native hard-link operation (#202).

## [0.6.0] - 2026-11-11

- N-1: 0.5.1 runs beside 0.6.0 with separate note/spec index files (`links2-schema3` versus `links2-schema4`); its format-3 reader preserves format-4 `canonTables` without using their promotion hints. The prior CLI/MCP surface remains available in 0.5.1; note merge and spec create/update/delete commands and MCP tools require 0.6.0. Note files remain shared, including automatic date stamps written by 0.6.0.

- Cache console Inbox and Promote snapshots by bounded vault-log and registry revisions, return unchanged cursors, and page Promote responses within 32 KiB. Retain page tokens across identical rescans, restore unchanged views on navigation and after failed-scan recovery, and isolate unreadable revision sources. Repeated revision churn retains usable completed pages, and page budgets include worst-case selection escaping (#197).

- Throttle console Inbox refreshes to at most one revision-triggered collection per 10 seconds while an applied console write still refreshes on the next poll; keep one Promote error cursor until a scan succeeds instead of rebuilding the error view each poll; hide `First page` on page 0; and unregister the broken revision vault the UI plugin test adds, so later tests open the same registry (#199).

- Share note/spec publication and descriptor-owned cleanup helpers, recheck parent identities and target containment after publication, retain replaced cleanup paths, and document the remaining same-user race windows. Direct MCP note writes now omit `refused: true` on applied-with-errors receipts, matching spec mutation semantics. Drift receipts identify applied paths, the drifted target and retained backups; pre-publication guidance and rollback state distinguish unpublished steps from already restored originals. Preserve EEXIST for intervening spec-create targets; cover publication/cleanup interleavings with fault fixtures (#172).

- Add two-step `vmem merge` / `vmem_merge`: full deterministic body/source/topic/inbound preview, locked fingerprint confirmation, shared link repointing and supersession, rollback and one log event. Authored endpoints get updated dates while inbound rewrites retain freshness; source/body limits and referenced fragment collisions, including copied fragment-only self-links, refuse before mutation. Heading edits decide title removal before Topics extraction, preserving later H1s, and remove only a leading title H1 and demote ATX outside code/raw HTML; Setext stays byte-unchanged, and fragment collisions use the reader anchor index. Both older-keeper supersession directions refuse with swap guidance (#166).

- Note merge checks absorb self-fragment collisions only in the content actually copied into keep, so a link on the removed leading title no longer refuses a valid merge. Surviving copied links still refuse referenced collisions (#190).

- Promotion previews optionally match configured canonical Markdown table rows with deterministic whole-token matching, alias handling, bounded indexing and advisory `link-existing` choices. Org previews read only target-vault tables; rows/warnings and `canonTables` stay outside fingerprints. Missing or denied tables warn without blocking. Per-vault `canonTables` uses config format 4; no built-in note names, model calls or automatic row edits (#167).

- Canonical table parsing accepts the GFM delimiter row with one or more hyphens per cell and optional alignment colons, so `|-|-|`, `|--|--|` and `| :-: | - |` are recognized tables and contribute rows. A configured note that reads but holds no recognizable table adds one advisory warning naming the path, which stays outside the fingerprint and blocks nothing (#189).

- Authored note writes (including link and explicit DOI assignment) stamp `updated` with the local calendar date through one shared writer transform; move backlink rewrites, tidy and sanitize preserve freshness dates; create fills absent `created` while preserving caller values and existing validation. Promotion previews show the same stamped content as confirm, and read-only/no-op operations remain unchanged. Non-JSON flow-header values and date emission that would alter YAML anchor/alias relationships preserve the authored write and return a cause-specific automatic-date warning with a working manual text-editor header repair step. Applied warnings confirm content was saved and never suggest repeating it (#165, part 1).

- Automatic note dates never canonicalize an uneditable header or refuse an otherwise valid near-limit authored write: preserve the candidate and return a V01 warning. Document explicit `updated` precedence and reuse validation snapshots across raw/stamped passes (#185).

- Spec create refuses a new Markdown input past the discovery cap, and create/update titles reject controls and line separators. Cleanup errors preserve their directory and cause. Delete acknowledgement budgets are preview-invariant, blocked path refusals request a fresh preview, and applied-delete errors direct inspection of the parent directory and lock state instead of re-confirmation (#175, #176).

- Spec update/delete ignore ordinary Markdown path-list churn while preserving spec drift checks; create compares only discovery count and target membership. Post-publication create IO/cleanup guidance inspects the created file, parents and lock state without suggesting a retry (#180).

- Spec create streams the index once per mutation stage and compares only gitlinks against its own ancestors, preserving missing-workdir, case and mixed Unicode normalization alias refusals without spelling expansion. Actual index-size, record and time bounds name the lookup cause and recovery step (#174).

- Lint L01, `vmem links` and `vmem_links` offer at most one suggested existing target for each dead link: the closest indexed title to the link text with its positive title score, above a minimum score, using the existing index and FTS. The report says `suggested` and gives the score, and the link is never rewritten. A text that mixes Hangul and Latin is ranked and thresholded on a CJK run's bigram score and a Latin term's token score added together, so a Hangul phrase most titles share cannot hide the one title carrying the whole text. Hints cover at most 1000 distinct dead link texts per lint run; a text past that bound says `hint not computed (cap 1000)` and the report counts what it left out, instead of reading as a missing match. A hint is looked up for at most 1024 UTF-8 bytes of the raw link text, the bound a reported link target is capped at, read before a control character is read as the separator the index already tokenizes it as and never on the capped target a row displays, so `links`, `vmem_links` and lint name the same hint for the same dead link and an odd or over-long dead link is a miss at worst, never a failed read (#165, part 3).

- Lint adds L15: a note with `confidence: proven` and an empty `source` is listed as a warning, never refused, so existing notes stay readable. The MCP server now sends pinned `initialize` `instructions` under 400 bytes: search first with `vmem_search`, read the best match by section with `vmem_read`, and expect validated writes (#165, parts 2 and 4).

- Reference notes are searchable by their frontmatter `arxiv_id`, alongside `doi` and `citekey`: the id joins the FTS text without its `vN` version suffix, so `vmem search <vault> 2502.04321 --type reference` finds a note holding `arxiv_id: 2502.04321v2` whose body never mentions it. The index schema moves to 4, so an existing cache rebuilds once on the next scan instead of answering without the id; stored bodies, links and lint input are unchanged (#188).

- Add `vmem_spec_delete` and `vmem spec delete`: read-only previews list every backlink kind and child, with a path/SHA/list fingerprint. Confirm recomputes under the shared mutation lock, refuses stale acknowledgements and allows only listed dangling links to the removed id. Other introduced errors remain blocked before result limits. All three spec write tools are implemented (#97, T4c).

- Add `vmem_spec_create` and `vmem spec create` with ordered frontmatter, type-specific headings and draft defaults. Creation shares spec write policy, secret/PII screens, actor attribution, mutation locks and the introduced-error gate; unsafe, ignored or existing targets refuse without overwrite (#97, T4b).

- Add `vmem_spec_update` and `vmem spec update` from the shared spec command schema: lossless frontmatter set/unset/list edits with an immutable id, per-worktree locks outside the repository, expected-SHA protection, shared secret/PII screens and an in-memory introduced-error gate. Receipts include the actor; no commit, branch, push or source log is created (#97, T4a).

- Skill mining parses `Record` capture excerpts through agent-mem 0.23.0, preserving record kinds and using anchors as matching context under the existing screens, masks and bounds. Malformed or partially parsed excerpts are dropped as whole rows and counted in `dropped.malformedRecord`; `Title` and tool rows stay excluded. Truncated capture shards remain reported because the API has no excluded-Record count. Promotion drafting remains separate (#163).

- Raise the exact bundled `@staix/agent-mem` pin from 0.17.0 to 0.23.0, bringing reader-floor enforcement and current generation-profile support to the amem seam. Record mining is supported through the updated parser; promotion drafting remains separate, and no home migration or placement activation is performed.

- Skill mining includes agent-mem `Recap` and `Compact` capture excerpts with their event kinds, through the existing read-only screening and masking pipeline. The Markdown report now exposes the truncated capture-window shard count already present in JSON and states that rows of any event beyond the window were not read. `Title` and tool events remain excluded; `Record` excerpts are also supported as described above, while promotion drafting remains separate (#163).

- Release evidence: a new dgx02 measurement through `remote_dev.py run --cgroup` replaces the synthetic performance report (cgroup `memory.peak` 96.35 MB, sampled peak 137.76 MB, idle 53.39 MB, search p95 25.51 ms) and passes `release:verify`; the 0.5.1 report is kept as `docs/evidence/v0.5.1-synthetic-performance.json` (#156).

- Release performance now requires delegated cgroup memory accounting on Linux, runs MCP alone in a fresh child before Bun startup, and records its `memory.peak` as the gate value. The unchanged 200 MB gate requires both this charged-memory peak and the sampled VmRSS/VmHWM maximum to be below the limit. File pages first charged by the harness remain excluded from `memory.peak`, so it is not an upper bound of VmRSS. VmRSS/VmHWM samples and `sampledPeakRss` remain recorded; cgroup-sourced evidence can verify even when VmHWM decreases. Missing delegation refuses with the remote runner command, without fallback. The preserved 0.5.1 VmHWM-only report remains unverified under the newer evidence rule; 0.6.0 includes a fresh cgroup-sourced report (#156).

- Docs: README facts (Bun floor, agent-mem pin, index versions, note types, MCP tool list, library exports) are generated by `scripts/readme-facts.ts` and checked in `bun run check`; `docs/verified.json` stamps README and the release docs, `scripts/check-docs.mjs` warns on stale stamps in `bun run check` and refuses them in `release:tag` and tag validation. Stale statements fixed: search example type, library export summary, index schema version, release status and the live-cutover position. The release workflow notifies agent-hub-site after a release (#157).

- `release:verify` refuses non-cgroup performance evidence whose sampled VmHWM (`rssSamples` `highWaterBytes`) is missing or decreases, naming the decrease count, first drop and next step. Cgroup-sourced evidence uses the joint charged-memory and sampled-maximum gate described above; `hwmDecreases` remains diagnostic, and no `lowerBound` gate field is emitted (#152).

- CI now exposes the `ci-ok` aggregate over the check matrix, requires release tags to be on main with a green main-push Check on the same commit, provides the guarded `release:tag` script, and pins checkout v6 consistently across workflows (#153).

- Vault statistics add the note text size in bytes and words, in total and by type and domain, and a note-to-source byte ratio: for notes whose frontmatter `source` names readable workspace files, the note's size over theirs, reported as median and p90 with the notes larger than their sources and the five largest. Each source counts at its own size on disk rather than at the size of its decoded text. Non-file sources, denied or missing paths, files past the 2 MiB read bound, a file that would take the 64 MiB source total past its cap, and anything past the per-call bounds are skipped and counted, and `truncatedNotes` counts the sourced notes the index's 10000-note cap left out. Stats stay read-only (#165 part 5).

- The ratio keeps its units apart: `skipped` now counts source references only, and a note whose readable sources total zero bytes is counted in `emptySourceNotes`, with its own line in the text output and its own field in JSON and `vmem_stats`, so an empty file that was read is no longer also reported as a skipped reference (#184).

## [0.5.1] - 2026-11-05

- Console inbox snapshots share a background refresh, keep prior rows through refreshes and source failures, and wait at most 700 ms cold before showing a refreshing row. Payloads are capped at 50 prioritized rows with bounded Unicode-safe title and detail. `moreIsLowerBound` identifies "at least N more" when agent-mem's per-project candidate limit prevents an exact total. Applied writes invalidate freshness without clearing triage; source workers refresh on a 60-second cache and have a 30-second termination budget (#149).

- Tests: the core fixture copies use NFC names, so a macOS working copy that holds `café.md` under an NFD name no longer fails `bun run check`. A new test pins the path contract: an NFD-named note keeps its on-disk name in `search`, `show` and `links` and resolves from NFC targets, as the README now states (#147).

## [0.5.0] - 2026-11-04

- Git timeouts and signals are named accurately: `timed out after 60 s` for `vmem sync` and `1 s` for the console check (from Bun's `exitedDueToTimeout`), else `killed by <signal>`, each with its own next step (`check git -C <vault> status, then rerun vmem sync`, the same for `vmem doctor`, or `inspect the vault Git state in System`). `vmem sync` FETCH and PUSH issues with an empty stderr now say why and name a next step. The console sync alert names the staged paths from the same list sync stages (#143).

- Docs: the README says an older agent-console loads the plugin but the panel fails with a TypeError on `host.ui`, fixed by upgrading agent-console, and the spec fixture README says the files need only be tracked, with a commit required only for verification-stamp cases (#142).

- The org sync inbox alert counts only paths `vmem sync` would stage (notes/, reports/, log), with a rename counted once. Other dirty paths are named in the detail but not counted, and a vault with no usable upstream drops the "ahead of upstream" clause. A git call that times out or is killed now logs the signal (`git status failed: timed out (SIGTERM) under the 1 s budget`) and the next step, instead of an empty cause (#138).

- Spec schema fixtures validate every error/warning class in separate default-budget tests and skip unused commit/HEAD setup, avoiding the aggregate macOS timeout. Git inspection failures now name the termination signal and 10-second inspection budget, including shorter parent/test timeouts (#137).

- The console panel's "shown" and "selected" chips use the neutral tone, because they mark a selection and not a state. Two unused panel CSS rules are removed, and the README states that the panel needs agent-console 0.1.0 or later (#129).

- The console `log` snapshot returns an opaque string `cursor`; passing it back as `since` returns only the rows appended since, oldest first up to 100 per poll with `more: true` when rows remain, identical lines included. A rewritten, truncated or far-behind log answers with the latest rows and `reset: true`. The cursor travels as `since` because the console reserves the numeric `after`. Each poll reads a 256 KiB tail or at most 1 MiB forward, plus a back-scan of at most 1 MiB when the tail sits inside one long line. The Log panel keeps re-reading the latest rows, because the shell's poll already refreshes it and skips unchanged data (#48).

- **Behaviour change:** citekey uniqueness now ignores ASCII case while preserving the stored case; retained legacy duplicates warn only on unrelated edits. Reference metadata enforces year-specific arXiv widths, names how to fix reference-only keys, and skips redundant DOI-normalization parsing without changing output (#134).

- Inbox alerts show each org vault's uncommitted paths plus local commits ahead of its tracking ref, with a stable first-seen time and an Overview link. Checks stay local, bounded and cached for 60 seconds; one vault's Git failure is logged and skipped (#48).

- `vmem setup codex` reads TOML table headers quote-aware, so a table such as `[mcp_servers."x]y"]` after the vmem table is no longer swallowed by apply. When the planned file would not parse, the refusal names the right fix: convert a root inline `mcp_servers = { ... }` to `[mcp_servers.<name>]` tables, and on undo rerun `vmem setup codex --undo` (#133).

- Missing or invalid domain ids get a direct set-domain hint without echoing the value; undeclared ids keep their named refusal. L02 domain findings use the neighbouring Korean form, list the selected vault's allowed ids and point to its domains config (#128).

- The console panel uses the kit's `ui.button` and `ui.notice(text, "err")`, which screen readers announce assertively, instead of its own button and error helpers; the truncated-body note is a polite warning. `@staix/agent-console` moves to 4c4c1e0 (#122).

- The console panel builds every view from the agent-console panel kit (`host.ui`): lists use `ui.rows`/`ui.row`, so `j`/`k`/`Enter` work on them, and a note opens in `ui.detail`. The panel CSS uses only the kit's public classes and `--acon-*` tokens, and the `@staix/agent-console` devDependency moves to 5af4dcc, which has `ConsoleUi` (#57).

- `vmem lint` and `vmem graph build` / `graph neighbors` name an option they do not take and where it applies (`graph build: --relation applies only to graph neighbors`) instead of `requires one vault id`. `graph neighbors` now refuses `--dry-run`, which it used to accept and ignore. A wrong positional count keeps its message (#121, #127).

- `vmem graph build` keeps the relation of `- [[x]] (relation)` lines from `vmem link --relation` as `rel` on the `wiki_link` edge, and `vmem graph neighbors --relation` / `vmem_graph_neighbors` `relation` follow only edges of one relation (`wiki_link` for untyped links); an unknown relation is refused. Node and edge sets are unchanged (#74).

- Vault entries accept up to 16 extra domain ids; writers, lint and promotion use the selected target set alongside the six built-ins, and status/list report the effective domains. Malformed declarations fail closed; registry writes with domains use config format 3 (#72).

- Reference notes accept typed citekey, DOI, arXiv id, authors, year and venue metadata with offline syntax checks, lowercase DOI assignments and vault-wide citekey uniqueness. Search includes reference DOI/citekey text; the first run rebuilds the index once in a separate schema3 derived cache without modifying existing notes (#73).

- `vmem setup codex` replaces a vmem entry whose table header uses quoted or spaced keys (`["mcp_servers".vmem]`, `[mcp_servers."vmem"]`, `[ mcp_servers . vmem ]`) and its subtables in place instead of adding a second table and refusing. The dry run now renders and parses the planned file, so a refusal shows in the preview as it does on apply (#116).

- Every CLI command prints text for people by default, following agent-hub's conventions: tables, field blocks, LEVEL/CHECK/FINDING checks with a verdict, one result line per write, and the exact confirm or next-page command after a preview or a cut-off read. Help is grouped into sections with a description per command, and `vmem help <command>` prints one command. `--color=auto|always|never` works everywhere and honors `NO_COLOR` and `TERM=dumb`. **Breaking for scripts:** the default output was pretty JSON and is now text, so pass `--json`, which prints the same compact JSON as before (#114).

- N-1: Against 0.4.0, the derived index moves to `<sha>-links2-schema3.sqlite` (spec caches likewise), so each version keeps its own cache and the first 0.5.0 run builds it once. Configs with vault `domains` use format 3; 0.4.0 reads and preserves those newer-format fields but refuses to create or explicitly set an extra domain id, warning only when an existing value is retained on an unrelated edit. In 0.5.0, `vmem lint`/`vmem_lint` reports an L02 error for a `domain` outside the vault's effective set; 0.4.0 lint had no domain check, so a hand-edited note can pass lint there and fail in 0.5.0. CLI status and `vmem_status` add the effective `domains` field per vault. Note files remain Markdown/YAML, with new reference-only citekey/DOI/arXiv/authors/year/venue fields that 0.4.0 does not validate or author; use 0.5.0 for this metadata and extra-domain writes. Citekey uniqueness is ASCII case-insensitive in 0.5.0; retained legacy duplicates warn only on unrelated edits. Log line format is unchanged. CLI output now defaults to text: scripts must pass `--json` for structured output. Existing MCP tools remain available; reference metadata and the optional `vmem_graph_neighbors` `relation` parameter are additive, and graph wiki-link edges may add `rel`. The console `log` snapshot adds `cursor` and accepts `since`; older callers can omit `since` for the latest rows. These CLI and validation behavior changes require a minor release.

## [0.4.0] - 2026-11-04

- Search, `vmem_search`, spec grep and writer duplicate hints match a Hangul or other CJK term of 2+ characters inside particle and compound forms (`사업단` finds `사업단은`, `사업단장`, `해외사업단`) through a side FTS5 bigram table. Latin terms keep token matching and their ranking; standalone-word and title/description hits rank before substring-only body hits. The index file name gains a schema version (`-links2-schema2.sqlite`), so the first run builds a new index once and older vmem versions keep their own file (#59).

- `vmem_patch` takes `edits` (1 to 32 `{oldString, newString}` pairs) as an alternative to the single pair, and `vmem patch --edits file|-` takes the same JSON array. Each `oldString` must match exactly once in the original note, edits must not overlap or start in frontmatter, and all apply or none do, with one receipt, one log event and the 256 KiB bound checked on the combined result. Several rows of one note no longer need one SHA round trip per edit (#63).

- Every MCP write tool takes the optional `log` event: `vmem_patch`, `vmem_append`, `vmem_set_frontmatter`, `vmem_move` and `vmem_delete` join `vmem_create`, `vmem_link` and `vmem_supersede` (move and delete use it on the confirm call). CLI writers keep `--log JSON` as the one form, now shown in each command's usage and checked against the same closed schema as the MCP field. A given event is validated and screened like `log append` before any note changes, so an invalid event (bad JSON, unknown key, bad type, unknown project, screened secret) refuses the whole write instead of saving the note and logging nothing; the event is no longer part of the move/delete fingerprint (#60).

- `vmem_list` takes a `cursor` and returns the filtered `total`, a per-row `mtime` from the index and `nextCursor`, so a full vault can be paged in stable path order. New read-only `vmem stats <vault>` and `vmem_stats` count notes by type, domain and status, notes modified in the last 7 and 30 days, and log events by type over a bounded window (default 30 days), without writing or locking the vault or its log. `vmem status` and `vmem doctor` no longer print the obsolete `stage: "foundation"` field; scripts that read it should drop that check (#62).

- `vmem manifest --json` lists read-only MCP tools as `{name, readOnly: true}` (taken from each tool's `readOnlyHint`), so installers can approve new read tools without a hard-coded list; other tools stay plain names. The release workflow states N-1 per minor line; patch releases carry no N-1 line (#106).

- Add MCP `vmem_read_file` and `vmem_list_files`, bounded read-only access to `ops/`, `reports/`, `self/`, `templates/`, `AGENTS.md` and `README.md` with `vmem_read` paging and limits; `notes/`, `log`, dot paths, symlinked components, non-UTF-8 and over-limit files are refused with the tool to use instead. Add `vmem_report`, the MCP form of `vmem report` with the same receipt and log event (#61).

- N-1: 0.3.3 runs beside this release. The derived index moves to `<sha>-links2-schema2.sqlite` (spec caches likewise), so 0.3.3 keeps its own `-links2.sqlite` and the first 0.4.0 run builds its index once. The config format, note format and log line format are unchanged, so each version reads what the other writes. MCP and CLI changes are additive for 0.3.3 clients: new tools (`vmem_read_file`, `vmem_list_files`, `vmem_report`, `vmem_stats`), optional `log` and `edits` arguments, and `vmem_list` adds `total`, `nextCursor` and per-row `mtime` beside `notes`. Two behaviors differ: `vmem status` no longer prints `stage`, and a write with an invalid log event is refused instead of saved without its event.

## [0.3.3] - 2026-11-02

- Polish the spec read surface: scope fish parent completions to the first subcommand, preserve positional help tokens after `--`, document spec MCP tools and startup source registration, clarify shared field/error guidance, reuse body section helpers, and keep literal snippets on code-point boundaries (#103).

- Add read-only spec MCP tools and CLI get/graph/grep/validate commands from a shared bounded schema table, registry-free `spec validate --repo` CI mode, worktree-aware source selection, body/search pagination and metadata/path-scope filters. Spec snapshot filtering precedes FTS pagination; new read tools appear in the manifest. Spec content write tools remain deferred (#91 T5).

- Add spec validation reports, complete-tree introduced-error comparison, computed path-scoped freshness, tracked-file coversPath matching and registry-free validation library (#91 T3/T6), with a portable synthetic schema fixture. Candidate, link-list/path-list and supersession rules follow the confirmed schema. Discovery ignores inherited Git pathspec modes, skips oversized/non-UTF8 non-candidates with diagnostics, and performs Git inspection outside cache writer transactions. CLI/MCP wiring remains T5 and spec content writes remain deferred.

## [0.3.2] - 2026-11-02

- Add library-only spec discovery, repository/worktree identity checks, typed id-based graphs and bounded directional slices (#91 T2). `SpecIndex` reuses the vault scan/metadata/hash/BM25 engine with a separate `spec-` cache per canonical worktree; vault cache names remain unchanged. Spec searches exclude shared-cache rows absent from the instance snapshot or replaced since its scan, and discovery errors name the relative file. Filesystem normalization/case aliases are accepted with root-identity and physical-containment checks, skipped listed paths have diagnostics, and error advice preserves the original cause and names `.gitignore` for discovery bounds. No CLI/MCP read surface or spec content write tools are added.

- Register local git roots separately with `specs add|list|remove`; removal previews and unregisters only. Spec root diagnostics distinguish a missing git executable, timeout, git refusal and non-root path, and support repository names containing backslashes. Spec sources default to `write: none` and `pii: deny`, share IDs and the atomic registry lock with vaults, and get root diagnostics in `doctor`. Config writes use format 2 only when `specs` is present; vault-only settings and output stay compatible. Spec graph/read/validation tools and spec content writes are not part of this increment (#91 T1).

- MCP argument errors name the first failing path and reason without echoing values; unknown tools have a separate diagnostic. `vmem_create` accepts top-level `created` and checks a real YYYY-MM-DD calendar date. Writer/log CLI errors name rejected options, writer arity errors show the expected form, and per-command `--help`/`-h` prints usage (#94).

- V05 refuses newly introduced Topics placement or content problems while retaining existing problems as warnings. `frontmatter --set topics` updates only the body Topics wiki-list items in the same atomic write, preserving fenced blocks, H3/prose and line endings; an unchanged topics value leaves the body unchanged. All create paths, including org `promote` and `vmem_create` with a custom body, now refuse a note whose Topics is not the final H2 or does not match its frontmatter topics. Existing vaults must run `vmem tidy <vault> --all` once after upgrading to the validating writer, previewing and then confirming its fingerprint; `doctor` reports pending migration counts and unparsable paths without writing, using only the planning pass, and reports thrown or returned planning failures as per-vault diagnostics (#92).

- Releases publish a GitHub release next to the npm package, with the validated tarball and manifest attached and the CHANGELOG section as notes (#89).

## [0.3.1] - 2026-11-01

- `sync` and `doctor` refuse a git URL rewrite (`insteadOf`/`pushInsteadOf`) only when its prefix matches the configured remote or one of origin's configured or effective URLs, explicit `pushurl` included, and name that rule (#86). An unrelated rule, such as a global `https://github.com/` to SSH rewrite with an SSH vault remote, no longer blocks sync.

## [0.3.0] - 2026-11-01

- A vault whose PII policy has members this build does not know (from a newer-format config) fails closed: note writes, `check`, tidy, `promote-from-amem`, `promote`, move and delete and log appends on it are refused with `PII_POLICY` instead of screening with an incomplete policy. Reads and `vaults pii` show still work.
- Versions coexist on one machine (#82). `vmem mcp` loads every module a tool can run at startup, the agent-mem root included, so a running server keeps its own code and tool list when its install is replaced or a newer release is installed beside it.
- `vmem setup <target> --root <path>` registers another install root, such as `<install>/releases/<version>/`, resolved to its real path. Without `--root` setup registers the running install as before.
- `vmem.config.json` accepts an optional `version` (format 1). A config from a newer format is read tolerantly and its unknown keys survive registry writes; at or below format 1 unknown keys stay errors. Log screening accepts the same extended PII policy, and `vaults pii --set` refuses to replace a policy whose unknown members it would drop.
- The derived index is `indexes/<sha256>-links<N>.sqlite`, named per link-resolution version, so two versions alternating on one vault no longer rebuild each other's links. The first run after upgrading builds it once.
- `vmem manifest --json` lists the version, the config format, the MCP tool names and the CLI commands.
- The embedded `@staix/agent-mem` pin moves from 0.11.0 to 0.17.0, at or above agent-mem's 0.13 floor for agent workflows.
- N-1: 0.2.4 runs beside this release. It keeps its own unversioned index file and reads the config this release writes, since this release never adds `version`; 0.2.4 refuses a config that carries `version` or any other key it does not know.

## [0.2.4] - 2026-11-01

- Report names (`graph-report-YYMMDD.md`, `lint-report-YYMMDD.md`), graph trend rows, L11 staleness, `promoted_at` (agent-mem and org promotion) and the skill-candidate report date now use the local calendar date, the same clock as the log lines, instead of UTC. A run early in the morning in a timezone ahead of UTC is no longer dated the previous day. `options.today` and `now` overrides still apply. Skill mining's `unique_days` keeps the UTC day of each record's `...Z` timestamp, as Python's `.date()` does.
- Console plugin for `acon` (agent-console api 1), exported as `@staix/vault-mem/ui-plugin`: Overview, Search, Note, Promote, Lint and Log panels, inbox items for promotion candidates and lint alerts, palette search, and two-step `delete`, `move`, `promote` and `promote-from-amem` behind the console's confirm dialog.
- `vmem setup` writes, reports and undoes the console plugin manifest `$AGENTHUB_HOME/console/plugins/vmem.json`.

## [0.2.3] - 2026-10-31

- Graph communities use a deterministic, dependency-free Leiden (modularity, resolution 1.0) instead of label propagation, which collapsed most of a real vault into one community. Every community is connected, ids are numbered by size then smallest member, and `vault-graph.json` and the report Overview record the partitioner, resolution and modularity. The vault graph, the workspace graph and skill mining share it.
- `vmem graph build <vault> --workspace` and `vmem_graph_build` with `workspace: true` build `reports/workspace-graph.json`: the vault graph plus the work layer (work docs, business-unit hubs, `source:` stubs and `related`, `fm_ref`, `wiki_link`, `bu_member`, `source_ref` and `supersedes` edges), a rule-for-rule port of `build-graph.py --work-root`. It writes only that file and one GRAPH event and returns the work counters and per-relation edge counts. `bun scripts/workspace-parity.ts <vault>` compares it against the Python reference, counts only.
- `vmem skills mine <vault>` and the MCP tool `vmem_skills_mine` rank new-skill candidates from agent-mem curated entries, agent-mem capture prompts, observations and summaries, and vault notes. They port the skill-mine dictionary matching, masking and scoring, cluster with vmem's deterministic graph communities, report counts by source and write nothing.

## [0.2.2] - 2026-10-31

- Report operations under `reports/` and `ops/` accept and reread files up to 16 MiB, so graph artifacts above 2 MiB can be rebuilt. Notes keep their 256 KiB write / 2 MiB read limits; CLI body input limits are unchanged.
- `vmem doctor` checks configured remotes and project registries locally, without network access. Remote validation shares sync's origin URL rules, registry validation uses the log-write parser, and failed checks exit 1.
- A registry update whose directory flush fails after the config was replaced now reports `registry updated but directory fsync failed`, so the caller knows the update committed and need not retry. The lock is still released; a retried `vaults add` remains refused as already registered.
- `vmem recover` reads at most 4 KiB of the lock owner record; a larger lock file is treated as unreadable (state `unknown`) and is never removed.

## [0.2.1] - 2026-10-30

- The `tidy` LINT event and the org-promotion SYNC events are bound to the vaults resolved at the start of the run; if a vault id is re-registered before the append, the event is refused with LOG_DRIFT instead of landing in the other vault. The committed notes are not rolled back.
- Tidy and org promotion bind every note write to the same vaults: a re-registration before a write is refused with VAULT_DRIFT and nothing is written. A bound log append reports any re-registration as LOG_DRIFT, before policy or path checks.
- Org promotion and `tidy --log` report `applied: true` when a write committed and a later step (lock removal, directory flush) failed; tidy then lists the log in `written`.

## [0.2.0] - 2026-10-30

- Fine-grained PII policy: `vault.pii` can set `allow`, `warn` or `deny` per category (email, phone, the global `piiPatterns`, named per-vault patterns) and per surface (notes, log, promotion), with an allow list of exact addresses, domains and phone numbers. The `allow`/`deny` shorthand keeps its previous meaning.
- `vmem vaults pii <id>` shows the effective policy; `--set` previews a change and lists every loosened cell, and `--confirm` applies it. `vaults list` and `vmem_status` report the matrix as `piiPolicy`.
- `vmem tidy --log` redacts only PII that the policy denies on the log surface, so personal vaults keep historical email addresses; secrets are still redacted everywhere.
- Org promotion reports a `warn` cell in the target policy as a warning instead of refusing.

## [0.1.3] - 2026-10-30

- `vmem tidy --log` fixes legacy log lines that fail lint L09: a trailing seconds field is dropped, and any other malformed line is kept verbatim behind `# legacy: `.

## [0.1.2] - 2026-10-30

- `vmem move` accepts an existing legacy-named note (lint L13) as its source and may rewrite inbound links in other legacy-named notes, so the finding can be fixed with a normal rename. Destinations still need a valid stem.

## [0.1.1] - 2026-10-30

- `vmem setup` registers the PATH `bun` launcher when it runs the same binary, so host MCP entries survive a runtime upgrade that removes the versioned real path.

## [0.1.0] - 2026-10-30

- Add vault registration, bounded configuration, home resolution, diagnostics and explicit unregister confirmation.
- Add lossless frontmatter, local wiki-link resolution and incremental SQLite FTS indexing.
- Add validated atomic note mutations, preview fingerprints and append-only attributed vault events. Existing vaults must run `vmem tidy <vault> --all` once after upgrading, previewing first and then confirming its fingerprint.
- Add bounded CLI/MCP providers, reversible host setup and agent-mem promotion with provenance.
- Add indexed lint, deterministic graph reports, bounded neighborhoods and synthetic reference-parity checks.
- Reuse unchanged parsed notes and link analysis during write validation, refresh derived links only for affected sources, and recheck the staging snapshot by direct content comparison instead of rehashing.
- Resolve wiki links by note path only, matching Obsidian and lint L01; aliases remain lookup metadata for read commands, and new alias-only links are refused.
- Prepare release validation, clean-install package smoke and an opt-in npm OIDC workflow. Publication, private evidence and live cutover remain separate gates.
