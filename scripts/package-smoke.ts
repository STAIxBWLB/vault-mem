import { mkdtempSync, mkdirSync, existsSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { releaseRpc } from "./release-rpc.ts";
import { version } from "../package.json";
import { SKILL_NAMES } from "../src/skills-install.ts";
function requireOk(value:unknown,message:string):asserts value {if(!value)throw new Error("package smoke: "+message);}
function command(argv:string[],cwd:string,env:NodeJS.ProcessEnv):string {
  const result=Bun.spawnSync(argv,{cwd,env,stdout:"pipe",stderr:"pipe",timeout:120000});
  requireOk(result.exitCode===0,"command failed: "+argv.slice(0,2).join(" "));return result.stdout.toString().trim();
}
/** Pack the checkout, install in a fresh consumer, then use only that installed executable/provider. */
export async function runPackageSmoke(archive = process.env.VMEM_SMOKE_TARBALL):Promise<void>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),"vmem-package-smoke-"))),repo=resolve(import.meta.dir,"..");
  const env={...process.env,PATH:dirname(process.execPath)+":"+process.env.PATH,HOME:join(root,"user"),CODEX_HOME:join(root,"codex"),AGENTHUB_HOME:join(root,"family"),VMEM_HOME:join(root,"home"),AMEM_HOME:join(root,"amem")};
  let rpc:ReturnType<typeof releaseRpc>|undefined;
  try {
    const tarball=archive ? resolve(archive) : join(root,"package.tgz"),consumer=join(root,"consumer"),vault=join(root,"vault"),notes=join(vault,"notes");
    mkdirSync(consumer);mkdirSync(notes,{recursive:true});mkdirSync(env.HOME,{recursive:true});
    if(!archive)command([process.execPath,"pm","pack","--ignore-scripts","--filename",tarball],repo,env);
    const entries=command(["tar","-tzf",tarball],repo,env).split("\n").filter(Boolean);
    requireOk(entries.every(name=>/^package\/(?:package\.json|LICENSE|README\.md|CHANGELOG\.md|vault-instructions\.md|bin\/vmem\.js|src\/(?:[a-z0-9-]+\/)*[a-z0-9-]+\.ts|src\/ui\/panel\.(?:js|css)|skills\/(?:[a-z0-9_-]+\/)*[A-Za-z0-9_-]+\.(?:md|yaml))$/.test(name)),"unexpected package contents");
    for(const required of ["package/package.json","package/bin/vmem.js","package/src/index.ts","package/src/ui/plugin.ts","package/src/ui/panel.js","package/src/ui/panel.css","package/CHANGELOG.md","package/skills/_shared/vault-adapter.md","package/skills/vault-connect/SKILL.md"])requireOk(entries.includes(required),"missing artifact "+required);
    writeFileSync(join(consumer,"package.json"),JSON.stringify({private:true,dependencies:{"@staix/vault-mem":"file:"+tarball}}));
    command([process.execPath,"install","--production","--ignore-scripts"],consumer,env);
    const installed=join(consumer,"node_modules","@staix","vault-mem"),bin=join(consumer,"node_modules",".bin","vmem");
    for(const name of entries){const relative=name.slice("package/".length);requireOk(readFileSync(join(installed,relative)).equals(readFileSync(join(repo,relative))),"installed content mismatch");}
    requireOk(command([bin,"--version"],consumer,env)===version,"version mismatch");
    const manifest=JSON.parse(command([bin,"manifest","--json"],consumer,env));
    const skills = SKILL_NAMES.map(name => `skills/${name}`);
    requireOk(JSON.stringify(manifest.skills) === JSON.stringify(skills), "manifest skill paths differ from SKILL_NAMES");
    for (const path of skills) requireOk(entries.includes(`package/${path}/SKILL.md`), `manifest skill missing from package: ${path}`);
    const block=manifest.instructionBlock;
    requireOk(block==="vault-instructions.md" && entries.includes("package/"+block),"manifest instruction block missing from package");
    const blockBytes=readFileSync(join(installed,block));
    requireOk(blockBytes.length>0 && blockBytes.length<=1024*1024,"instruction block size must be within 1 MiB");
    const instructions=new TextDecoder("utf-8",{fatal:true}).decode(blockBytes);
    requireOk(!/<!--\s*dotfiles:/.test(instructions),"instruction block contains dotfiles markers");
    const linkedSkill=join(root,"linked-skill"), adapterPath="references/vault-adapter.md";
    symlinkSync(join(installed,"skills","vault-connect"),linkedSkill,"dir");
    requireOk(readFileSync(join(linkedSkill,"SKILL.md"),"utf8").includes(adapterPath),"linked packaged skill does not name its adapter");
    const adapter=readFileSync(join(installed,"skills","_shared","vault-adapter.md"));
    requireOk(readFileSync(join(linkedSkill,adapterPath)).equals(adapter),"linked packaged skill adapter differs");
    const exported=join(root,"exported"), exportResult=JSON.parse(command([bin,"skills","export",exported,"--json"],consumer,env));
    requireOk(exportResult.actions.length===14 && exportResult.actions.every((a:{change:string})=>a.change==="install"),"installed package skill export failed");
    requireOk(existsSync(join(exported,"vault-connect","references","vault-adapter.md")),"exported skill adapter missing");
    const setup=JSON.parse(command([bin,"setup","codex","--apply","--json"],consumer,env));
    requireOk(setup.skills[0].report.actions.every((a:{change:string})=>a.change==="install"),"installed package skill setup failed");
    requireOk(existsSync(join(env.CODEX_HOME,"skills","vault-connect",".vmem-skill.json")),"installed skill marker missing");
    requireOk(readFileSync(join(env.CODEX_HOME,"skills","vault-connect",adapterPath)).equals(adapter),"installed skill adapter differs");
    command([bin,"setup","codex","--undo","--json"],consumer,env);
    requireOk(!existsSync(join(env.CODEX_HOME,"skills","vault-connect")),"installed skill undo failed");
    const help=command([bin,"--help"],consumer,env);for(const name of ["graph build","promote-from-amem","setup"])requireOk(help.includes(name),"missing help command");
    writeFileSync(join(notes,"research.md"),'---\ntype: moc\ndescription: Synthetic installation fixture.\n---\n# Research\n');
    command([bin,"vaults","add","fixture",vault,"--kind","personal","--write","mcp"],consumer,env);
    const created=JSON.parse(command([bin,"new","fixture","installed-note","--type","insight","--domain","research","--topics","research","--description","Synthetic installed package evidence.","--title","Installed Finding","--json"],consumer,env));
    requireOk(created.ok && created.applied && created.logged,"non-TTY CLI mutation failed");
    const found=JSON.parse(command([bin,"search","fixture","Installed","--json"],consumer,env));requireOk(found.some((hit:{path:string})=>hit.path==="installed-note.md"),"installed CLI search failed");
    rpc=releaseRpc([bin,"mcp"],env);await rpc.initialize();
    const tools=await rpc.request("tools/list");requireOk(tools.tools.some((t:{name:string})=>t.name==="vmem_graph_neighbors"),"installed MCP analysis missing");
    const read=await rpc.request("tools/call",{name:"vmem_read",arguments:{vault:"fixture",path:"installed-note"}});
    const body=JSON.parse(read.content[0].text);requireOk(body.sha256 && body.frontmatter.type==="insight","installed MCP read failed");
    const preview=JSON.parse((await rpc.request("tools/call",{name:"vmem_move",arguments:{vault:"fixture",from:"installed-note",to:"installed-moved"}})).content[0].text);
    requireOk(preview.preview && preview.fingerprint,"installed MCP preview failed");
    writeFileSync(join(notes,"installed-note.md"),readFileSync(join(notes,"installed-note.md"),"utf8")+"\nExternal synthetic edit.\n");
    const stale=JSON.parse((await rpc.request("tools/call",{name:"vmem_move",arguments:{vault:"fixture",from:"installed-note",to:"installed-moved",confirm:true,fingerprint:preview.fingerprint}})).content[0].text);
    requireOk(stale.ok===false && stale.issues.some((i:{code:string})=>i.code==="V09"),"installed stale fingerprint accepted");
    requireOk(existsSync(join(notes,"installed-note.md")) && !existsSync(join(notes,"installed-moved.md")),"stale refusal changed file paths");
    requireOk(readFileSync(join(notes,"installed-note.md"),"utf8").endsWith("External synthetic edit.\n"),"stale refusal lost external edit");
    await rpc.close();rpc=undefined;console.log(`package smoke: ok (${entries.length} installed files, CLI/MCP/non-TTY/stale preview)`);
  }finally{await rpc?.stop();rmSync(root,{recursive:true,force:true});}
}
if(import.meta.main)await runPackageSmoke();
