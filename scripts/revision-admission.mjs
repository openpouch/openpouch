// End-to-end CLI to HTTP controller admission test. Never connects to a public service.
// Engines serve fixed test responses over loopback. No uploaded code executes.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, writeFile, rm, mkdir, realpath } from "node:fs/promises";
import { createRunServer, configFromEnv } from "../packages/run/dist/server.js";
import { NullRouter } from "../packages/run/dist/router.js";
import { execFileSync } from "node:child_process";

const root = await realpath(await mkdtemp(join(tmpdir(), "op-update-cli-")));
const bundle = process.argv[2] === "--bundle";
const cli = fileURLToPath(new URL(bundle ? "../release/openpouch/openpouch.js" : "../packages/cli/bin/openpouch.js", import.meta.url));
const bridge = new URL("./guest-loopback.mjs", import.meta.url).href;
const listen = async (s, port = 0) => {
  s.listen(port, "127.0.0.1");
  await once(s, "listening");
  return s.address().port;
};
const close = async s => {
  if (!s?.listening) return;
  await new Promise(resolve => { s.close(resolve); s.closeAllConnections(); });
};

function engine(label) {
  const items = new Map();
  let sequence = 0;
  return {
    items, starts:0, stops:0,
    async build() { return { ok:true, logs:"" }; },
    async create(spec) {
      const id = label + '-' + ++sequence;
      const server = createServer((_,res) => { res.end(label); });
      items.set(id, {server, port:spec.hostPort});
      return id;
    },
    async start(id) { const i = items.get(id); if (!i.server.listening) { await listen(i.server, i.port); this.starts++; } },
    async stop(id) { this.stops++; await close(items.get(id)?.server); },
    async remove(id) { await this.stop(id); items.delete(id); },
    async state(id) { return !items.has(id) ? "missing" : items.get(id).server.listening ? "running" : "stopped"; },
    async logs() { return ""; },
    async dispose() { await Promise.all([...items.values()].map(i=>close(i.server))); },
  };
}


const one = engine("fixed"), cwd = join(root,"checkout"), cfg = configFromEnv({});
const app = "studio";
// This reference server predates the optional per-link read.
const sample = {exact:true, bundle, older:true};
let svc, port, mail, timer, error;
let observations = [];
const mailer = { async sendVerification(m) { mail=m; }, async sendBindConfirm(){}, async sendInactivityWarning(){} };
const read = async (path, body, headers = { "content-type":"application/json" }) => {
  const post = await fetch("http://127.0.0.1:"+port+path, {
    method:"POST", headers, body:Buffer.isBuffer(body) ? body : JSON.stringify(body), redirect:"error"
  });
  if (!post.ok) throw new Error("local request refused " + post.status + " " + path);
  return post.json();
};
try {
  await mkdir(cwd);
  await writeFile(join(cwd,"package.json"), JSON.stringify({name:"local",scripts:{start:"node server.js"}}));
  await writeFile(join(cwd,"server.js"),"console.log('first')");
  const tar = execFileSync("tar",["czf","-","./package.json","./server.js"],{cwd,env:{PATH:process.env.PATH,COPYFILE_DISABLE:"1"}});
  // Find three free ports, including one for a regular availability response.
  let startPort;
  for(let i=0;i<10 && !startPort;i++){
    const a=createServer(), b=createServer(), c=createServer();
    try {
      // Keep them outside the ephemeral range used by the API listener.
      const first=await listen(a, 23200 + 3 * Math.floor(Math.random() * 550));
      if (await listen(b, first+1) && await listen(c, first+2)) startPort=first;
    } catch { /* use another range */ } finally { await close(a); await close(b); await close(c); }
  }
  assert(startPort);
  svc=await createRunServer({...cfg,dataDir:join(root,"state"),publicBase:"https://openpouch.sh",baseDomain:"openpouch.sh",
    accounts:{...cfg.accounts,publicBase:"https://openpouch.sh"},dynamicEnabled:true,maxDynamicDeployments:3,
    dynamic:{...cfg.dynamic,portMin:startPort,portMax:startPort+2,maxRunningDynamic:1,idleMs:900000}},
    {engine:one,mailer,router:new NullRouter(),log:()=>{}});
  port=await listen(svc.server);
  await read("/api/accounts",{email:"fixture@example.invalid"});
  const link = new URL(mail.verifyUrl);
  const {key}=await read("/api/accounts/verify",{account:link.searchParams.get("account"),token:link.searchParams.get("token")});
  assert(key);
  const headers={"content-type":"application/gzip"};
  const first=await read("/api/deployments",tar,{...headers,authorization:"Bearer "+key,"x-openpouch-app":app});
  const slug=first.slug, old=svc.store.get(slug), revision=old.revision;
  await svc.orchestrator.stopContainer(old,Date.now());
  const peer=(await read("/api/deployments",tar,headers)).slug;
  const running=svc.store.get(peer), peerId=running.containerId;
  assert.equal(await one.state(peerId),"running");
  const existing=one.items.get(peerId).server;
  // This public reference server reports persistent allocation limits.
  // Reserve its sole warm place in the isolated test registry. The peer
  // is the only fixture that can release this hold.
  await svc.store.update(peer,{alwaysOn:true});
  assert.equal(svc.store.get(peer).alwaysOn,true);
  await writeFile(join(cwd,"server.js"),"console.log('revision')");
  const run = async (seconds, expected) => {
    observations=[];
    return new Promise((resolve,reject)=>{
      execFile(process.execPath,["--import",bridge,cli,"deploy",".","--json","--app",app,"--update-only",slug,"--if-revision",revision,
        "--wait-for-capacity",String(seconds)],{cwd,timeout:38000,maxBuffer:131072,env:{PATH:process.env.PATH,HOME:root,
          OPENPOUCH_HOME:root,OPENPOUCH_API_KEY:key,TMPDIR:root,OP_FIXTURE_PORT:String(port),OP_FIXTURE_EXACT:"1"}},
      (err,out)=>{
        try{
          if((err?.code??0)!==expected || out.includes(key) || /claimToken|token=/.test(out))
            return reject(new Error("unexpected result "+(err?.code??0)+" after "+observations.join(",")));
          resolve(JSON.parse(out));
        }catch{reject(new Error("invalid local result"));}
      });
    });
  };
  const beforeWait = one.stops;
  let free = false, release;
  const blocked = ["owner","check","ordinary"];
  svc.server.prependListener("request",(req,res)=>{
    const step = req.method==="GET" && req.url==="/api/deployments" ? "owner" :
      req.method==="GET" && req.url==="/api/deployments/"+slug+"/update-availability" ? "check" :
      req.method==="GET" && req.url==="/api/availability" ? "ordinary" :
      req.method==="POST" && req.url==="/api/deployments/"+slug+"/update" ? "upload" :
      req.method==="GET" && req.url==="/" && req.headers.host===slug+".openpouch.sh" ? "verify" : "other";
    observations.push(step);
    // Use this server's actual unknown route and coarse public capacity.
    if(step==="ordinary"){
      if(req.headers.authorization || req.headers.cookie ||
          req.headers["x-openpouch-app"] || req.headers["x-openpouch-base-revision"]) error=true;
    }
    if(free && step==="ordinary" && !release){
      res.once("finish",()=>{
        release = true;
        timer=setTimeout(async()=>{
          try {
            assert(existing.listening && one.stops === beforeWait);
            assert.equal(svc.store.get(slug).runtimeStatus,"stopped");
            assert.equal(svc.store.get(slug).revision,revision);
            assert.deepEqual(observations,blocked);
            assert.equal(svc.store.get(peer).alwaysOn,true);
            await svc.store.update(peer,{alwaysOn:false});
            await svc.orchestrator.stopContainer(svc.store.get(peer),Date.now());
          } catch {error=true;}
        },350);
      });
    }
  });
  const denied=await run(1,5);
  assert.deepEqual(denied.error?.preflight,{lane:"dynamic",reason:"timeout",uploaded:false});
  assert.deepEqual(observations,blocked);
  assert.equal(svc.store.get(slug).revision,revision);
  assert.equal(await one.state(peerId),"running");
  sample.protected=true;
  const start=performance.now();
  free=true;
  const updated=await run(30,0);
  assert(!error && updated.ok && updated.url===first.url && updated.revision!==revision && updated.updated);
  assert.equal(svc.store.get(slug).revision,updated.revision);
  assert.equal(svc.store.get(peer).containerId,peerId);
  assert.equal(svc.store.list().length,2);
  assert.deepEqual(observations,[...blocked,"ordinary","owner","upload","verify"]);
  sample.delayMs=Math.round(performance.now()-start);
  assert(sample.delayMs>=10000);
  sample.sequence=observations;
  sample.oneWrite=true;
  sample.sameLink=true;
}finally{
  if(timer)clearTimeout(timer);
  await close(svc?.server);
  await one.dispose();
  await rm(root,{recursive:true,force:true});
}
console.log(JSON.stringify({...sample,clean:true}));
