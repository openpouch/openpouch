#!/usr/bin/env node
// A conservative local decision aid for the hosted service. No network, writes,
// subprocesses, dependency loading from the app, or evaluation of app code.
import { constants as C } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { basename, isAbsolute, join, normalize, sep } from "node:path";
import { parseArgs } from "node:util";

class CheckFailure extends Error {}
const fail = code => { throw new CheckFailure(code); };
const reason = "unreadable-or-invalid-input";
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const plain = name => !/[\u0000-\u001f\\\ufffd]/u.test(name);
const text = s => typeof s === "string" && s.trim().length > 0;
const revision = s => typeof s === "string" && /^[a-f0-9]{32}$/.test(s);
const validApp = s => typeof s === "string" && /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(s);
let root;
const omitted = new Set((
  "node_modules .git .svn .hg .git-credentials .gitconfig .gitignore .npmrc .yarnrc .yarnrc.yml " +
  ".netrc _netrc .pypirc .ssh .aws .gnupg .kube .docker .openpouch .vercel .turbo .ds_store " +
  "agents.md claude.md gemini.md soul.md .agents .agent .claude .codex .cursor .cursorrules " +
  ".mcp.json mcp.json .vscode .idea .github .windsurf .clawhub .gemini .hermes .openclaw " +
  ".opencode .pi .skill-lock.json skills-lock.json deploy.manifest.json deploy.policy.json " +
  "deploy.evidence.json deployment.md"
).split(" "));
const ignoreAtRoot = new Set(["dist", "build", ".next", "coverage"]);
const omittedName = name => omitted.has(name) || /^\.env(?:\.|$)|^\.write-[a-f0-9]{32}$/.test(name);
const packageEntries = ["server.js", "app.js", "index.js", "main.js", "server.mjs", "index.mjs", "app.mjs"];
const reserved = new Set(["api", "www"]);
const projectState = ["deploy.manifest.json", "deploy.policy.json", "deploy.evidence.json", "deployment.md", ".openpouch"];
const output = { version: 1, uploaded: false, writes: false, network: false, permissionGranted: false };
const fileLimit = 2 * 1024 * 1024;
function check(ok, code) {
  if (!ok) fail(code);
}
// Refuse ambiguous JSON. JSON.parse alone silently keeps the last occurrence,
// even when one spelling of a duplicate member uses a Unicode escape.
function parseDocument(source) {
  const item = JSON.parse(source);
  const stack = [];
  for (const token of source.matchAll(/"(?:\\[\s\S]|[^"\\])*"\s*:?|[{}[\]]/g)) {
    const t = token[0];
    if (t === "{" || t === "[") {
      check(stack.length < 64, "input-too-deep");
      stack.push(t === "{" ? new Set() : null);
    } else if (t === "}" || t === "]") {
      stack.pop();
    } else if (t.endsWith(":")) {
      const key = JSON.parse(t.slice(0,-1));
      const keys = stack.at(-1);
      check(keys && !keys.has(key), "duplicate-field");
      keys.add(key);
    }
  }
  return item;
}
function hostedSlug(url) {
  if (!text(url) || !plain(url)) return;
  const slug = url.match(/^https:\/\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.openpouch\.sh$/)?.[1];
  return slug && !reserved.has(slug) ? slug : undefined;
}
function utc(s) {
  if (!text(s) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(s)) return false;
  const time = Date.parse(s);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0,19) === s.slice(0,19);
}
async function metadata(path) {
  try { return await lstat(path); }
  catch (error) { if (error.code === "ENOENT") return undefined; throw error; }
}
async function localJSON(path) {
  const prior = await metadata(path);
  if (!prior) return undefined;
  check(prior.isFile() && prior.nlink === 1 && prior.size <= fileLimit, "unsafe-metadata");
  const file = await open(path, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
  try {
    const stat = await file.stat();
    check(stat.dev === prior.dev && stat.ino === prior.ino && stat.size === prior.size &&
      stat.isFile() && stat.nlink === 1, "unsafe-metadata");
    const buffer = Buffer.alloc(stat.size + 1);
    let used = 0;
    while (used < buffer.length) {
      const { bytesRead } = await file.read(buffer, used, buffer.length - used, null);
      if (!bytesRead) break;
      used += bytesRead;
    }
    check(used === stat.size, "changed-metadata");
    const data = parseDocument(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, used)));
    check(object(data), reason);
    return data;
  } finally { await file.close(); }
}
async function stdinJSON(ownerRead = false) {
  check(!process.stdin.isTTY, "pipe-required");
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    check(size <= fileLimit, "input-too-large");
    chunks.push(chunk);
  }
  const value = parseDocument(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  // Optional fixed hints for failed owner checks. Never copy or act on remote text.
  if (ownerRead && object(value) && value.ok===false && object(value.error) && value.error.category==="auth") {
    output.hint="check-original-access";
  }
  check(object(value) && value.ok === true, "unconfirmed-service-response");
  return value;
}
function workspace(entries) {
  const names = new Set(entries.map(n => n.toLowerCase()));
  const has = n => names.has(n);
  return has("soul.md") || has("memory.md") ||
    ((has("user.md") || has("identity.md")) &&
      (has("memory") || has("agents.md") || has(".openclaw") || (has("user.md") && has("identity.md"))));
}
async function targetPath(dir) {
  check(!omittedName(basename(root).toLowerCase()), "private-directory");
  const entries = await readdir(root);
  check(!workspace(entries) && !entries.some(n => n.toLowerCase() === "skill.md"), "agent-workspace");
  for (const name of entries) {
    const key = name.toLowerCase();
    if (projectState.includes(key)) {
      const expected = key === "deployment.md" ? "DEPLOYMENT.md" : key;
      check(name === expected, "ambiguous-path");
      const st = await lstat(join(root, name));
      check(key === ".openpouch" ? st.isDirectory() : st.isFile() && st.nlink === 1, "unsafe-metadata");
    }
  }
  if (dir === ".") return root;
  check(text(dir) && !isAbsolute(dir) && plain(dir), "invalid-directory");
  let current = root;
  for (const piece of dir.split("/")) {
    check(piece && piece !== "." && piece !== ".." && !omittedName(piece.toLowerCase()) && !piece.startsWith(".") && !piece.startsWith("-") && !piece.includes(":"), "invalid-directory");
    const siblings = await readdir(current);
    const outer = await localJSON(join(current, "package.json"));
    const server = siblings.some(n => /^(?:api|server|backend|functions|server\.[cm]?[jt]s|app\.py|main\.py|go\.mod|Dockerfile)$/i.test(n));
    check(!server && (!outer || (!text(outer.main) && decision(outer, entry => siblings.includes(entry)) !== "dynamic")), "possible-backend-loss");
    current = join(current, piece);
    check((await metadata(current))?.isDirectory(), "invalid-directory");
    const names = await readdir(current);
    check(!workspace(names) && !names.some(n => n.toLowerCase() === "skill.md"), "agent-workspace");
    check(!names.some(n => projectState.includes(n.toLowerCase())), "nested-project");
  }
  return current;
}
function decision(pkg, hasFile) {
  if (!pkg) return "static";
  if (text(pkg.scripts?.start)) return "dynamic";
  if (text(pkg.main)) {
    const entry = normalize(pkg.main.trim());
    if (!isAbsolute(entry) && entry !== ".." && !entry.startsWith("../") && !entry.startsWith("..\\") && hasFile(entry)) return "dynamic";
  }
  if (packageEntries.some(hasFile)) return "dynamic";
  return text(pkg.scripts?.build) ? "build" : "static";
}
async function inspectTree(target) {
  const paths = new Set();
  let examined = 0, bytes = 0;
  let freshRoot = target === root;
  async function walk(prefix, depth) {
    check(depth < 48, "review-large-tree");
    const entries = await readdir(join(target, prefix));
    examined += entries.length;
    check(examined <= 20000, "review-large-tree");
    check(!workspace(entries), "agent-workspace");
    if (entries.some(n => n.toLowerCase() === "skill.md")) {
      if (/(^|\/)skills\/[^/]+$/i.test(prefix) && !prefix.startsWith(".well-known/")) return;
      fail("agent-workspace");
    }
    const names = new Set();
    for (const item of entries) {
      const key = item.toLowerCase();
      check(!names.has(key.normalize("NFC")), "ambiguous-path");
      names.add(key.normalize("NFC"));
      if (projectState.includes(key) || /^\.env(?:\.|$)/.test(key)) freshRoot = false;
      if (omittedName(key) || (!depth && ignoreAtRoot.has(key))) continue;
      check(plain(item) && (!["index.html", "package.json", ...packageEntries].includes(key) || key === item), "ambiguous-path");
      check(!key.startsWith(".") || key === ".well-known", "review-hidden-material");
      check(!/(?:^id_(?:rsa|dsa|ecdsa|ed25519)$|^credentials(?:\..*)?$|^secrets?(?:\..*)?$|\.(?:pem|pfx|p12|key|keystore|sqlite3?|db|sql|bak|dump|log|tar|tgz|gz|zip|7z|rar)$)/i.test(item),
        "review-private-material");
      const relative = prefix ? prefix + "/" + item : item;
      const st = await lstat(join(target, relative));
      if (st.isDirectory()) { await walk(relative, depth + 1); continue; }
      check(st.isFile() && st.nlink === 1, "linked-or-special-file");
      paths.add(relative.split(sep).join("/"));
      bytes += st.size;
      check(Number.isSafeInteger(bytes), "review-large-tree");
    }
  }
  await walk("", 0);
  check(paths.size, "empty-folder");
  const pkg = paths.has("package.json") ? await localJSON(join(target, "package.json")) : undefined;
  check(!paths.has("package.json") || pkg, "changed-metadata");
  const lane = decision(pkg, p => paths.has(p.split(sep).join("/")));
  output.lane = lane;
  output.files = paths.size;
  output.uncompressedBytes = bytes;
  if (lane === "build") {
    check(![...paths].some(p=>/^(?:api|server|backend|functions)\/|^(?:server\.[cm]?[jt]s|go\.mod|app\.py|main\.py)$/i.test(p)), "possible-backend-loss");
  }
  if (lane === "static") {
    check(paths.has("index.html"), "review-static-entry");
    check(!paths.has("package.json") && !paths.has("package-lock.json") &&
      ![...paths].some(p=>/^src\/|(?:^|\/)(?:server\.[cm]?js|package\.json|Dockerfile|go\.mod)$|\.(?:tsx?|jsx|vue|svelte|py|rb|php|go|rs|sh|java)$|^(?:api|server|backend|functions)\//i.test(p)), "review-unbuilt-source");
  }
  return { lane, freshRoot };
}
async function handoff(keep, slug, resume, pinned) {
  const strict = resume || pinned;
  const entries = (await readdir(root)).map(n=>n.toLowerCase());
  if (!keep && !resume && entries.some(n=>projectState.includes(n) && n!=="deploy.policy.json")) fail("existing-link-or-mapping");
  const policy = await localJSON(join(root,"deploy.policy.json"));
  check(!entries.includes("deploy.policy.json") || policy, "changed-metadata");
  if (policy !== undefined) {
    const rule = policy.environments?.preview;
    const actions = ["read","deploy-preview","deploy-production","env-write","rollback"];
    const list = a=>a===undefined || (Array.isArray(a) && a.every(x=>actions.includes(x)));
    check(Object.keys(policy).every(k=>["version","$schema","approvers","environments"].includes(k)) &&
      object(policy.environments) && Object.entries(policy.environments).every(([k,r])=>
        ["preview","production","staging"].includes(k) && object(r) &&
        Object.keys(r).every(a=>["allow","requireApproval"].includes(a)) && list(r.allow) && list(r.requireApproval)) &&
      (policy.$schema===undefined || typeof policy.$schema==="string") &&
      (policy.approvers===undefined || (Array.isArray(policy.approvers) && policy.approvers.every(a=>
        object(a) && Object.keys(a).every(k=>["name","contact"].includes(k)) && text(a.name) &&
        (a.contact===undefined || typeof a.contact==="string")))), "review-policy");
    check(policy.version === 0 && object(rule) && Array.isArray(rule.allow) && rule.allow.includes("deploy-preview") &&
      (rule.requireApproval === undefined || (Array.isArray(rule.requireApproval) && !rule.requireApproval.includes("deploy-preview"))),
      "review-policy");
  }
  if (!keep && !resume) return {};
  const manifest = await localJSON(join(root,"deploy.manifest.json"));
  check(!entries.includes("deploy.manifest.json") || manifest, "changed-metadata");
  if (resume) {
    keep=manifest?.environments?.preview?.url;
    slug=hostedSlug(keep);
    check(slug, "confirm-original-link");
  }
  if (strict) check(manifest, "confirm-original-link");
  if (manifest !== undefined) {
    const env = manifest.environments;
    check(manifest.version===0 && text(manifest.project?.name) && object(env) && Object.keys(env).length===1 && env.preview?.provider==="openpouch-run" &&
      env.preview.serviceId===slug && env.preview.url===keep, "different-project");
  }
  const evidence = await localJSON(join(root,"deploy.evidence.json"));
  check(!entries.includes("deploy.evidence.json") || evidence, "changed-metadata");
  if (!evidence) {
    check(!strict, "confirm-original-link");
    return { keep, slug };
  }
  check(evidence.version===0 && Array.isArray(evidence.deployments) &&
    evidence.deployments.every(d=>object(d) && text(d.id) && ["preview","production","staging"].includes(d.environment) &&
      ["render","vercel","openpouch-run"].includes(d.provider) && utc(d.deployedAt) &&
      ["live","failed","rolled-back","superseded","pending"].includes(d.status)), "invalid-evidence");
  const previews = evidence.deployments.filter(d => d.environment === "preview");
  const [latest, prior] = previews;
  if (!latest) {
    check(!strict, "confirm-original-link");
    return { keep, slug };
  }
  check(latest.id===slug && latest.url===keep && latest.provider==="openpouch-run", "different-project");
  check(latest.status==="live" && latest.healthStatus!=="pending", "verify-previous-result");
  check(latest.revision===undefined || revision(latest.revision), "invalid-evidence");
  if (strict) {
    check(["static","dynamic"].includes(latest.kind), "confirm-original-link");
    if (resume) check(revision(latest.revision), "review-original-source");
    // Hint at what needs review without disclosing paths or adapting commands.
    const expected=manifest.healthcheck?.path;
    if (expected!==undefined || latest.healthPath!==undefined || manifest.healthcheck!==undefined) {
      check(text(expected) && expected===latest.healthPath && expected.length<=2048 && plain(expected) &&
        (manifest.healthcheck.expectStatus===undefined || manifest.healthcheck.expectStatus===200) &&
        /^\/(?![\/\\])[^\s#\\]*$/.test(expected), "check-readiness-path");
    }
    check(latest.healthStatus===undefined || ["healthy","degraded","unverified"].includes(latest.healthStatus),
      "verify-previous-result");
    // Record order is authoritative. Never silently search farther back to
    // find a more convenient matching address or an older accepted revision.
    check(evidence.deployments.every(d=>d.environment!=="preview" ||
      Date.parse(d.deployedAt)<=Date.parse(latest.deployedAt)), "ambiguous-history");
    check(!evidence.deployments.some(d=>d!==latest && d.environment==="preview" &&
      Date.parse(d.deployedAt)===Date.parse(latest.deployedAt) &&
      (d.id!==latest.id || d.provider!==latest.provider || d.url!==latest.url || d.revision!==latest.revision)),
      "ambiguous-history");
    // Multiple preview origins in one directory can mean that an earlier
    // update already created another URL. Require an explicit decision.
    check(evidence.deployments.every(d=>d.environment!=="preview" ||
      (d.id===latest.id && d.provider===latest.provider && d.url===latest.url)), "multiple-preview-links");
    if (pinned) {
      // An older project can lack a revision. A newer entry without one
      // must never hide an already recorded base for the same project.
      const revisions=previews.filter(d=>d.revision!==undefined).map(d=>d.revision);
      check(new Set(revisions).size===revisions.length, "ambiguous-history");
      check(previews.every((d,i)=>d.kind===latest.kind &&
        (d.revision===undefined || revision(d.revision)) &&
        (d.healthStatus===undefined || ["healthy","degraded","unverified","pending"].includes(d.healthStatus)) &&
        (d.expiresAt===undefined || utc(d.expiresAt)) &&
        (i===0 || Date.parse(d.deployedAt)<Date.parse(previews[i-1].deployedAt)) &&
        (d.revision!==undefined || i===previews.length-1)), "ambiguous-history");
    }
    output.addressSource="manifest-and-evidence";
    output.previousHealth=["healthy","degraded","unverified"].includes(latest.healthStatus)?latest.healthStatus:"unknown";
    output.customCheck=!!manifest.healthcheck?.path || !!latest.healthPath;
    output.confirmOriginalAddress=true;
  }
  return { keep, slug, local:latest, prior };
}
async function keepLink(url, slug, local, list, app, lane, reviewed, atRoot) {
  if (list.authenticated===false && list.count===0 && Array.isArray(list.deployments) && !list.deployments.length) {
    output.hint="no-account-checked";
  }
  check(list.authenticated===true && Array.isArray(list.deployments) && list.count===list.deployments.length &&
    list.deployments.every(d=>object(d) && text(d.id) && text(d.slug) && text(d.url)), "check-owning-account");
  const found=list.deployments.filter(d=>d.id===slug || d.slug===slug || d.url===url);
  if (!found.length && list.deployments.every(d=>d.id===d.slug && d.slug===hostedSlug(d.url))) {
    output.hint="check-original-account-and-expiry";
  }
  const item=found[0];
  check(found.length===1 && item.id===slug && item.slug===slug && item.url===url && item.status==="live" &&
    utc(item.expiresAt) &&
    Date.parse(item.expiresAt)>Date.now(), "no-unique-live-url");
  check(item.supportsExactUpdate===true && revision(item.revision), "exact-update-unavailable");
  const kind=lane==="dynamic" ? "dynamic" : "static";
  check(item.kind===kind && (local?.kind===undefined || local.kind===kind), "different-app-kind");
  check(item.app===undefined || validApp(item.app), "check-app-name");
  if (item.app && app!==undefined) check(item.app===app,"different-app-name");
  output.nameSource=item.app?"account":app?"proposed":"missing";
  const desired=item.app ?? app;
  if (desired!==undefined) check(!list.deployments.some(d=>d!==item && d.app===desired),"name-in-use");
  if (reviewed===undefined && !local?.revision) fail("review-original-source");
  check((reviewed===undefined || reviewed===item.revision) &&
    (local?.revision===undefined || local.revision===item.revision),"stale-checkout");
  if (local?.revision!==undefined || reviewed!==undefined) output.baseSource=local?.revision===undefined?"reviewed":"recorded";
  check(desired!==undefined,"choose-unused-name");
  output.next=output.intent==="resume"?"confirm-original-address-and-review-update-only":"review-backup-and-confirm-update-only";
  // A stopped process may need a fresh slot. Its owner list is not a
  // capacity reading or a game-session signal. Only suggest a review.
  const now=Date.now();
  if (atRoot && lane==="dynamic" && output.addressSource==="manifest-and-evidence" &&
      output.previousHealth==="healthy" && output.baseSource==="recorded" &&
      output.startup?.source==="supplied" && item.runtimeStatus==="stopped" &&
      local?.kind==="dynamic" && Date.parse(local.deployedAt)<=now &&
      item.claimed===true && utc(item.createdAt) && Date.parse(item.createdAt)<=now &&
      Date.parse(item.expiresAt)>now+120_000 && list.error===undefined && item.error===undefined &&
      list.recoveryRequired===undefined && item.recoveryRequired===undefined &&
      list.rolledBack===undefined && item.rolledBack===undefined && item.alwaysOn===undefined &&
      list.deployments.every(d=>d.id===d.slug && d.slug===hostedSlug(d.url))) {
    output.updateWait={scope:"exact-owned-node",requiresReview:true,unchangedSettingsOnly:true,
      skipForGames:true,capacityReserved:false,minSeconds:1,suggestedSeconds:120,maxSeconds:900};
  }
}
// Compare an already captured exact-update result locally. Never start, retry
// or authorize a deployment here. The owner read and live test are separate.
function matchReceipt(result, url, slug, app, reviewed, local, prior) {
  check(prior && prior.status==="live" && prior.healthStatus!=="pending","missing-prior-preview");
  check(prior.revision===undefined || prior.revision===reviewed, "stale-checkout");
  check(prior.healthPath===undefined || prior.healthPath===local.healthPath, "check-readiness-path");
  check(result.authenticated===true && result.ownership==="account" && result.updated===true &&
    !Object.keys(result).some(k=>/^(?:claim|mgmt)|token|secret|password|apiKey/i.test(k)) &&
    result.updateOnly===slug && result.urlStability==="stable" && result.url===url && result.app===app &&
    !["appNotSupportedByServer","error","nextStep","migratingFrom"].some(k=>Object.hasOwn(result,k)), "unexpected-update-result");
  const live=result.deployment;
  check(object(live) && live.id===slug && live.url===url && live.app===app && live.kind===local.kind &&
    Object.keys(live).every(k=>["id","url","expiresAt","status","kind","app","framework","buildCommand",
      "startCommand","httpStatus"].includes(k)) &&
    live.status==="live" && utc(live.expiresAt) && live.expiresAt===local.expiresAt &&
    Date.parse(live.expiresAt)>Date.now(), "unexpected-update-result");
  check(revision(result.revision) && result.revision!==reviewed && result.revision===local.revision,
    "unconfirmed-new-revision");
  check(result.pending===false && local.healthStatus==="healthy" && result.healthStatus==="healthy" &&
    (live.httpStatus===undefined || live.httpStatus===200) &&
    (local.smoke===undefined || (Array.isArray(local.smoke) && local.smoke.every(s=>
      object(s) && text(s.name) && s.passed===true))), "verify-live-result");
  const extra=result.healthPathCheck;
  if (local.healthPath && local.healthPath!=="/") {
    check(object(extra) && Object.keys(extra).length===3 && extra.path===local.healthPath && extra.passed===true && extra.httpStatus===200,
      "verify-live-result");
  } else check(extra===undefined, "verify-live-result");
  output.receiptMatches=true;
  output.baseSource=prior.revision===undefined?"reviewed":"recorded";
  output.next="verify-live-behavior-and-owner";
}
// Compare only status codes the caller has already observed on an isolated
// local copy. No paths, response bodies, redirect targets or probes accepted.
function checkStartup(lane, local, v) {
  const rootStatus=v["root-status"], extra=v["health-status"];
  const supplied=rootStatus!==undefined || extra!==undefined;
  if (lane!=="dynamic") {
    check(!supplied, "dynamic-status-only");
    return;
  }
  const additionalPath=(local?.healthPath!==undefined && local.healthPath!=="/") || extra!==undefined;
  /** @type {{method:string, path:string, expectStatus:number, followRedirects:boolean,
   * additionalPath:boolean, source:string, verified:boolean, hint?:string}} */
  const startup=output.startup={method:"GET",path:"/",expectStatus:200,followRedirects:false,
    additionalPath,source:supplied?"supplied":"requirements",verified:false};
  if (!supplied) return;
  const valid=s=>typeof s==="string" && s.length===3 && /^[1-5][0-9]{2}$/.test(s);
  check(valid(rootStatus) && (extra===undefined || valid(extra)), "invalid-startup-status");
  function expectOK(code, which) {
    if (code==="200") return;
    if (code==="401" || code==="403") startup.hint="keep-protected-routes-private";
    else if (code==="404") startup.hint=which==="root"?"check-root-route-and-built-files":"check-health-route";
    else if (code.startsWith("3")) startup.hint=which==="root"?"serve-root-without-redirect":"check-health-redirect";
    else if (code.startsWith("5")) startup.hint="check-server-startup";
    else startup.hint="require-exact-200";
    fail(which+"-not-ready");
  }
  expectOK(rootStatus,"root");
  check(!additionalPath || extra!==undefined, "missing-health-status");
  if (extra!==undefined) expectOK(extra,"health");
}
async function main() {
  root = process.cwd();
  const { values: v, tokens } = parseArgs({options:{
    new:{type:"boolean"}, resume:{type:"boolean"}, keep:{type:"string"}, dir:{type:"string",default:"."}, app:{type:"string"},
    capacity:{type:"boolean"}, owner:{type:"boolean"}, receipt:{type:"boolean"}, "if-revision":{type:"string"},
    "root-status":{type:"string"}, "health-status":{type:"string"},
  },tokens:true,allowPositionals:false,strict:true});
  if (!tokens.every(t=>t.kind==="option")) return fail("choose-one-mode");
  check(tokens.length === new Set(tokens.map(t=>t.name)).size, "duplicate-option");
  const reviewed=v["if-revision"];
  check([v.new, v.resume, v.keep!==undefined].filter(Boolean).length===1 && !(v.capacity && !v.new) && !(v.owner && v.new) &&
      (v.app===undefined || ((v.owner || v.receipt) && validApp(v.app))) &&
      (!v.receipt || (!v.owner && v.app!==undefined && reviewed!==undefined &&
        v["root-status"]===undefined && v["health-status"]===undefined)) &&
      (reviewed===undefined || (v.keep!==undefined && (v.owner || v.receipt) && revision(reviewed))), "choose-one-mode");
  const explicit=v.keep?.replace(/\/$/,"");
  const explicitSlug=hostedSlug(explicit);
  if (v.keep!==undefined) check(explicitSlug, "invalid-hosted-url");
  output.intent=v.new?"new":v.resume?"resume":"keep";
  const target=await targetPath(v.dir);
  const { keep, slug, local, prior }=await handoff(explicit,explicitSlug,v.resume,reviewed!==undefined);
  const { lane, freshRoot }=await inspectTree(target);
  if (!v.receipt) checkStartup(lane,local,v);
  if (keep) {
    if (local?.kind!==undefined) check(local.kind===(lane==="dynamic"?"dynamic":"static"), "different-app-kind");
    if (v.receipt) matchReceipt(await stdinJSON(),keep,slug,v.app,reviewed,local,prior);
    else if (!v.owner) output.next=v.resume?"confirm-original-address-and-check-owner":"check-owning-account";
    else await keepLink(keep,slug,local,await stdinJSON(true),v.app,lane,reviewed,target===root);
  } else if (v.capacity) {
    const state=await stdinJSON();
    check(state.version===1 && state.scope==="new" && typeof state.anonymous==="boolean" &&
      typeof state.supportsExactUpdate==="boolean" && ["static","build","dynamic"].every(k=>["open","busy","full","disabled","unavailable"].includes(state[k])), "unknown-capacity");
    check((state.build===state.static || state.build==="disabled") &&
      (state.dynamic===state.build || (state.build==="open" && state.dynamic==="full")), "unknown-capacity");
    // A hint stays on the failed check. The trusted client must independently
    // verify the project, credentials and current offer before its first POST.
    const offered=state.isolatedNode==="open" && state.dynamic==="full" &&
      state.build==="open" && state.supportsExactUpdate===true && state.anonymous===true;
    check(state.isolatedNode===undefined || offered, "unknown-capacity");
    if (lane==="dynamic" && freshRoot && v["root-status"]==="200" && state.anonymous &&
        (state.dynamic==="full" || state.dynamic==="busy")) {
      output.wait={scope:"fresh-anonymous-node",minSeconds:1,suggestedSeconds:120,maxSeconds:900,
        capacityReserved:false,requiresReview:true,isolatedOffer:offered};
    }
    check(state[lane]==="open", "lane-"+state[lane]);
    output.next=state.anonymous?"review-public-files-and-permission":"check-account-required";
  } else output.next="check-capacity";
}
try {
  await main();
  console.log(JSON.stringify({...output,ok:true}));
} catch (e) {
  // Avoid printing untrusted input, cause text, paths, URLs, credentials or command output.
  const reasonCode=e instanceof CheckFailure?e.message:reason;
  const next=process.argv.slice(2).some(a=>a==="--receipt" || a.startsWith("--receipt="))?"stop-and-review-current-state":"stop-before-upload";
  console.log(JSON.stringify({...output,ok:false,reason:reasonCode,next}));
  process.exitCode=2;
}
