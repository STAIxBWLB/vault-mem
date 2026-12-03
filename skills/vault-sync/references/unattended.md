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
- In the same run, call `vmem promote-from-amem <vault> --limit 200 --json` from the caller's workspace or project checkout. Read `projects[].candidates[]`. After checking pending and rejected proposals by memory id, preview each remaining candidate using `vmem promote-from-amem <vault> <id> --project <project> --json` with the returned id and project. Supply `--domain` and `--topics` from the vault schema and existing topic MOCs, and a stable ASCII `--stem` when the title cannot produce one. Process amem candidates in the returned order ahead of the work list. If listing fails, report that source as skipped and continue with work candidates. If listing reaches its limit, report possible additional candidates.
- Use an amem create preview's `path` and `text`. Parse the Markdown frontmatter and body into the create payload. Count link-only previews as already reflected and skip them. Treat failed previews as per-candidate refusals. Keep `promoted_from` so subsequent previews can recognize an applied proposal. Run promotion commands in list or preview mode only.

## Draft and identify proposals

- Prepare a single proposal per eligible candidate. Use a stable target from source classification or the amem preview. Preserve the source reference when the schema supports it. For a create, use `{"op":"create","path":"<stem>","frontmatter":{...},"body":"..."}`. For an update, use `{"op":"patch","path":"<stem>","expectedSha":"<note sha256>","edits":[{"oldString":"...","newString":"..."}]}`. Read the target through vmem and use its current SHA-256 and exact, uniquely matched old text. Preserve the existing insight.
- Derive a lowercase SHA-256 revision key from a UTF-8 JSON array. For work, hash `["work", sourcePath, contentDigest]`, using the workspace-relative path (absolute for standalone sources) and the SHA-256 of the exact source bytes used for extraction. For amem, hash `["amem", project, memoryId]` using the returned project and the memory id with one `mem:` prefix. Use the curated entry identity as its revision. Preview metadata and target naming can vary between runs.
- Include the line `Vault sync source revision: <revision key>` in a plain paragraph before the final `## Topics` section, in the proposed create body or in the newly added text of the exact patch. Preserve the Topics list. This provenance remains available after apply. When the target already contains that revision line, count the candidate as already reflected.

## Check the queue and submit

- Call `vmem proposal list <vault> --state pending --json` and follow `nextCursor` with `--after` until it is null, including after an empty page. For work, inspect pending entries for the canonical note path (`notes/<stem>.md`). When amem candidates are present, inspect all pending entries, since a previous run may have chosen a different target. Use `vmem proposal show <vault> <id> --json`, follow `nextOffset` with `--offset` until null, then concatenate the returned `content` pages and parse the operation.
- For work, require the same target and full revision line in the create body or patch `edits[].newString`. For amem, dedupe when any pending create has `frontmatter.promoted_from` equal to the candidate's `mem:<id>`, regardless of target or draft metadata. Check amem identity before previewing and count matches as deduped. Track the same keys for proposals stored earlier in this run. Keep proposal contents in memory.
- If listing fails or reports unreadable entries, report that deduplication is unavailable and end submissions for this run. If a pending entry cannot be inspected or its state changed since listing, report a queue-check refusal for each affected candidate. The affected candidates are work candidates for that target and all amem candidates whose identity could not already be matched.
- Before submitting, check candidates still eligible against `vmem proposal list <vault> --state rejected --json`, with the same list and show pagination as for pending proposals. Count a known match as previously rejected. For work, require the same canonical target and full revision line. A changed source digest makes a new work revision. For amem, match a rejected create by `frontmatter.promoted_from` before preview, regardless of target or draft metadata.
- Use `show` on at most **100 distinct rejected proposals per run** across both sources. Inspect in list order. For work, only a listed path matching a candidate target needs inspection. Unmatched amem candidates require checking across all target paths. Count every distinct id on its first `show` call and finish paging that record within its slot. Stop inspecting once all candidates are matched or all relevant records are checked. If the bound leaves relevant records uninspected, count each still-unmatched candidate those records could affect as a deferred rejected check and skip its submission. Continue with candidates whose checks are complete.
- If a rejected list page or required show fails, stop submissions for the run and report the queue-check failure. Treat unreadable or skipped records and a show response whose state or path differs from the listed entry as a failed check.
- Submit up to **10** stored proposals across both sources per run. Check pending and rejected proposals first. Deduped, previously rejected and deferred candidates consume no slots. Once the cap is reached, count each remaining eligible candidate as over the cap, without submitting it.
- Pipe the serialized operation to `vmem proposal submit <vault> - --agent-label vault-sync --expected-root <root> --json`. Bind arguments as values and send the JSON on stdin. Capture stdout and stderr separately. Count `stored: true` as submitted, record its id, and record any finalization issue by code. Count `stored: false` as refused and continue. Screening and validation refusals exit 1 with empty stdout and report `proposal: payload screening refused (<codes>)` or `proposal: validation refused (<codes>)` on stderr. Count each as refused, record only the candidate ordinal and safe codes or class, and continue.
- Use one submission attempt per candidate. A JSON receipt with `stored: null` indicates an unknown storage outcome. Report the ordinal and end submissions. Also end submissions on a root-binding error or an unrecognized CLI failure, and inspect the queue again on the next run.
- Use proposal submission as the only write. Leave apply and reject to the reviewer. Skip the interactive timestamp, task-log, session report, method-evidence and graph steps. Keep the scan timestamp unchanged so later runs can rediscover deferred work.

## Job summary

Return counts for submitted, deduped, previously rejected, deferred rejected checks, already reflected, refused and over the cap. Include proposal ids, skipped steps or sources, and per-candidate refusal ordinals with safe error classes. Omit note content, titles, paths, payloads and raw diagnostics.
