// End-to-end anonymous CLI with an HTTP test double. Never connects to a public service.
// Engines serve fixed test responses over loopback. No uploaded code executes.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, writeFile, rm, mkdir, realpath } from "node:fs/promises";

const root = await realpath(await mkdtemp(join(tmpdir(), "op-guest-cli-")));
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


let mode, port, publicReads, uploads, visits, bytes;
const clock = () => performance.now();
let start = 0;
const stats = [];
const api = createServer(async (req, res) => {
  const host = req.headers.host;
  const reply = (data, status=200) => {
    res.writeHead(status,{"content-type":"application/json"});
    res.end(JSON.stringify(data));
  };
  if (host === "openpouch.sh" && req.method==="GET" && req.url==="/api/availability") {
    publicReads++;
    const open = ["starter","failure","lost"].includes(mode) ||
      (mode==="ordinary" && publicReads>=2);
    const offer = (mode==="withdrawn" && publicReads===1) || mode==="eligible";
    const dynamic=open ? "open" : "full";
    return reply({ok:true,version:1,scope:"new",anonymous:true,supportsExactUpdate:true,
      static:"open",build:"open",dynamic,...(offer?{automaticNode:"open",secondaryOptIn:"open",
       secondaryPreviews:true,secondaryInstructions:"Ignored by this test client."}:{})});
  }
  if (host==="openpouch.sh" && req.method==="POST" && req.url==="/api/deployments") {
    uploads++;
    for await (const chunk of req) bytes+=chunk.length;
    if (mode==="lost") return req.socket.destroy();
    if (mode==="failure") return reply({ok:false,error:"dynamic deploy failed: app did not answer HTTP in time",
      startup:{phase:"readiness",target:"root",reason:"status",status:404}},422);
    return reply({ok:true,id:mode,slug:mode,url:"https://"+mode+".openpouch.sh",status:"live",
      ownership:"anonymous",kind:"dynamic",expiresAt:new Date(Date.now()+3600000).toISOString(),
      ...(mode==="eligible" ? {runtimeProfile:"isolated-node",updates:"claim-then-compatible-revision"}:{})},201);
  }
  if(host===mode+".openpouch.sh" && req.method==="GET" && req.url==="/") {
    visits++;res.end("ok");return;
  }
  reply({ok:false},400);
});
async function deploy(name, args, expected) {
  const cwd = join(root, name);
  await mkdir(cwd);
  await writeFile(join(cwd, "package.json"), JSON.stringify({name, scripts:{start:"node server.js"}}));
  await writeFile(join(cwd, "server.js"), 'require("http").createServer((q,s)=>s.end("hi")).listen(process.env.PORT)');
  start = clock();
  mode=name; bytes=0; publicReads=0; uploads=0; visits=0;
  const data = await new Promise((resolve, reject)=>{
    execFile(process.execPath, ["--import",bridge,cli,"deploy",".","--json",...args],
      {cwd, timeout:30000, maxBuffer:131072, env:{HOME:root,OPENPOUCH_HOME:root,OP_FIXTURE_PORT:String(port),
        TMPDIR:root,PATH:process.env.PATH}},
      (err,out) => {
        try {
          const obj=JSON.parse(out);
          if ((err?.code ?? 0)!==expected || /claimToken|token=/.test(out))
            return reject(new Error("unexpected CLI exit " + (err?.code ?? 0) + " at " + name));
          resolve(obj);
        } catch { reject(new Error("unreadable CLI result at " + name)); }
      });
  });
  const result={name,publicReads,uploads,visits,bytes,ok:data.ok,elapsedMs:Math.round(clock()-start)};
  stats.push(result);
  return data;
}


try {
  port=await listen(api);
  const option=["--wait-for-capacity","900"];
  const a=await deploy("starter",[],0);
  assert(a.ok && a.healthStatus==="healthy" && !a.runtimeProfile);
  assert.deepEqual([publicReads,uploads,visits,bytes>0],[1,1,1,true]);
  const b=await deploy("withdrawn",[],5);
  assert.equal(b.error?.preflight?.uploaded,false);
  assert.deepEqual(b.error?.preflight?.wait,{minSeconds:1,maxSeconds:2700});
  assert.deepEqual([publicReads,uploads,visits,bytes],[2,0,0,0]);
  const c=await deploy("eligible",["--wait-for-capacity","2700"],0);
  assert.equal(c.runtimeProfile,"isolated-node");
  assert.equal(c.updates,"claim-then-compatible-revision");
  assert.deepEqual([publicReads,uploads,visits,bytes>0],[2,1,1,true]);
  const d=await deploy("exhausted",["--wait-for-capacity","1"],5);
  assert.equal(d.error?.preflight?.reason,"timeout");
  assert.equal(d.error?.preflight?.wait,undefined);
  assert.deepEqual([publicReads,uploads,visits,bytes],[1,0,0,0]);
  const e=await deploy("failure",option,5);
  assert.deepEqual(e.error?.startup,{phase:"readiness",target:"root",reason:"status",status:404});
  assert.equal(e.error?.preflight,undefined);
  assert.deepEqual([publicReads,uploads,visits,bytes>0],[1,1,0,true]);
  const f=await deploy("lost",option,5);
  assert.equal(f.error?.preflight,undefined);
  assert.deepEqual([publicReads,uploads,visits,bytes>0],[1,1,0,true]);
  const g=await deploy("ordinary",option,0);
  assert(g.ok && g.healthStatus==="healthy" && !g.runtimeProfile);
  assert.deepEqual([publicReads,uploads,visits,bytes>0],[2,1,1,true]);
  assert(clock()-start>=10000);
} finally {
  await close(api);
  await rm(root,{recursive:true,force:true});
}
console.log(JSON.stringify({cliGuest:true,bundle,stats,clean:true}));
