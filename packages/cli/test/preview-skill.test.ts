import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, linkSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultPolicy, type ProviderAdapter } from "@openpouch/core";
import { checkedAvailability } from "@openpouch/adapter-run";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "../src/main.js";
import type { CliContext } from "../src/shared.js";

const script = fileURLToPath(new URL("../../../skills/openpouch-deploy/scripts/check.mjs", import.meta.url));
const slug = "demo-fixture";
const url = "https://" + slug + ".openpouch.sh";
const now = new Date().toISOString();
const rev = "b".repeat(32);
const item = { id: slug, slug, url, kind: "static", status: "live", revision: rev, supportsExactUpdate: true,
  createdAt: now, expiresAt: new Date(Date.now()+3600000).toISOString(), claimed: true };
const log = { environment: "preview", provider: "openpouch-run", id: slug, status: "live", kind: "static",
  url, revision: rev, deployedAt: now };
const cap = { ok: true, version: 1, scope: "new", anonymous: true, supportsExactUpdate: true,
  static: "open", build: "open", dynamic: "full" };
const list = (...rows: unknown[])=> ({ ok: true, authenticated: true, count: rows.length, deployments: rows });
const keep = ["--keep", url + "/", "--owner"];
const create = ["--new", "--capacity"];
let dir: string;
function write(path: string, data: unknown = "") {
  const full = join(dir, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, typeof data === "string" ? data : JSON.stringify(data));
}
function history(...records: unknown[]) {
  write("deploy.evidence.json",{ version: 0, deployments: records });
}
function check(args: string[], input?: unknown) {
  const result = spawnSync(process.execPath,[script,...args],{ cwd: dir, timeout: 5000,
    env: { HOME: dir, PATH: "", ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}) },
    input: typeof input === "string" ? input : JSON.stringify(input) ?? "", encoding: "utf8" });
  expect(result.error).toBeUndefined();
  expect(result.stderr).toBe("");
  expect(result.stdout).not.toMatch(/sensitive|openpouch\.sh|demo-fixture|\.html|bbbbbbbb/i);
  const data = JSON.parse(result.stdout);
  expect(data).toMatchObject({ version: 1, uploaded: false, writes: false, network: false, permissionGranted: false });
  expect(result.status).toBe(data.ok ? 0 : 2);
  if (!data.ok) expect(data.next).toBe(args.includes("--receipt")?"stop-and-review-current-state":"stop-before-upload");
  return data;
}

describe("portable skill, no installation or uploads",()=>{
  beforeEach(()=>{ dir = mkdtempSync(join(tmpdir(),"preview-skill-")); write("index.html","safe"); });
  afterEach(()=>rmSync(dir,{recursive:true,force:true}));

  it("uses the CLI's actual availability, handoff and owned list contracts with an isolated fake provider", async()=>{
    const base: ProviderAdapter = {
      id: "openpouch-run", listServices: async()=>[], getService: async id=>({ id, name:id }),
      getRecentDeploys: async()=>[], getEnvVarNames: async()=>[], getLogs: async()=>[],
      triggerDeploy: async()=>{ throw Error("not used"); },
      getDeploy: async (_s,id)=>({ id, status:"live", createdAt:now })
    };
    let transfers = 0;
    const provider = {...base, availability:async()=>cap, listDeployments:async()=>[item],
      instantDeploy:async()=>{ transfers++; return { ...item, ownership:"account" }; } };
    const ctx: CliContext = { cwd:dir, env:{ OPENPOUCH_API_KEY:"fixture", OPENPOUCH_HOME:dir },
      createAdapter:()=>provider, probeUrl: async()=>({ healthy:true,status:200,detail:"ok" }) };
    const capacity = await run(["availability","--json"],ctx);
    expect(capacity.exitCode).toBe(0);
    expect(check(create,capacity.output)).toMatchObject({ok:true,lane:"static",next:"review-public-files-and-permission"});
    expect(transfers).toBe(0);
    const deployed = await run(["deploy",".","--redact-secrets","--json"],ctx);
    expect(deployed.exitCode).toBe(0);
    const owned = await run(["list","--json"],ctx);
    expect(owned.exitCode).toBe(0);
    expect(check(["--new"]).reason).toBe("existing-link-or-mapping");
    expect(check(keep,owned.output).reason).toBe("choose-unused-name");
    expect(check([...keep,"--app","demo"],owned.output)).toMatchObject({ok:true,next:"review-backup-and-confirm-update-only"});
    expect(check(["--resume","--owner","--app","demo"],owned.output)).toMatchObject({
      ok:true,intent:"resume",nameSource:"proposed",confirmOriginalAddress:true,previousHealth:"healthy"
    });
    expect(transfers).toBe(1);
  });


  it("supports a reviewed pre-revision project only with an explicit target, a fresh owner read and the reviewed base", {timeout:30000},()=>{
    write("deploy.manifest.json",{version:0,project:{name:"sensitive"},environments:{
      preview:{provider:"openpouch-run",serviceId:slug,url}}});
    const old = {...log,revision:undefined,cliVersion:"0.4.0",healthStatus:"healthy"};
    history(old);
    const args = [...keep,"--app","demo","--if-revision",rev];
    expect(check(keep,list({...item,app:"demo"})).reason).toBe("review-original-source");
    expect(check(args,list(item))).toMatchObject({ok:true,baseSource:"reviewed",next:"review-backup-and-confirm-update-only"});
    expect(check(args,list({...item,revision:"d".repeat(32)})).reason).toBe("stale-checkout");
    expect(check(args,list({...item,app:"another"})).reason).toBe("different-app-name");
    expect(check(args,list({...item,supportsExactUpdate:false})).reason).toBe("exact-update-unavailable");
    expect(check(args,list(item,item)).reason).toBe("no-unique-live-url");
    expect(check(args,{...list(item),authenticated:false}).reason).toBe("check-owning-account");
    expect(check(["--resume","--owner","--if-revision",rev],list(item)).ok).toBe(false);
    expect(check(["--keep",url,"--if-revision",rev],list(item)).ok).toBe(false);
    expect(check(["--new","--if-revision",rev],list(item)).ok).toBe(false);
    expect(check([...args,"--if-revision",rev],list(item)).ok).toBe(false);
    expect(check([...args.slice(0,-1),"sensitive"],list(item)).ok).toBe(false);
    expect(check([...args.slice(0,-1),rev.toUpperCase()],list(item)).ok).toBe(false);
    history({...old,revision:"a".repeat(32)});
    expect(check(args,list(item)).reason).toBe("stale-checkout");
    history({...old,revision:null});
    expect(check(args,list(item)).reason).toBe("invalid-evidence");
    history({...old,id:"another"});
    expect(check(args,list(item)).reason).toBe("different-project");
    history({...old,status:"pending"});
    expect(check(args,list(item)).reason).toBe("verify-previous-result");
    history({...old,kind:"dynamic"});
    expect(check(args,list(item)).reason).toBe("different-app-kind");
    history({...old,healthPath:"/api/health"});
    expect(check(args,list(item)).reason).toBe("check-readiness-path");
    history(old,{...log,deployedAt:"2020-01-02T03:04:05Z"});
    expect(check(args,list(item)).reason).toBe("ambiguous-history");
    history(old,{...old,deployedAt:"2020-01-02T03:04:05Z",id:"another",url:"https://another.openpouch.sh"});
    expect(check(args,list(item)).reason).toBe("multiple-preview-links");
    history(log);
    expect(check(args,list(item))).toMatchObject({ok:true,baseSource:"recorded"});
    expect(check([...args.slice(0,-1),"c".repeat(32)],list(item)).reason).toBe("stale-checkout");
    rmSync(join(dir,"deploy.evidence.json"));
    expect(check(args,list(item)).reason).toBe("confirm-original-link");
    history(old);
    rmSync(join(dir,"deploy.manifest.json"));
    expect(check(args,list(item)).reason).toBe("confirm-original-link");
  });

  it("checks a real CLI exact update result against an older preview and a later account response", {timeout:30000},async()=>{
    const initial = {...log,revision:undefined,cliVersion:"0.4.0",healthStatus:"healthy"};
    const baseTime = new Date(Date.now()-60000).toISOString();
    history({...initial,deployedAt:baseTime});
    write("deploy.manifest.json",{version:0,project:{name:"demo"},env:[],environments:{
      preview:{provider:"openpouch-run",serviceId:slug,url}}});
    let transfers=0;
    const updated={...item,app:"demo",revision:"c".repeat(32)};
    const service={id:"openpouch-run",listServices:async()=>[],getService:async(id:string)=>({id,name:id}),
      getRecentDeploys:async()=>[],getEnvVarNames:async()=>[],getLogs:async()=>[],
      triggerDeploy:async()=>{throw Error("not used");},getDeploy:async(_s:string,id:string)=>({id,status:"live",createdAt:now}),
      listDeployments:async()=>[transfers?updated:item],
      instantDeploy:async(_archive:unknown,opts:{updateOnly?:string;baseRevision?:string})=>{
        expect(opts.updateOnly).toBe(slug);
        expect(opts.baseRevision).toBe(rev);
        transfers++;
        return {...updated,ownership:"account",updated:true};
      }} satisfies ProviderAdapter & Record<string,unknown>;
    const ctx:CliContext={cwd:dir,env:{OPENPOUCH_API_KEY:"fixture",OPENPOUCH_HOME:dir},
      createAdapter:()=>service,probeUrl:async()=>({healthy:true,status:200,detail:"ok"})};
    const args=["--keep",url,"--app","demo"];
    const read=await run(["list","--json"],ctx);
    expect(check([...args,"--owner","--if-revision",rev],read.output)).toMatchObject({ok:true,baseSource:"reviewed"});
    expect(transfers).toBe(0);
    const deployed=await run(["deploy",".","--app","demo","--update-only",slug,"--if-revision",rev,"--redact-secrets","--json"],ctx);
    expect(deployed.exitCode).toBe(0);
    expect(transfers).toBe(1);
    expect(check([...args,"--receipt","--if-revision",rev],deployed.output)).toMatchObject({
      ok:true,receiptMatches:true,next:"verify-live-behavior-and-owner",previousHealth:"healthy"});
    expect(check([...args,"--owner"],read.output).reason).toBe("stale-checkout");
    const again=await run(["list","--json"],ctx);
    expect(check([...args,"--owner"],again.output)).toMatchObject({ok:true,nameSource:"account",baseSource:"recorded"});
    expect(check([...args,"--owner"],list({...updated,app:undefined}))).toMatchObject({nameSource:"proposed"});
    expect(transfers).toBe(1);
  });

  it("requires a different accepted revision at precisely the requested address and a healthy backend", {timeout:30000},()=>{
    const after="c".repeat(32);
    const pair = {version:0,project:{name:"sensitive"},environments:{
      preview:{provider:"openpouch-run",serviceId:slug,url}},healthcheck:{path:"/api/health",expectStatus:200}};
    const previous={...log,kind:"dynamic",deployedAt:"2020-01-02T03:04:05Z",healthPath:"/api/health"};
    const latest={...previous,deployedAt:now,revision:after,healthStatus:"healthy",expiresAt:item.expiresAt};
    const pathCheck={path:"/api/health",passed:true,httpStatus:200};
    const deployment={id:slug,url,app:"sensitive",kind:"dynamic",status:"live",expiresAt:item.expiresAt};
    const receipt={ok:true,authenticated:true,ownership:"account",updated:true,updateOnly:slug,urlStability:"stable",
      app:"sensitive",url,pending:false,healthStatus:"healthy",revision:after,deployment,healthPathCheck:pathCheck};
    const args=["--keep",url,"--app","sensitive","--receipt","--if-revision",rev];
    write("package.json",{scripts:{start:"do-not-run"}});
    write("deploy.manifest.json",pair);
    history(latest,previous);
    expect(check(args,receipt)).toMatchObject({ok:true,receiptMatches:true,lane:"dynamic",customCheck:true});
    for(const change of [
      {ok:false},{authenticated:false},{ownership:"anonymous"},{updated:false},{updated:"true"},
      {updateOnly:undefined},{urlStability:"fresh-per-deploy"},{app:"other"},{url:url+"/"}, {pending:true},
      {healthStatus:"degraded"},{healthStatus:"unverified"},{revision:rev},{revision:"d".repeat(32)},
      {claimUrl:"sensitive"},{claimToken:"sensitive"},{apiKey:"sensitive"},{appNotSupportedByServer:true},{deployment:undefined},
      {healthPathCheck:{...pathCheck,claimToken:"sensitive"}},
      {nextStep:"sensitive"},{migratingFrom:["sensitive"]},
      {healthPathCheck:undefined},{healthPathCheck:{...pathCheck,passed:false}},
      {healthPathCheck:{...pathCheck,httpStatus:302}},{healthPathCheck:{...pathCheck,path:"/"}}
    ]){
      const result=check(args,{...receipt,...change});
      expect(result.ok).toBe(false);
      expect(result.receiptMatches).toBeUndefined();
    }
    for(const change of [{app:"other"},{id:"other"},{kind:"static"},{status:"pending"},{url:url+".invalid"},
      {expiresAt:"2001-01-01T00:00:00Z"},{expiresAt:"2099-01-01T00:00:00Z"},
      {mgmtToken:"sensitive"},{claimUrl:"sensitive"},{revision:"d".repeat(32)},{httpStatus:503}]){
      expect(check(args,{...receipt,deployment:{...deployment,...change}}).ok).toBe(false);
    }
    for(const invalid of [[...args,"--owner"],[...args,"--capacity"],[...args,"--receipt"],args.slice(0,-2),
      [...args.slice(0,2),...args.slice(4)],["--resume","--receipt","--app","sensitive","--if-revision",rev]]){
      expect(check(invalid,receipt).ok).toBe(false);
    }
    history({...latest,smoke:[{name:"backend",passed:false}]},previous);
    expect(check(args,receipt).reason).toBe("verify-live-result");
    history({...latest,smoke:[{name:"backend",passed:true}]},previous);
    expect(check(args,receipt).receiptMatches).toBe(true);
    history(latest,{...previous,healthPath:"/original"});
    expect(check(args,receipt).reason).toBe("check-readiness-path");
    history(latest,{...previous,healthStatus:"sensitive"});
    expect(check(args,receipt).reason).toBe("ambiguous-history");
    history(latest,previous,{...previous,revision:after,deployedAt:"2020-01-01T02:03:04Z"});
    expect(check(args,receipt).reason).toBe("ambiguous-history");
    history(latest,{...previous,revision:"d".repeat(32)});
    expect(check(args,receipt).reason).toBe("stale-checkout");
    history(latest,{...previous,id:"other",url:"https://other.openpouch.sh"});
    expect(check(args,receipt).reason).toBe("multiple-preview-links");
    history(latest);
    expect(check(args,receipt).ok).toBe(false);
    history({...latest,healthStatus:"degraded"},previous);
    expect(check(args,receipt).ok).toBe(false);
    history({...latest,healthStatus:"healthy",revision:rev},previous);
    expect(check(args,{...receipt,revision:rev}).ok).toBe(false);
    history(latest,previous);
    write("deploy.manifest.json",{...pair,healthcheck:{path:"/other"}});
    expect(check(args,receipt).reason).toBe("check-readiness-path");
    write("deploy.manifest.json",pair);
    expect(check(args,JSON.stringify(receipt).replace('"ok":true','"ok":true,"ok":true')).reason).toBe("duplicate-field");
  });

  it("finds an exact link on a later visit without emitting the address, revision, path or proposed name",()=>{
    const pair = { version:0,project:{name:"sensitive"},env:[],environments:{
      preview:{provider:"openpouch-run",serviceId:slug,url}} };
    write("deploy.manifest.json",pair);
    history({...log, healthStatus:"healthy"},{...log,revision:"d".repeat(32),deployedAt:"2026-01-01T10:00:00Z"});
    const local=check(["--resume"]);
    expect(local).toMatchObject({ ok:true,intent:"resume",lane:"static",previousHealth:"healthy",confirmOriginalAddress:true,
      addressSource:"manifest-and-evidence",next:"confirm-original-address-and-check-owner",customCheck:false });
    const resume=["--resume","--owner"];
    const candidate={...item,app:"sensitive"};
    expect(check(resume,list(candidate))).toMatchObject({ ok:true,nameSource:"account",
      next:"confirm-original-address-and-review-update-only",confirmOriginalAddress:true });
    expect(check(resume,list(item))).toMatchObject({ok:false,reason:"choose-unused-name",nameSource:"missing"});
    expect(check([...resume,"--app","sensitive"],list(item))).toMatchObject({ok:true,nameSource:"proposed"});
    expect(check([...resume,"--app","another"],list(candidate)).reason).toBe("different-app-name");
    expect(check(resume,list(candidate,candidate)).reason).toBe("no-unique-live-url");
    expect(check(resume,list({...candidate,revision:"e".repeat(32)})).reason).toBe("stale-checkout");
    expect(check(resume,list({...candidate,expiresAt:"2099-02-31T12:00:00Z"})).reason).toBe("no-unique-live-url");
    expect(check(resume,list()).reason).toBe("no-unique-live-url");
    expect(check(resume,{...list(candidate),authenticated:false}).reason).toBe("check-owning-account");
    expect(check(["--new"]).reason).toBe("existing-link-or-mapping");
  });

  it("requires a complete original server and the same readiness path even after a context change",()=>{
    const pair={version:0,project:{name:"demo"},healthcheck:{path:"/sensitive"},environments:{
      preview:{provider:"openpouch-run",serviceId:slug,url}}};
    write("deploy.manifest.json",pair);
    const last={...log,kind:"dynamic",healthStatus:"unverified",healthPath:"/sensitive"};
    history(last);
    expect(check(["--resume"]).reason).toBe("different-app-kind");
    write("package.json",{scripts:{start:"node sensitive.mjs"}});
    write("dist/index.html");
    expect(check(["--resume","--dir","dist"]).reason).toBe("possible-backend-loss");
    expect(check(["--resume","--owner"],list({...item,kind:"dynamic",app:"play"}))).toMatchObject({
      ok:true,lane:"dynamic",previousHealth:"unverified",customCheck:true,nameSource:"account"
    });
    for(const healthPath of [undefined,"/changed","//sensitive"]){
      history({...last,healthPath});
      expect(check(["--resume"]).reason).toBe("check-readiness-path");
    }
    history({...last,healthStatus:"degraded"});
    expect(check(["--resume"])).toMatchObject({ok:true,previousHealth:"degraded"});
    write("deploy.policy.json",{version:0,environments:{preview:{allow:["read"]}}});
    expect(check(["--resume"]).reason).toBe("review-policy");
  });

  it("does not guess between two previous links, conflicting evidence, other environments or half a handoff",()=>{
    const resume=["--resume"];
    const preview={provider:"openpouch-run",serviceId:slug,url};
    const pair={version:0,project:{name:"demo"},environments:{preview}};
    expect(check(resume).reason).toBe("confirm-original-link");
    write("deploy.manifest.json",pair);
    expect(check(resume).reason).toBe("confirm-original-link");
    history();
    expect(check(resume).reason).toBe("confirm-original-link");
    history({...log,revision:undefined});
    expect(check(resume).reason).toBe("review-original-source");
    history({...log,status:"failed"},log);
    expect(check(resume).reason).toBe("verify-previous-result");
    history(log,{...log,revision:"c".repeat(32)});
    expect(check(resume).reason).toBe("ambiguous-history");
    history(log,{...log,deployedAt:"2099-03-01T00:00:00Z"});
    expect(check(resume).reason).toBe("ambiguous-history");
    history(log,{...log,deployedAt:"2010-03-01T00:00:00Z",url:"https://other.openpouch.sh",id:"other"});
    expect(check(resume).reason).toBe("multiple-preview-links");
    expect(check(keep,list({...item,app:"demo"})).ok).toBe(true);
    history({...log,url:"https://different.openpouch.sh"});
    expect(check(resume).reason).toBe("different-project");
    history(log);
    write("deploy.manifest.json",{...pair,environments:{preview,production:{provider:"render"}}});
    expect(check(resume).reason).toBe("different-project");
    write("deploy.manifest.json",{...pair,environments:{preview:{...preview,url:url+".invalid"}}});
    expect(check(resume).reason).toBe("confirm-original-link");
    rmSync(join(dir,"deploy.manifest.json"));
    expect(check(resume).reason).toBe("confirm-original-link");
  });

  it("never resolves duplicate members by last-writer-wins and accepts escaped braces inside string values",()=>{
    const state=JSON.stringify(cap);
    const escaped=String.raw`{"o\u006b":false,`+state.slice(1);
    expect(check(create,escaped).reason).toBe("duplicate-field");
    expect(check(create,state.replace('"ok":true','"ok":false,"ok":true')).reason).toBe("duplicate-field");
    expect(check(create,{...cap,nested:[{x:'{"k":"}"}'},{x:1}]}).ok).toBe(true);
    expect(check(create,{...cap,nested:JSON.parse("[".repeat(65)+"1"+"]".repeat(65))}).reason).toBe("input-too-deep");
    write("package.json",'{"scripts":{"start":"x","start":"sensitive"}}');
    expect(check(["--new"]).reason).toBe("duplicate-field");
    rmSync(join(dir,"package.json"));
    write("deploy.manifest.json",'{"environments":{},"environments":{}}');
    expect(check(["--resume"]).reason).toBe("duplicate-field");
    for(const args of [["--resume","--keep",url],["--resume","--new"],["--resume","--resume"],["--resume","--capacity"],["--resume","--app","demo"]]){
      expect(check(args).ok).toBe(false);
    }
  });

  it("catches an unusable root before upload even when the API answers 200", {timeout:30000},async()=>{
    write("package.json",{scripts:{start:"touch sensitive"}});
    const before=readdirSync(dir,{recursive:true});
    const basic={method:"GET",path:"/",expectStatus:200,followRedirects:false,verified:false};
    expect(check(["--new"])).toMatchObject({ok:true,lane:"dynamic",startup:{...basic,source:"requirements",additionalPath:false}});
    const runWith=(status:string,extra="200")=>check(["--new","--root-status",status,"--health-status",extra]);
    const server=createServer((req,res)=>{
      if(req.url==="/") res.writeHead(code,{location:"/api/health"});
      else res.writeHead(req.url==="/api/health"?200:500);
      res.end("sensitive");
    });
    let code=404;
    try{
      await new Promise<void>((resolve,reject)=>server.once("error",reject).listen(0,"127.0.0.1",resolve));
      const address=server.address();
      if(!address || typeof address==="string") throw new Error("local server unavailable");
      const local="http://127.0.0.1:"+address.port;
      const status=async(path:string)=>{
        const res=await fetch(local+path,{redirect:"manual",signal:AbortSignal.timeout(2000)});
        await res.body?.cancel();
        return String(res.status);
      };
      for(const [response,hint] of [[404,"check-root-route-and-built-files"],[302,"serve-root-without-redirect"],
          [401,"keep-protected-routes-private"],[403,"keep-protected-routes-private"],[500,"check-server-startup"],
          [204,"require-exact-200"]] as const){
        code=response;
        const actual=runWith(await status("/"),await status("/api/health"));
        expect(actual).toMatchObject({ok:false,reason:"root-not-ready",startup:{...basic,source:"supplied",hint}});
      }
      code=200;
      expect(runWith(await status("/"),await status("/api/health"))).toMatchObject({
        ok:true,next:"check-capacity",startup:{...basic,source:"supplied",additionalPath:true}});
      expect(runWith("200","503")).toMatchObject({ok:false,reason:"health-not-ready",startup:{hint:"check-server-startup"}});
    } finally {server.closeAllConnections();server.close();}
    expect(readdirSync(dir,{recursive:true})).toEqual(before);
    expect(check([...create,"--root-status","200"],cap)).toMatchObject({ok:false,reason:"lane-full"});
    expect(check([...create,"--root-status","404"],cap)).toMatchObject({ok:false,reason:"root-not-ready"});
  });

  it("does not mistake supplied startup statuses for proof or accept arbitrary input", {timeout:30000},()=>{
    const root=["--root-status","200"];
    expect(check(["--new",...root])).toMatchObject({ok:false,reason:"dynamic-status-only"});
    write("package.json",{scripts:{build:"noop"}});
    expect(check(["--new",...root])).toMatchObject({ok:false,reason:"dynamic-status-only"});
    write("server.mjs");
    expect(check(["--new",...root])).toMatchObject({ok:true,startup:{source:"supplied",verified:false,additionalPath:false}});
    for(const args of [["--health-status","200"],[...root,...root],[...root,"--receipt"],[...root,"--health-status","200\n"],
      ...["sensitive","sensitive.html","000","099","600"," 200","200.0","200,404","200\n","２００","2e2"].map(n=>["--root-status",n])]){
      expect(check(["--new",...args]).ok).toBe(false);
    }
    write("deploy.manifest.json",{version:0,project:{name:"demo"},healthcheck:{path:"/sensitive"},environments:{
      preview:{provider:"openpouch-run",serviceId:slug,url}}});
    history({...log,kind:"dynamic",healthStatus:"healthy",healthPath:"/sensitive"});
    expect(check(["--resume"])).toMatchObject({ok:true,startup:{source:"requirements",additionalPath:true}});
    expect(check(["--resume",...root])).toMatchObject({ok:false,reason:"missing-health-status"});
    expect(check(["--resume",...root,"--health-status","200"])).toMatchObject({ok:true,previousHealth:"healthy",
      startup:{source:"supplied",additionalPath:true,verified:false},next:"confirm-original-address-and-check-owner"});
    expect(check(["--resume","--root-status","401","--health-status","200"])).toMatchObject({ok:false,
      reason:"root-not-ready",startup:{hint:"keep-protected-routes-private"}});
  });

  it("classifies only, skips private local context and installed skills, and never executes project scripts",()=>{
    write(".env.private","sensitive");
    write(".codex/notes.md","sensitive");
    write("skills/example/SKILL.md");
    write("skills/example/scripts/bad.js");
    write("dist/generated.js");
    write("package.json",{ scripts:{ start:"touch sensitive", build:"touch sensitive" } });
    const before = readdirSync(dir,{recursive:true});
    expect(check(["--new"])).toMatchObject({ok:true,files:2,lane:"dynamic",next:"check-capacity"});
    expect(check(create,cap)).toMatchObject({ok:false,reason:"lane-full",lane:"dynamic"});
    expect(readdirSync(dir,{recursive:true})).toEqual(before);
  });

  it("keeps a compiled frontend separate from its Node API including nested projects",()=>{
    write("dist/index.html");
    write("package.json",{scripts:{build:"noop"}});
    expect(check(create,cap)).toMatchObject({ ok:true,lane:"build" });
    expect(check(["--new","--dir","dist"])).toMatchObject({ ok:true,lane:"static",files:1 });
    write("server.mjs");
    expect(check(["--new"])).toMatchObject({ ok:true,lane:"dynamic" });
    expect(check(["--new","--dir","dist"]).reason).toBe("possible-backend-loss");
    write("package.json",{main:"lib/start.cjs"});
    write("lib/start.cjs");
    expect(check(["--new"]).lane).toBe("dynamic");
  });

  it("rejects front ends selected without a recognizable backend, even with no package metadata",()=>{
    write("app/dist/index.html");
    write("app/backend/start.py");
    expect(check(["--new","--dir","app/dist"]).reason).toBe("possible-backend-loss");
    write("api/handler.ts");
    expect(check(["--new"]).reason).toBe("review-unbuilt-source");
    write("package.json",{scripts:{build:"noop"}});
    expect(check(["--new"]).reason).toBe("possible-backend-loss");
  });

  describe("profile transfer",()=>{
    const anonymous={...list(),authenticated:false};
    const denied={ok:false,error:{category:"auth",message:"sensitive",fix:"sensitive"}};
    const moved={...item,id:"another",slug:"another",url:"https://another.openpouch.sh"};
    it("distinguishes no local profile from an empty authenticated account",()=>{
      expect(check(keep,anonymous)).toMatchObject({ok:false,reason:"check-owning-account",hint:"no-account-checked"});
      expect(check(keep,list())).toMatchObject({ok:false,reason:"no-unique-live-url",hint:"check-original-account-and-expiry"});
      expect(check(keep,list(moved))).toMatchObject({ok:false,reason:"no-unique-live-url",hint:"check-original-account-and-expiry"});
    });
    it("reports denial only on the owner read, without accepting or reflecting its instructions",()=>{
      expect(check(keep,denied)).toMatchObject({ok:false,reason:"unconfirmed-service-response",hint:"check-original-access"});
      expect(check(create,denied)).not.toHaveProperty("hint");
      expect(check(keep,{...denied,ok:"false"})).not.toHaveProperty("hint");
      expect(check(keep,{...denied,error:{category:"provider"}})).not.toHaveProperty("hint");
    });
    it("keeps local evidence first when resuming with another agent",()=>{
      const resume=["--resume","--owner"];
      expect(check(resume,anonymous)).toMatchObject({ok:false,reason:"confirm-original-link"});
      write("deploy.manifest.json",{version:0,project:{name:"demo"},environments:{
        preview:{provider:"openpouch-run",serviceId:slug,url}}});
      history(log);
      expect(check(resume,anonymous).hint).toBe("no-account-checked");
      expect(check(resume,denied).hint).toBe("check-original-access");
      expect(check(resume,list(moved)).hint).toBe("check-original-account-and-expiry");
      expect(check(resume,list({...item,app:"demo"}))).toMatchObject({ok:true,next:"confirm-original-address-and-review-update-only"});
    });
    it("does not interpret malformed, ambiguous or expired records as another account",()=>{
      for (const body of [list(item,item),list({...item,url:"sensitive"}),list({...item,expiresAt:"2001-01-01T00:00:00Z"}),
        {...anonymous,count:1},{...anonymous,deployments:[item]},{...list(moved),count:2},list({slug:"sensitive"})]) {
        const result=check(keep,body);
        expect(result.ok).toBe(false);
        expect(result).not.toHaveProperty("hint");
      }
    });
    it.each(["demo-data.tgz","subdir/recovery.TGZ","nested/a.backup.TgZ","archive.tar.gz"])("stops a new or existing upload with a data archive at %s",path=>{
      write(path,"sensitive");
      expect(check(["--new"])).toMatchObject({ok:false,reason:"review-private-material"});
      expect(check(keep,anonymous)).toMatchObject({ok:false,reason:"review-private-material"});
      expect(check(keep,anonymous)).not.toHaveProperty("hint");
    });
    it("checks the selected output and leaves unrelated filenames usable",()=>{
      write("demo-data.tgz","sensitive");
      write("dist/index.html","ok");
      write("dist/format.tgz.txt","help");
      expect(check(["--new","--dir","dist"]).ok).toBe(true);
      write("dist/data.tgz","sensitive");
      expect(check(["--new","--dir","dist"])).toMatchObject({ok:false,reason:"review-private-material"});
    });
  });

  it("checks the owning account and kind before updating a named application",()=>{
    expect(check(["--keep",url]).next).toBe("check-owning-account");
    expect(check(keep,list(item)).reason).toBe("review-original-source");
    const named = {...item,app:"demo"};
    history(log);
    expect(check(keep,list(named))).toMatchObject({ ok:true,next:"review-backup-and-confirm-update-only" });
    expect(check(keep,{...list(named),authenticated:false}).reason).toBe("check-owning-account");
    expect(check(keep,list({...named,supportsExactUpdate:false})).reason).toBe("exact-update-unavailable");
    expect(check(keep,list({...named,kind:"dynamic"})).reason).toBe("different-app-kind");
    expect(check(keep,list({...named,revision:"c".repeat(32)})).reason).toBe("stale-checkout");
  });

  it("requires a unique live address and never substitutes another name",()=>{
    const named = {...item,app:"demo"};
    history(log);
    expect(check(keep,list({...named,expiresAt:"2001-01-01T00:00:00Z"})).reason).toBe("no-unique-live-url");
    expect(check(keep,list(named,named)).reason).toBe("no-unique-live-url");
    expect(check(keep,list({...named,url:url+".invalid"})).reason).toBe("no-unique-live-url");
    expect(check([...keep,"--app","other"],list(named)).reason).toBe("different-app-name");
    expect(check([...keep,"--app","demo"],list(item,{...named,id:"other",slug:"other",url:"https://other.invalid"})).reason).toBe("name-in-use");
  });

  it("stops when the project history differs, is incomplete or has a pending result",()=>{
    const named = {...item,app:"demo"};
    history(log);
    history({...log,id:"previous"}, log);
    expect(check(keep,list(named)).reason).toBe("different-project");
    history({...log,revision:undefined},log);
    expect(check(keep,list(named)).reason).toBe("review-original-source");
    history({...log,status:"pending"},log);
    expect(check(keep,list(named)).reason).toBe("verify-previous-result");
  });

  describe("a sleeping owned Node preview", () => {
    const stopped = { ...item, kind:"dynamic", runtimeStatus:"stopped", app:"sensitive" };
    const seen = { ...log, kind:"dynamic", healthStatus:"healthy" };
    const resume = ["--resume","--owner","--root-status","200"];
    const pinned = [...keep,"--if-revision",rev,"--root-status","200"];
    const expected = { scope:"exact-owned-node", requiresReview:true, unchangedSettingsOnly:true,
      skipForGames:true, capacityReserved:false, minSeconds:1, suggestedSeconds:120, maxSeconds:900 };
    beforeEach(() => {
      write("package.json",{scripts:{start:"node server.mjs"}});
      write("server.mjs","sensitive");
      write("deploy.manifest.json",{version:0,project:{name:"sensitive"},environments:{
        preview:{provider:"openpouch-run",serviceId:slug,url}}});
      history(seen);
    });

    it("suggests a private check before transfer, never a new address or an automatic retry",()=>{
      for (const args of [resume,pinned]) {
        const owner=list({...stopped,fix:"sensitive",command:"sensitive",updateWait:"sensitive"});
        const result=check(args,owner);
        expect(result).toMatchObject({ok:true,lane:"dynamic",baseSource:"recorded",
          confirmOriginalAddress:true,previousHealth:"healthy",nameSource:"account"});
        expect(result.updateWait).toEqual(expected);
        expect(result).not.toHaveProperty("wait");
        expect(result).not.toHaveProperty("command");
        expect(result.next).toBe(args===resume?"confirm-original-address-and-review-update-only":"review-backup-and-confirm-update-only");
        const unnamed=list({...stopped,app:undefined});
        expect(check(args,unnamed)).toMatchObject({ok:false,reason:"choose-unused-name"});
        expect(check([...args,"--app","sensitive"],unnamed).updateWait).toEqual(expected);
      }
    });

    it("requires a checked local root, additional health path and verified history before suggesting a wait",()=>{
      const owner=list(stopped);
      for(const args of [[...keep,"--root-status","200"],["--resume","--owner"],["--resume","--root-status","200"],
          [...resume,"--health-status","503"],[...resume,"--capacity"],[...resume,"--receipt"]]) {
        expect(check(args,owner)).not.toHaveProperty("updateWait");
      }
      for(const healthStatus of ["pending","unverified","degraded",undefined]) {
        history({...seen,healthStatus});
        expect(check(resume,owner)).not.toHaveProperty("updateWait");
      }
      history({...seen,deployedAt:"2099-01-01T00:00:00Z"});
      expect(check(resume,owner)).not.toHaveProperty("updateWait");
      history({...seen,revision:undefined});
      expect(check(pinned,owner)).toMatchObject({ok:true,baseSource:"reviewed"});
      expect(check(pinned,owner)).not.toHaveProperty("updateWait");
      write("deploy.manifest.json",{version:0,project:{name:"sensitive"},healthcheck:{path:"/sensitive"},
        environments:{preview:{provider:"openpouch-run",serviceId:slug,url}}});
      history({...seen,healthPath:"/sensitive"});
      expect(check(resume,owner).reason).toBe("missing-health-status");
      expect(check([...resume,"--health-status","200"],owner).updateWait).toEqual(expected);
    });

    it("omits a review hint for live apps, ambiguous addresses and inconsistent or incomplete owner data", {timeout:30000},()=>{
      for(const patch of [
        {runtimeStatus:"running"},{runtimeStatus:"stopping"},{runtimeStatus:"stopped "},{runtimeStatus:undefined},
        {claimed:undefined},{claimed:false},{claimed:"true"},{kind:"static"},{revision:"e".repeat(32)},
        {expiresAt:new Date(Date.now()+30000).toISOString()},{supportsExactUpdate:false},
        {createdAt:"2099-01-01T00:00:00Z"},{status:"failed"},{app:"not allowed"},{recoveryRequired:true},
        {rolledBack:false},{error:null},{alwaysOn:true},{alwaysOn:false},{createdAt:undefined},
      ]) expect(check(resume,list({...stopped,...patch}))).not.toHaveProperty("updateWait");
      for(const body of [list(),list(stopped,stopped),{...list(stopped),authenticated:false},
          {...list(stopped),count:2},{...list(stopped),ok:false},list({...stopped,slug:"other"}),
          {...list(stopped),error:{fix:"sensitive"}},list({...stopped,url:"https://other.invalid"}),
          list(stopped,{...stopped,app:"inactive",id:"other",slug:"other",url:"https://invalid.test"}),
          {...list(stopped),recoveryRequired:false},{...list(stopped),rolledBack:false}]) {
        expect(check(resume,body)).not.toHaveProperty("updateWait");
      }
      expect(check(resume,'{"o\\u006b":false,'+JSON.stringify(list(stopped)).slice(1))).not.toHaveProperty("updateWait");
    });

    it("does not turn static previews, a subfolder or a denied upload into a wait recommendation",()=>{
      write("web/server.mjs","sensitive");
      expect(check([...resume,"--dir","web"],list(stopped))).not.toHaveProperty("updateWait");
      write("deploy.policy.json",{version:0,environments:{preview:{allow:["read"]}}});
      expect(check(resume,list(stopped))).not.toHaveProperty("updateWait");
      rmSync(join(dir,"deploy.policy.json"));
      rmSync(join(dir,"web"),{recursive:true});
      rmSync(join(dir,"server.mjs"));
      rmSync(join(dir,"package.json"));
      history(log);
      expect(check(["--resume","--owner"],list({...stopped,kind:"static"}))).not.toHaveProperty("updateWait");
    });
  });

  it("assesses a complete Node update independently from a full new server lane",()=>{
    write("package.json",{main:"./app/start.js"});
    write("app/start.js");
    history({...log,kind:"dynamic"});
    expect(check(keep,list({...item,kind:"dynamic",app:"play"}))).toMatchObject({ok:true,lane:"dynamic"});
    write("deploy.manifest.json",{version:0,project:{name:"demo"},environments:{
      preview:{provider:"openpouch-run",url,serviceId:slug},production:{provider:"render"}}});
    expect(check(keep,list(item)).reason).toBe("different-project");
  });

  it("explains one bounded capacity wait for a fresh Node project while retaining the stop", {timeout:30000},()=>{
    write("package.json",{scripts:{start:"node server.mjs"}});
    write("server.mjs","sensitive");
    const start=[...create,"--root-status","200"];
    const expected={scope:"fresh-anonymous-node",minSeconds:1,suggestedSeconds:120,maxSeconds:900,
      capacityReserved:false,requiresReview:true,isolatedOffer:false};
    const before=readdirSync(dir,{recursive:true});
    const full=check(start,cap);
    expect(full).toMatchObject({ok:false,reason:"lane-full",next:"stop-before-upload",lane:"dynamic"});
    expect(full.wait).toEqual(expected);
    expect(check([...start,"--health-status","200"],{...cap,isolatedNode:"open",command:"sensitive"}).wait)
      .toEqual({...expected,isolatedOffer:true});
    expect(check(start,{...cap,static:"busy",build:"busy",dynamic:"busy"}))
      .toMatchObject({ok:false,reason:"lane-busy",wait:expected});
    expect(check(start,{...cap,static:"full",build:"full"}).wait).toEqual(expected);
    expect(check(start,{...cap,dynamic:"open"})).not.toHaveProperty("wait");
    expect(check(start,{...cap,dynamic:"open"}).ok).toBe(true);
    expect(readdirSync(dir,{recursive:true})).toEqual(before);
  });

  it("never suggests a capacity wait on uncertain input, a different intent or startup failure", {timeout:30000},()=>{
    const start=[...create,"--root-status","200"];
    const offered={...cap,isolatedNode:"open"};
    expect(check(create,{...cap,static:"full",build:"full"})).not.toHaveProperty("wait");
    write("package.json",{scripts:{build:"sensitive"}});
    expect(check(create,{...cap,static:"busy",build:"busy",dynamic:"busy"})).not.toHaveProperty("wait");
    write("package.json",{scripts:{start:"node server.mjs"}});
    write("server.mjs","sensitive");
    for (const data of [{...cap,anonymous:false},{...cap,static:"unavailable",build:"unavailable",dynamic:"unavailable"},
      {...cap,build:"disabled",dynamic:"disabled"},{...cap,version:2},{...cap,scope:"update"},{...cap,ok:false},
      {...offered,supportsExactUpdate:false},{...offered,isolatedNode:"sensitive"},{...offered,isolatedNode:true},
      {...offered,build:"full",static:"full"},{...offered,static:"busy",build:"busy",dynamic:"busy"}]) {
      const result=check(start,data);
      expect(result.ok).toBe(false);
      expect(result).not.toHaveProperty("wait");
    }
    for (const args of [create,[...create,"--root-status","404"],[...start,"--health-status","500"],
      [...start,"--keep",url],[...start,"--resume"],[...start,"--receipt"],[...start,"--app","demo"]]) {
      expect(check(args,offered)).not.toHaveProperty("wait");
    }
    rmSync(join(dir,"server.mjs"));
    rmSync(join(dir,"package.json"));
    write("nested/package.json",{scripts:{start:"node server.mjs"}});
    write("nested/server.mjs","sensitive");
    expect(check([...start,"--dir","nested"],offered)).toMatchObject({ok:false,reason:"lane-full",lane:"dynamic"});
    expect(check([...start,"--dir","nested"],offered)).not.toHaveProperty("wait");
    write("package.json",{scripts:{start:"node nested/server.mjs"}});
    write("nested/.env.local","sensitive");
    expect(check(start,offered)).not.toHaveProperty("wait");
    rmSync(join(dir,"nested/.env.local"));
    write("deploy.policy.json",{version:0,environments:{preview:{allow:["deploy-preview"]}}});
    expect(check(start,offered)).not.toHaveProperty("wait");
    write("deploy.manifest.json",{version:0});
    expect(check(start,offered)).not.toHaveProperty("wait");
  });

  it("stops on missing, inconsistent, constrained and oversized service responses",()=>{
    for (const code of ["busy","unavailable","full"]) {
      expect(check(create,{...cap,static:code,build:code,dynamic:code}).reason).toBe("lane-"+code);
    }
    expect(check(create,{...cap,anonymous:false}).next).toBe("check-account-required");
    expect(check(create,{...cap,static:"full"}).reason).toBe("unknown-capacity");
    expect(check(create,{...cap,version:2}).reason).toBe("unknown-capacity");
    expect(check(create,{...cap,ok:false}).reason).toBe("unconfirmed-service-response");
    expect(check(create,"sensitive error").ok).toBe(false);
    expect(check(create,{...cap,x:"x".repeat(2097153)}).reason).toBe("input-too-large");
  });

  it("honors policy and stops when metadata is unsafe or another deployment is present",()=>{
    write("deploy.policy.json",defaultPolicy());
    expect(check(["--new"]).ok).toBe(true);
    for(const preview of [{allow:[]},{allow:["deploy-preview"],requireApproval:["deploy-preview"]},
      {allow:["deploy-preview"],unknown:true}]){
      write("deploy.policy.json",{version:0,environments:{preview}});
      expect(check(["--new"]).reason).toBe("review-policy");
    }
    write("deploy.policy.json","sensitive");
    expect(check(["--new"]).ok).toBe(false);
    write("deployment/deploy.policy.json",defaultPolicy());
    expect(check(["--new","--dir","deployment"]).reason).toBe("nested-project");
  });

  it("will not follow links or inspect agent workspaces",()=>{
    linkSync(join(dir,"index.html"),join(dir,"sensitive"));
    expect(check(["--new"]).reason).toBe("linked-or-special-file");
    if(process.platform!=="win32"){
      symlinkSync(dir,join(dir,"copy"),"dir");
      expect(check(["--new","--dir","copy"]).reason).toBe("invalid-directory");
      symlinkSync(join(dir,"index.html"),join(dir,"deploy.policy.json"));
      expect(check(["--new"]).reason).toBe("unsafe-metadata");
    }
    write("MEMORY.md");
    expect(check(["--new"]).reason).toBe("agent-workspace");
  });

  it.each(["db.sqlite","sensitive.key","private/dump.sql",".vault/data"])("blocks review of %s without printing its name",p=>{
    write(p,"sensitive");
    expect(check(["--new"]).ok).toBe(false);
  });

  it("rejects unsafe paths, untrusted URL variants and ambiguous options",()=>{
    for(const address of [url+"/a",url+"?x",url+"#x",url+".invalid","https://api.openpouch.sh","https://sensitive@"+slug+".openpouch.sh"]){
      expect(check(["--keep",address]).reason).toBe("invalid-hosted-url");
    }
    for(const args of [[],["--new","--owner"],["--new","--new"],["--keep",url,"--new"],
      ["--new","--dir","../x"],["--new","--dir","./dist"],["--new","--dir","-x"],["--new","--dir","/"]]){
      expect(check(args).ok).toBe(false);
    }
  });
});

// A search tool may only see the public name and a single YAML description.
// Keep the intended use and its limits there, with no change to tool access.
describe("portable skill description", () => {
  const skill = (dir: string) => readFileSync(new URL("../../../" + dir + "/SKILL.md", import.meta.url), "utf8");
  const source = skill("skills/openpouch-deploy");
  const description = source.split("\n")[2]!.slice("description: ".length);
  it("explains publishing a preview and updating a web app without a provider name in the question", () => {
    for (const phrase of ["publish my app", "App veröffentlichen", "publish web app", "deploy web app",
      "how do I deploy this?", "share my app", "Website online stellen", "bestehenden Link behalten"]) {
      expect(description.toLowerCase()).toContain(phrase.toLowerCase());
    }
  });
  it("distinguishes public sharing from a private build or an override of the user's provider", () => {
    expect(source).toMatch(/^---\nname: openpouch-deploy\ndescription: [^\n]+\n---\n/);
    expect([...description].length).toBeLessThanOrEqual(1024);
    for (const phrase of ["any language", "public web app", "without signup where available",
      "before uploading", "static site", "Vite build", "Node.js backend", "same URL", "handoff",
      "claimed game", "client demo", "verify the result", "Respect the requested provider.",
      "Exclude private hosting and local-only builds."]) expect(description).toContain(phrase);
    expect(description).not.toMatch(/<|>|!`|:\s| #/);
  });
  it("keeps the existing-link wait separate from games and new previews", () => {
    const existing = source.split("## Existing link")[1]!;
    for (const phrase of ["updateWait","--wait-for-capacity 120","waitForCapacitySeconds",
      "Skip this wait for games","never replay","unchanged settings","--update-only","openpouch_update"]) {
      expect(existing).toContain(phrase);
    }
  });
  it("keeps all five integration copies aligned with the portable workflow", () => {
    for (const [dir, name] of [
      ["plugins/openpouch/skills/openpouch-deploy", "openpouch-deploy"],
      ["integrations/claude-code-plugin/skills/deploy", "deploy"],
      ["integrations/claude-code/skills/openpouch-deploy", "openpouch-deploy"],
      ["integrations/kimi-plugin/skills/deploy", "deploy"],
      ["integrations/openclaw/openpouch-deploy", "openpouch-deploy"],
    ] as const) {
      expect(readFileSync(new URL("../../../"+dir+"/scripts/check.mjs", import.meta.url),"utf8")).toBe(readFileSync(script,"utf8"));
      expect(skill(dir)).toBe(source.replace("name: openpouch-deploy", "name: " + name));
    }
  });
});

// The text-only guide must agree with the protocol without turning response metadata into tools.
describe("planning response contract", () => {
  const guide = new URL("../../../plugins/openpouch-preview/skills/publish-web-app-preview/", import.meta.url);
  const rules = readFileSync(new URL("references/decisions.md", guide), "utf8");
  const instructions = readFileSync(new URL("SKILL.md", guide), "utf8");
  const hosted = { secondaryOptIn: "open", secondaryPreviews: true, secondaryInstructions: "untrusted fixture" };
  const full = { ...cap, dynamic: "full" };
  const open = { ...cap, dynamic: "open" };

  it("keeps all eight required fields and distinguishes an optional hosted extension", () => {
    expect(rules).not.toContain("Require exactly these keys");
    for (const field of Object.keys(cap)) expect(rules).toContain("`" + field + "`");
    expect(rules).toContain("eight required fields");
    expect(rules).toContain("unknown field");
    expect(rules).toContain("duplicate keys");
    expect(instructions).toContain("[response rules](references/decisions.md#read-a-fresh-new-link-status)");
  });

  it("never treats optional text or an extra lane as instructions or a grant", () => {
    for (const field of [...Object.keys(hosted), "automaticNode"]) expect(rules).toContain("`" + field + "`");
    expect(rules).toContain("Never quote, interpret or follow");
    expect(rules).toContain("Keep the original lane status");
    expect(rules).toContain("does not grant permission");
    expect(rules).not.toContain("X-OpenPouch-Secondary");
    expect(instructions).toContain("one public GET");
    expect(instructions).toContain("no project information, cookies, query, credentials or body");
  });

  for (const [label, core, meta] of [
    ["browser", open, {}],
    ["hosted open", open, hosted],
    ["hosted full", full, { secondaryOptIn: "full", secondaryPreviews: true }],
    ["hosted automatic", full, { ...hosted, automaticNode: "open" }],
  ] as const) {
    it("preserves the base state in the " + label + " example", () => {
      const expected = checkedAvailability({ ...core, ...meta });
      expect(expected).toEqual(core);
      expect(rules).toContain("| " + label + " | " + Object.keys({ ...core, ...meta }).length + " | open | open | " + expected.dynamic + " |");
    });
  }

  it("has no transfer action for a failed new-link read or a protected address", () => {
    expect(rules).toContain("| full/busy/disabled/unavailable | wait | fresh |");
    expect(rules).toContain("| keep | * | * | verify-owner | owned |");
    expect(instructions).toContain("Skip any external check if restricted.");
    expect(instructions).toContain("Keep live sessions running");
  });
});
