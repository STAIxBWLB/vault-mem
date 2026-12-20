# Release workflow

Tag pushes publish through this workflow. The `npm-production` environment (required reviewer, `v*` tag policy), `NPM_PUBLISH_ENABLED=true` and the npm trusted publisher for `@staix/vault-mem` (`release.yml`, `npm-production`) are configured; 0.1.0 was the first release published this way. Publication does not perform or authorize a live vault cutover; the README Status paragraph states that position and the [cutover checklist](cutover-checklist.md) lists its gates (issue #11).

The agent-mem runtime dependency accepts `@staix/agent-mem` in `>=0.33.0 <1.0.0`, with host API 1 checked at load. MCP host setup uses the exact `@staix/agent-hosts` 0.7.0 pin. The CLI output dependency is pinned to `@staix/cli-output` 0.1.6, and the MCP transport to `@staix/mcp-stdio` 1.2.1. CI tests both the lockfile resolution and the latest published version within that range. The compiled executable bundles the lockfile version, so `bun run release:tag` refuses while `bun.lock` pins an agent-mem older than the newest published in the range; refresh it with `bun update @staix/agent-mem` through a PR first. Installed copies keep their resolved version until updated. Performance and parity evidence name the measured agent-mem version; other versions are covered by the host API gate and CI, not those measurements.

## Validation and npm artifact

- A deliberate future `v*` tag triggers `.github/workflows/release.yml`. Both Ubuntu and macOS check out the triggering commit, rather than a moving branch.
- The tag must equal `v` plus `package.json` version. `CHANGELOG.md` must contain the matching `## [VERSION] - YYYY-MM-DD` heading; `Unreleased` cannot authorize a release.
- Both systems run frozen Bun installation and npm package dry-run, then stage an npm tarball with a manifest containing package identity, tag, commit and SHA-256.
- Both run `bun run check` with `VMEM_SMOKE_TARBALL` pointing at that staged npm artifact. The check includes `bun scripts/package-smoke.ts`, which installs that exact tarball in a clean directory and verifies CLI/MCP behavior. No second smoke invocation is added.
- Linux uploads its validated tarball and manifest only after its check passes. The publish job waits for both validation jobs and consumes that same Linux artifact without rebuilding it.
- Tag validation additionally runs `bun run release:verify` for runtime/method and external-parity evidence freshness and the declared synthetic thresholds. Ordinary PR tests check evidence shape and sample consistency, so routine code edits do not require rerunning the benchmark.
- Before publication, the job checks artifact hash, embedded package identity and tag/commit binding. Stable versions use the `latest` npm dist-tag; prerelease versions use `next`.
- Tag validation runs `bun run check-docs --require-fresh`: every document in `docs/verified.json` must be stamped against a main commit with no later change to its described source paths. `bun run check` runs the same checker as a warning only. In a source export without Git metadata, default mode (`allowSourceExport` in `repo-tools.json`) validates the manifest, documents and covered paths, reports a skip and exits 0; `--require-fresh` and `--committed` require a full Git checkout with history. Invalid manifest entries and paths still fail. Use `bun run check-docs --json` for machine-readable evidence or `--committed` to check the manifest and configuration from HEAD.

## Compiled executables and GitHub release

After validation, `build-executable` runs on macOS arm64 (`aarch64-apple-darwin`) and Ubuntu x64 (`x86_64-unknown-linux-gnu`) in parallel with the existing npm publication path. The npm package contains no compiled executable.

1. On each runner, install the frozen dependencies with Bun 1.5.0 and run `bun scripts/aot-measure.ts --check`. A difference between the moved executable and the JIT entry fails that build. Release jobs do not repeat the [performance measurements](evidence/261220-aot-measure.json).
2. Build `bin/vmem.js` with `--compile --aot --asset skills` and `src/ui/inbox-worker.ts` as the second entry. Check that `vmem-v<version>-<target>.tar.gz` contains only `vmem` and that the extracted executable reports the package version. Run the moved `test/compiled-workers.ts` probe against it to exercise the gitlink scan and the console inbox worker.
3. Stage each archive with `vmem-v<version>-<target>.sha256`. The checksum line names the archive including `.tar.gz`. See [Compiled executables](../README.md#compiled-executables) for the download check.

`github-release` waits for npm publication and both native builds. It checks the npm manifest's tag and commit and recomputes each archive's SHA-256 line, including its expected filename, before creating or updating the release. It attaches both archive/checksum pairs alongside `staix-vault-mem-<version>.tgz` and `staix-vault-mem-<version>.manifest.json`. If a native build fails after npm publication, rerun the failed jobs without republishing npm.

Only `github-release` has `contents: write`. Notes include the version's CHANGELOG section, the install line, the npm tarball SHA-256 and a compare link from the previous version. Prereleases are marked as such. A rerun replaces the assets and notes. The separate `notify-site` job sends a `product-release` dispatch to STAIxBWLB/agent-hub-site with `product: vmem` and the tag. Only this job receives `SITE_DISPATCH_TOKEN`. Without it the dispatch is skipped, and a dispatch failure does not fail the release.

## Deployment prerequisites

- Repository variable `NPM_PUBLISH_ENABLED` is `true`. Set it to `false` to stop publication; the publish job is skipped without the literal value `true`. Every publish still waits for an `npm-production` reviewer approval.
- A maintainer must configure the GitHub `npm-production` environment with required reviewers and appropriate release-tag deployment restrictions. A workflow's `environment` field alone does not prove these protections exist; an absent environment may be created without them.
- A maintainer must confirm npm package ownership and configure a GitHub Actions trusted publisher for organization `STAIxBWLB`, repository `vault-mem`, workflow filename `release.yml`, and environment `npm-production`. Its allowed actions must permit the direct `npm publish` used here. Package bootstrap, publisher configuration and any expiry recovery require separate authorization.
- The GitHub-hosted publish job uses Node 24 and verifies npm >=11.5.1. Only that job receives `id-token: write`; no long-lived npm token is supplied. npm documents trusted publishing's minimum versions and publisher fields in [Trusted publishing](https://docs.npmjs.com/trusted-publishers/).
- Publication explicitly requests provenance and public access. Confirm intended package visibility before enabling the job. See [npm provenance](https://docs.npmjs.com/generating-provenance-statements/).

## Authorized release procedure

- Before requesting a tag, collect exact-head Linux/macOS check results, package file-list and smoke evidence, reference parity evidence, measured performance data, and the cutover checklist's unresolved gates. Missing representative-vault or native Obsidian evidence stays unverified.
- State N-1 compatibility per minor line (entelecheia/ai-workspace#70). N is the release's minor line (for example 0.3.x) and N-1 is the latest patch of the previous minor line (0.2.4 for 0.3.x). A minor release's changelog entry carries one `N-1:` line saying how that version runs beside it per surface (index file, config format, CLI, MCP tools). A patch release carries none and must keep the N-1 of its minor line; a change that cannot keep it ships as a minor release.
- Prepare the version and dated changelog entry through a reviewed PR. In that PR, run `bun run check-docs --require-fresh`, recheck every stale document against the PR's base commit on `origin/main`, and set its `verifiedAgainst` in `docs/verified.json` to that main commit (never a branch commit, which a squash merge drops). Both `bun run release:tag` and tag validation refuse stale documentation. Revalidate the resulting candidate commit and confirm environment/trusted-publisher prerequisites through authenticated readback.
- Obtain explicit authorization for publication, then have the authorized maintainer create the matching tag and enable publication. Review the staged artifact and required environment approval before the publish job starts.
- After publication, separately verify registry version, integrity/provenance and clean installation of the published version. A successful workflow or npm release does not authorize writer registration, reference-tool retirement or live vault cutover.
- If validation or approval fails, leave publication disabled and preserve the failure evidence. Do not move a release tag or overwrite a published version; prepare a new reviewed version when necessary.
