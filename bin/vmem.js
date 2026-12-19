#!/usr/bin/env -S bun --smol
const version = /^(\d+)\.(\d+)\.(\d+)/.exec(process.versions.bun ?? "");
if (!version || Number(version[1]) < 1 || (Number(version[1]) === 1 && Number(version[2]) < 5)) {
  console.error("vmem: Bun >=1.5.0 is required. Install Bun: https://bun.sh");
  process.exit(1);
}
// A moved executable cannot launch the source file as a Bun script.
if (import.meta.dir.startsWith("/$bunfs/") && process.argv[2] === "--vmem-spec-gitlinks") {
  const { runGitlinkWorker } = await import("../src/spec-gitlinks.ts");
  await runGitlinkWorker(process.argv.length === 4 ? process.argv[3] : undefined);
  process.exit(process.exitCode ?? 0);
}
let cli;
try { cli = await import("../src/cli.ts"); }
catch (error) {
  if (error instanceof Error && error.code === "VMEM_HOST_API_INCOMPATIBLE") console.error(`vmem: ${error.message}`);
  else console.error(error);
  process.exit(1);
}
const { main, mainAsync, reportError, runMcp } = cli;
const { textOptions, takeColorFlag } = await import("../src/text-output.ts");
const argv = process.argv.slice(2);
// `--color=` may stand anywhere, so the dispatch looks at the words without it; main/mainAsync take it off again.
let words;
try { const taken = takeColorFlag(argv); textOptions(taken.color); words = taken.args; }
catch (error) { process.exit(reportError(error, argv)); }
if (words[0] === "mcp" && !["--help", "-h"].includes(words.at(-1))) {
  try { await runMcp(words.slice(1)); }
  catch (error) {
    if (words.length === 1) { console.error(`vmem mcp: ${error instanceof Error ? error.message : "failed"}`); process.exitCode = 1; }
    else process.exitCode = reportError(error, argv);
  }
} else if (words[0] === "promote-from-amem" || words[0] === "skills" || (words[0] === "evidence" && words.includes("--cross-store"))) process.exitCode = await mainAsync(argv);
else process.exitCode = main(argv);
