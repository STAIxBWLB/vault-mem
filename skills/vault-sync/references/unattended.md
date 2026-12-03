# Unattended vault sync

## Invocation

Have the scheduled CLI agent load the installed vault-sync skill and pass this prompt explicitly:

```text
Run vault-sync --unattended full using vault <vault-id> at <absolute-vault-root>.
```

Start the agent from the intended workspace (or use `targets <path>...` for a standalone run). The caller owns scheduling, supplies the selected vault and expected root, and prevents overlapping runs for the same vault. Configure job logging to retain the final summary only, with command output and agent tool traces kept out of the job log.

Bind the vault and canonical root using the runtime adapter. If the CLI or binding is unavailable, or the configured root differs, report a run-level failure without submitting. Without a workspace or explicit targets, skip the work scan and still check amem. End the run without prompting.

## Collect candidates

- Use the selected scope, eligibility and source classification from Steps 1 and 1.5. Preserve the raw-transcript exclusions. Use the interactive extraction fidelity and note schema rules when drafting in memory. Skip ambiguous targets and count them as refused. If a Git scan has no usable timestamp, use the current tracked files in each repository selected by the scope and apply the same exclusions. Report that the timestamp was unavailable. Use stable ordering within each work-source priority (relative path order).
- In the same run, call `vmem promote-from-amem <vault> --limit 200 --json` from the caller's workspace or project checkout. Read `projects[].candidates[]` and preview each candidate using `vmem promote-from-amem <vault> <id> --project <project> --json` with the returned id and project. Supply `--domain` and `--topics` from the vault schema and existing topic MOCs, and a stable ASCII `--stem` when the title cannot produce one. Process amem candidates in the returned order ahead of the work list. If listing fails, report that source as skipped and continue with work candidates. If listing reaches its limit, report possible additional candidates.
- Use an amem create preview's `path` and `text`. Parse the Markdown frontmatter and body into the create payload. Count link-only previews as already reflected and skip them. Treat failed previews as per-candidate refusals. Keep `promoted_from` so subsequent previews can recognize an applied proposal. Run promotion commands in list or preview mode only.

## Draft and identify proposals

- Prepare a single proposal per eligible candidate. Use a stable target from source classification or the amem preview. Preserve the source reference when the schema supports it. For a create, use `{"op":"create","path":"<stem>","frontmatter":{...},"body":"..."}`. For an update, use `{"op":"patch","path":"<stem>","expectedSha":"<note sha256>","edits":[{"oldString":"...","newString":"..."}]}`. Read the target through vmem and use its current SHA-256 and exact, uniquely matched old text. Preserve the existing insight.
- Derive a lowercase SHA-256 revision key from a UTF-8 JSON array of source kind, source identity and content digest. For work, use the workspace-relative path (absolute for standalone sources) and the SHA-256 of the exact source bytes used for extraction. For amem, use an array of the returned project and memory id as the source identity. Hash the UTF-8 JSON array of parsed frontmatter and exact Markdown body, omitting the top-level frontmatter dates `created`, `updated` and `promoted_at` and sorting frontmatter keys before serializing. Use source kinds `work` and `amem`.
- Include the line `Vault sync source revision: <revision key>` in a plain paragraph before the final `## Topics` section, in the proposed create body or in the newly added text of the exact patch. Preserve the Topics list. This provenance remains available after apply. When the target already contains that revision line, count the candidate as already reflected.

## Check the queue and submit

- Call `vmem proposal list <vault> --state pending --json` and follow `nextCursor` with `--after` until it is null, including after an empty page. Match by canonical note path (`notes/<stem>.md`). For pending entries for that path, read `vmem proposal show <vault> <id> --json`, following `nextOffset` with `--offset` until null. Concatenate the returned `content` pages and parse the operation. Compare the full revision line inside the create body or patch `edits[].newString`; require the same target and revision. Skip matches and track keys stored earlier in this run too. Keep proposal contents in memory.
- If listing fails or reports unreadable entries, report that deduplication is unavailable and end submissions for this run. If a matching target's proposal cannot be inspected or its state changed since listing, skip that candidate and report a queue-check refusal.
- Submit up to **10** stored proposals across both sources per run. Check for duplicates first, so they consume no slots. Once the cap is reached, count each remaining eligible candidate as over the cap, without submitting it.
- Pipe the serialized operation to `vmem proposal submit <vault> - --agent-label vault-sync --expected-root <root> --json`. Bind arguments as values and send the JSON on stdin. Count a response with `stored: true` as submitted, record its id, and record any finalization issue by code. For a screening or validation refusal, record the candidate ordinal and a safe refusal code or class, then continue. Use one submission attempt per candidate. For an unknown storage outcome, report the affected ordinal, end submissions for the run and inspect the queue again on the next run. End submissions on a root-binding error.
- Use proposal submission as the only write. Leave apply and reject to the reviewer. Skip the interactive timestamp, task-log, session report, method-evidence and graph steps. Keep the scan timestamp unchanged so later runs can rediscover deferred work.

## Job summary

Return counts for submitted, deduped, already reflected, refused and over the cap. Include proposal ids, skipped steps or sources, and per-candidate refusal ordinals with safe error classes. Omit note content, titles, paths, payloads and raw diagnostics.
