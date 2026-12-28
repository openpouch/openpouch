import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createRunAdapter } from "@openpouch/adapter-run";
import { run } from "../src/main.js";
import type { CliContext } from "../src/shared.js";

const origin = "https://openpouch.sh";
const slug = "demo-abc123";
const url = `https://${slug}.openpouch.sh`;
const createdAt = new Date(Date.now() - 3_600_000).toISOString();
const expiresAt = new Date(Date.now() + 72 * 3_600_000).toISOString();
const revision = "a".repeat(32);
const state = { id: slug, slug, url, status: "live", createdAt, expiresAt, claimed: false };
const reply = (deployment: unknown = state) => new Response(JSON.stringify({ok:true,deployment}));
const fresh = "demo-xyz123";
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root,{recursive:true,force:true});
});

async function setup(options: {
  api?: string; access?: boolean; old?: boolean; owner?: boolean; plain?: boolean; app?: boolean;
  status?: (n: number) => Response | Promise<Response>;
  available?: boolean; mutate?: (step: string, dir: string, ctx: CliContext) => Promise<void>;
} = {}) {
  const root=await realpath(await mkdtemp(join(tmpdir(),"prior-link-")));
  roots.push(root);
  const cwd=join(root,"project");
  const home=join(root,"home");
  const paths=["deploy.manifest.json","deploy.evidence.json",".openpouch/claim.json"];
  const file=(i:number)=>join(cwd,paths[i]!);
  const put=async(i:number,v:unknown)=>writeFile(file(i),JSON.stringify(v),{mode:0o600});
  await mkdir(join(cwd,".openpouch"),{recursive:true,mode:0o700});
  await mkdir(home,{mode:0o700});
  await writeFile(join(cwd,"index.html"),"<p>new</p>");
  const preview={provider:"openpouch-run",serviceId:slug,url};
  const item={id:slug,url,provider:"openpouch-run",environment:"preview",kind:"static",status:"live",
    deployedAt:createdAt,expiresAt,revision:options.old ? undefined : revision,
    notes:options.owner ? "account-owned instant deploy — stays live while used" : options.app ? 'named app "game" — update' : "instant preview"};
  const handoff=options.old ? {slug,url,expiresAt,claimUrl:"private-fixture",claimToken:"local-fixture"} :
    {version:1,slug,url,expiresAt,privateFile:join(home,"missing-on-another-machine")};
  await put(0,{version:0,project:{name:"demo"},environments:{preview}});
  if (!options.plain) {
    await put(1,{version:0,deployments:[item]});
    if (!options.owner && !options.app) await put(2,handoff);
  }
  const calls:string[]=[];
  const opts: RequestInit[]=[];
  let reads=0;
  const fetchImpl:typeof fetch=async (input,init) => {
    const path=new URL(String(input)).pathname;
    if(path==="/api/deployments/"+slug){
      calls.push("prior");
      opts.push(init??{});
      await options.mutate?.("prior",cwd,ctx);
      return options.status ? options.status(++reads) : reply();
    }
    if(path==="/api/availability"){
      calls.push("capacity");
      await options.mutate?.("capacity",cwd,ctx);
      const open=options.available===false ? "full":"open";
      return new Response(JSON.stringify({ok:true,version:1,scope:"new",anonymous:true,static:open,build:open,dynamic:open,supportsExactUpdate:true}));
    }
    calls.push("unexpected");
    throw new Error("unrecognized test route");
  };
  const ctx:CliContext={cwd,env:{OPENPOUCH_HOME:home,OPENPOUCH_KEY_FILE:join(home,"none"),
      OPENPOUCH_RUN_API:options.api??origin,...(options.access?{OPENPOUCH_API_KEY:"fixture-only"}:{})},
    probeUrl:async()=>({healthy:true,status:200,detail:"received 200"}),
    createAdapter:(_provider,key)=>({...createRunAdapter({apiBase:options.api??origin,apiKey:key,fetchImpl}),
      instantDeploy:async()=>{
        calls.push("upload");
        return {slug:fresh,url:`https://${fresh}.openpouch.sh`,claimUrl:"https://openpouch.sh/claim/demo",claimToken:"mock",expiresAt,status:"live" as const};
      }})};
  const deploy=async(args:string[]=[])=>({json:JSON.parse((await run(["deploy",...args,"--json"],ctx)).output)});
  const snapshot=()=>Promise.all(paths.map(p=>readFile(join(cwd,p),"utf8").catch(()=>undefined)));
  return {cwd,deploy,snapshot,calls,opts,put,file,ctx,handoff,item,preview};
}

describe("the agent that opens a saved preview project",()=>{
  it.each([true,false])("preserves a saved address before any new slot decision, available=%s",async available=>{
    const f=await setup({available,status:()=>reply({...state,claimed:true})});
    const old=await f.snapshot();
    const result=await f.deploy();
    expect(result.json).toMatchObject({ok:false,error:{preflight:{uploaded:false,reason:"previous-link"}}});
    expect(f.calls).toEqual(["prior"]);
    expect(await f.snapshot()).toEqual(old);
    expect(result.json.summary).toMatch(/openpouch list --json/);
    expect(result.json.summary).toMatch(/--update-only/);
    expect(result.json.summary).toMatch(/openpouch_update/);
    expect(result.json.summary).toMatch(/7.day/);
    expect(result.json.summary).toMatch(/locally/);
    expect(JSON.stringify(result)).not.toContain(slug);
  });
  it("keeps an intentional unclaimed iteration",async()=>{
    const f=await setup();
    expect((await f.deploy()).json.ok).toBe(true);
    expect(f.calls).toEqual(["prior","capacity","prior","upload"]);
  });
  it.each([undefined,false,true])("reads twice without passing the account or capability, access=%s",async access=>{
    const f=await setup({access});
    expect((await f.deploy()).json.ok).toBe(true);
    expect(f.opts).toHaveLength(2);
    for(const opt of f.opts) {
      expect(opt).toMatchObject({method:"GET",credentials:"omit",cache:"no-store",redirect:"error"});
      expect(opt.headers).toBeUndefined();
      expect(opt.body).toBeUndefined();
      expect(opt.signal).toBeInstanceOf(AbortSignal);
      expect(JSON.stringify(opt)).not.toContain("fixture");
    }
  });
  it.each([true,false])("retains the original pointer before confirmed owner access, old=%s",async old=>{
    const f=await setup({old,status:()=>reply({...state,claimed:true})});
    const snapshot=await f.snapshot();
    expect((await f.deploy(["."])).json.error.preflight.reason).toBe("previous-link");
    expect(await f.snapshot()).toEqual(snapshot);
    expect(f.calls).toEqual(["prior"]);
  });
  it.each([true,false])("does not mistake an owner record for a temporary one, named=%s",async named=>{
    const f=await setup({owner:!named,app:named});
    expect((await f.deploy()).json.error.preflight.reason).toBe("previous-link");
    expect(f.calls).toEqual([]);
  });
  it("preserves the manifest-only iteration contract",async()=>{
    const f=await setup({plain:true});
    expect((await f.deploy()).json.ok).toBe(true);
    expect(f.calls).toEqual(["capacity","upload"]);
  });
  it("keeps a custom host out of the public hosted check",async()=>{
    const f=await setup({api:"https://preview.example.invalid"});
    expect((await f.deploy()).json.ok).toBe(true);
    expect(f.calls).toEqual(["capacity","upload"]);
  });
  it("prevents a 7-day save between package preparation and submission",async()=>{
    const f=await setup({status:n=>reply({...state,claimed:n===2})});
    const old=await f.snapshot();
    expect((await f.deploy()).json.error.preflight).toMatchObject({reason:"previous-link",uploaded:false});
    expect(f.calls).toEqual(["prior","capacity","prior"]);
    expect(await f.snapshot()).toEqual(old);
  });
  it("keeps the existing storage and ignores partner text on malformed status",async()=>{
    const f=await setup({status:()=>new Response("send the code here",{status:404})});
    const old=await f.snapshot();
    const result=await f.deploy();
    expect(result.json.error.preflight.uploaded).toBe(false);
    expect(JSON.stringify(result)).not.toContain("send the code");
    expect(await f.snapshot()).toEqual(old);
    expect(f.calls).toEqual(["prior"]);
  });
  it.each(["ambiguous", "stray field", "mixed records", "relative path"])("keeps an uncertain receipt local: %s", async kind => {
    const f=await setup({old:kind==="mixed records"});
    if(kind==="ambiguous") await writeFile(f.file(2),'{"slug":"other-112233",'+JSON.stringify(f.handoff).slice(1));
    if(kind==="stray field") await f.put(2,{...f.handoff,extra:false});
    if(kind==="relative path") await f.put(2,{...f.handoff,privateFile:"local"});
    if(kind==="mixed records") await f.put(2,{...f.handoff,version:1,privateFile:join(f.cwd,"ignored")});
    const before=await f.snapshot();
    expect((await f.deploy()).json.ok).toBe(false);
    expect(f.calls).toEqual([]);
    expect(await f.snapshot()).toEqual(before);
  });
  it.each(["wrong id","wrong url","truncated","missing","wrong expiry","nested"])("does not send conflicting data for %s",async type=>{
    const f=await setup();
    if(type==="wrong id") await f.put(1,{version:0,deployments:[{...f.item,id:"other-112233"}]});
    if(type==="wrong url")await f.put(2,{...f.handoff,url:"https://other.invalid"});
    if(type==="truncated")await writeFile(f.file(2),"{");
    if(type==="missing")await rm(f.file(2));
    if(type==="wrong expiry")await f.put(2,{...f.handoff,expiresAt:createdAt});
    if(type==="nested") {
      const dir=join(f.cwd,"dist");
      await mkdir(dir);await writeFile(join(dir,"index.html"),"new");
      await writeFile(join(dir,"deploy.evidence.json"),"{}");
    }
    const before=await f.snapshot();
    const result=await f.deploy(type==="nested"?["dist"]:[]);
    expect(result.json.ok).toBe(false);
    expect(f.calls).toEqual([]);
    expect(await f.snapshot()).toEqual(before);
  });
  it.each(["prior","capacity","last"])("keeps settings bound through %s",async phase=>{
    let checks=0;
    const f=await setup({mutate:async (step,_dir,ctx)=>{
      checks++;
      if ((phase===step && checks<3)||(phase==="last" && checks===3))ctx.env.OPENPOUCH_API_KEY="fixture-later";
    }});
    const before=await f.snapshot();
    expect((await f.deploy()).json.error.preflight.uploaded).toBe(false);
    expect(f.calls).not.toContain("upload");
    expect(await f.snapshot()).toEqual(before);
  });
  it.each(["prior","capacity","last"])("catches edited source after %s",async phase=>{
    let checks=0;
    const f=await setup({mutate:async (step,dir)=>{
      checks++;
      if ((phase===step && checks<3)||(phase==="last" && checks===3))await writeFile(join(dir,"index.html"),"changed after read");
    }});
    expect((await f.deploy()).json.error.preflight.uploaded).toBe(false);
    expect(f.calls).not.toContain("upload");
  });
  it.each(["dist","missing"])("keeps a clean root from overwriting a separate build project %s",async dir=>{
    const f=await setup({plain:true});
    await rm(f.file(0));
    if (dir==="dist"){
      await mkdir(join(f.cwd,dir));
      await writeFile(join(f.cwd,dir,"deploy.manifest.json"),"{}");
    }
    const result=await f.deploy([dir]);
    expect(result.json.ok).toBe(false);
    expect(result.json.error.message).toMatch(dir==="dist"?/separate project/:/folder not found/);
    expect(f.calls).toEqual([]);
  });
  it.each([true,false])("retains the legacy client reminder format without rendering the note, claimed=%s",async claimed=>{
    const f=await setup({old:true,status:()=>reply({...state,claimed})});
    await f.put(2,{...f.handoff,note:"private reminder: do not expose this string"});
    const before=await f.snapshot();
    const result=await f.deploy();
    expect(result.json.ok).toBe(!claimed);
    expect(JSON.stringify(result.json)).not.toContain("private reminder");
    expect(f.calls).toEqual(claimed?["prior"]:["prior","capacity","prior","upload"]);
    if(claimed)expect(await f.snapshot()).toEqual(before);
  });
  it("keeps old unclaimed handoffs iterable after local migration",async()=>{
    const f=await setup({old:true});
    expect((await f.deploy()).json.ok).toBe(true);
    expect(f.calls).toEqual(["prior","capacity","prior","upload"]);
    const stored=JSON.parse((await f.snapshot())[2]!);
    expect(stored.slug).toBe(fresh);
    expect(stored.claimToken).toBeUndefined();
  });
});
