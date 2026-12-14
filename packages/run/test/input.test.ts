import { describe, expect, it } from "vitest";
import { decodeAppEnvironment } from "../src/input.js";
import { configFromEnv } from "../src/server.js";

const encoded = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64");

describe("deployment environment input", () => {
  it("distinguishes absent environment from an explicit empty replacement", () => {
    expect(decodeAppEnvironment(undefined)).toBeUndefined();
    expect(decodeAppEnvironment(encoded({}))).toEqual({});
    expect(decodeAppEnvironment(encoded({ TITLE: "Grüße" }))).toEqual({ TITLE: "Grüße" });
  });
  it.each(["bad-base64", encoded(null), encoded([]), encoded({ A: 1 }), encoded({ "BAD NAME": "fixture" }), encoded({ PORT: "8080" }), encoded({ HOME: "/data" }), encoded({ A: "x\0y" }), encoded({ A: "ü".repeat(2047) }), encoded(Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`K${i}`, "fixture"])))])("rejects the entire invalid header without disclosing values", (header) => {
    let caught: unknown; try { decodeAppEnvironment(header); } catch (error) { caught = error; }
    expect(caught).toMatchObject({ statusCode: 400 });
    expect(String(caught)).not.toContain("fixture");
  });
});

describe("operator config fails before startup", () => {
  it.each([
    { OPENPOUCH_RUN_MAX_BYTES: "NaN" }, { OPENPOUCH_RUN_MAX_BYTES: "" }, { OPENPOUCH_RUN_MAX_BYTES: "Infinity" },
    { OPENPOUCH_RUN_PORT: "70000" }, { OPENPOUCH_RUN_PORT_MIN: "21000", OPENPOUCH_RUN_PORT_MAX: "20000" },
    { OPENPOUCH_RUN_MAX_RUNNING: "-1" }, { OPENPOUCH_RUN_HEALTH_TIMEOUT_MS: "0" }, { OPENPOUCH_RUN_CPUS: "bad" },
    { OPENPOUCH_RUN_INACTIVITY_DAYS: "7", OPENPOUCH_RUN_INACTIVITY_WARN_DAYS: "7" },
    { OPENPOUCH_RUN_BILLING_SIG_TOLERANCE_MS: "NaN" }, { OPENPOUCH_RUN_PUBLIC_BASE: "https://user:fictional-password@example.com" },
    { OPENPOUCH_TIERS_JSON: "{fictional-secret" }, { OPENPOUCH_RUN_BASE_DOMAIN: "test.invalid/escape" },
  ])("rejects invalid config without echoing values", (env) => {
    expect(() => configFromEnv(env)).toThrow(/invalid/);
    try { configFromEnv(env); } catch (error) { expect(String(error)).not.toContain("fictional"); }
  });
});
