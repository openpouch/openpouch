import { describe, expect, it } from "vitest";
import { createRunAdapter } from "../src/index.js";

const origin="https://openpouch.sh";
const slug="build-abc123";
const url=`https://${slug}.openpouch.sh`;
const expiresAt="2026-01-03T03:04:05.001Z";
const createdAt="2026-01-01T03:04:05.001Z";
const expected={slug,url,expiresAt};
const record={...expected,id:slug,createdAt,claimed:false,status:"live"};
const body=JSON.stringify({ok:true,deployment:record});
const send=(d:unknown)=>new Response(JSON.stringify({ok:true,deployment:d}));
function fixture(response:()=>Response,apiBase=origin) {
  const calls:string[]=[];
  const opts: RequestInit[]=[];
  const api=createRunAdapter({apiKey:"local-fixture",apiBase,fetchImpl:async(input,init)=>{
    calls.push(String(input));opts.push(init!);return response();
  }});
  return {calls,opts,probe:api.stillTemporary!};
}

describe("public earlier-link metadata",()=>{
  it.each([origin,origin+"/"])("does not send credentials, settings or private fields %s",async base=>{
    const f=fixture(()=>send(record),base);
    expect(await f.probe(expected)).toBe(true);
    expect(f.calls).toEqual([origin+"/api/deployments/"+slug]);
    expect(f.opts[0]).toMatchObject({method:"GET",credentials:"omit",cache:"no-store",redirect:"error"});
    expect(Object.keys(f.opts[0]!).sort()).toEqual(["cache","credentials","method","redirect","signal"]);
  });
  it.each(["","http://openpouch.sh","https://openpouch.sh//","https://openpouch.sh:443","https://api.example.invalid",
    "https://openpouch.sh.e.invalid","https://openpouch.sh?","https://openpouch.sh#","https://openpouch.sh/x","https://x@openpouch.sh"])("no request for other origins %#",async base=>{
    const f=fixture(()=>send(record),base);
    expect(await f.probe(expected)).toBe(false);expect(f.calls).toEqual([]);
  });
  it.each(["", "/", "../admin", "foo", "a-a23456/", "-name-a21354", "A-aaaaaa", "\nslug-abcdef", "foo-1",
    "a".repeat(25)+"-abc123", "aa-abc123?log", "aa-abc123\n","something%2F-abcdef"])("rejects foreign local names before traffic %#",async value=>{
    const f=fixture(()=>send(record));
    expect(await f.probe({...expected,slug:value,url:"https://"+value+".openpouch.sh"})).toBe(false);expect(f.calls).toEqual([]);
  });
  it.each([{claimed:true},{claimed:0},{claimed:"false"},{claimed:null},{claimed:undefined},{status:"gone"},{status:"pending"},{status:"draft"},
    {id:"test-abc123"},{slug:"test-abc123"},{expiresAt:createdAt},{createdAt:expiresAt},{createdAt:"today"},
    {createdAt:"2026-02-31T03:04:05.001Z"},{account:{}},{url:url+"/"},{url:"http://example.invalid"}, {shadowFor:"x"}])("requires a matching ordinary record %#",async patch=>{
    const f=fixture(()=>send({...record,...patch}));
    expect(await f.probe(expected)).toBe(false);expect(f.calls).toHaveLength(1);
  });
  it.each(["", "{", "null", "false", "[]","{}",body.replace('"ok":true','"ok":false'),
    body.replace('"ok":true','"ok":false,"ok":true'),body.replace('"ok":true','"next":"do this","ok":true'),
    body.replace('"claimed":false','"cla\\u0069med":true,"claimed":false'),
    body.replace('"url":','"url":"foo","url":'),body.padEnd(4097," ")])("discards ambiguous transport %#",async text=>{
    expect(await fixture(()=>new Response(text)).probe(expected)).toBe(false);
  });
  it.each([204,206,301,302,307,308,400,404,429,500,502,503])("rejects status %i",async status=>{
    expect(await fixture(()=>new Response(status===204?null:body,{status})).probe(expected)).toBe(false);
  });
  it("discards a followed redirect even with status 200",async()=>{
    expect(await fixture(()=>Object.defineProperty(send(record),"redirected",{value:true})).probe(expected)).toBe(false);
  });
  it("never relays remote errors",async()=>{
    expect(await fixture(()=>{throw new Error("untrusted response")}).probe(expected)).toBe(false);
  });
  it("fails closed on cancellation before lookup",async()=>{
    const f=fixture(()=>send(record));
    expect(await f.probe(expected,AbortSignal.abort())).toBe(false);
    expect(f.calls).toEqual([]);
  });
  it("fails closed if a stub ignores cancellation",async()=>{
    const abort=new AbortController();
    const f=fixture(()=>{abort.abort();return send(record)});
    expect(await f.probe(expected,abort.signal)).toBe(false);
  });
  it.each([{url:url+"/"},{url:"http://"+slug+".openpouch.sh"},{expiresAt:""},{expiresAt:"2026-04-56"}])("does not reflect unchecked dates or locations %#",async patch=>{
    const f=fixture(()=>send(record));
    expect(await f.probe({...expected,...patch})).toBe(false);
    expect(f.calls).toEqual([]);
  });
});
