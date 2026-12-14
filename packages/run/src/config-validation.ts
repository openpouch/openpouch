import { isAbsolute } from "node:path";
import type { RunConfig } from "./server.js";

/** Invalid operator values abort before opening or migrating instance state. */
export function validateRunConfig(config: RunConfig): void {
  const fail = (name: string): never => { throw new Error(`invalid run-d configuration: ${name}`); };
  const integer = (name: string, n: number, min = 0, max = Number.MAX_SAFE_INTEGER) => {
    if (!Number.isSafeInteger(n) || n < min || n > max) fail(name);
  };
  const origin = (name: string, value: string) => {
    try {
      const u = new URL(value);
      if (!["http:", "https:"].includes(u.protocol) || u.username || u.password || u.search || u.hash || u.pathname !== "/") fail(name);
    } catch { fail(name); }
  };
  if (!isAbsolute(config.dataDir)) fail("dataDir must be absolute");
  if (config.baseDomain.length > 253 || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(config.baseDomain) || config.baseDomain.split(".").some((s) => !s || s.length > 63 || s.startsWith("-") || s.endsWith("-"))) fail("baseDomain");
  origin("publicBase", config.publicBase); origin("accounts.publicBase", config.accounts.publicBase);
  integer("port", config.port, 1, 65535);
  integer("minFreeBytes", config.minFreeBytes);
  for (const name of ["maxBytes", "maxUnpackedBytes", "ratePerHour", "ratePerDay", "maxDeployments", "maxDynamicDeployments"] as const) integer(name, config[name], name === "maxBytes" || name === "maxUnpackedBytes" ? 1 : 0);
  const d = config.dynamic;
  for (const name of ["portMin", "portMax", "containerPort"] as const) integer(`dynamic.${name}`, d[name], 1, 65535);
  if (d.portMax < d.portMin) fail("dynamic port range");
  for (const name of ["idleMs", "healthTimeoutMs", "buildTimeoutMs"] as const) integer(`dynamic.${name}`, d[name], 1, 2_147_483_647);
  integer("dynamic.maxRunningDynamic", d.maxRunningDynamic); integer("dynamic.pidsLimit", d.pidsLimit, 1);
  origin("dynamic.caddyAdmin", d.caddyAdmin);
  if (!/^[A-Za-z0-9_-]+$/.test(d.routeId)) fail("dynamic.routeId");
  for (const name of ["cpus", "buildCpus"] as const) if (!Number.isFinite(Number(d[name])) || Number(d[name]) <= 0) fail(`dynamic.${name}`);
  for (const name of ["memory", "buildMemory"] as const) if (!/^[1-9][0-9]*(?:[bkmg])?$/i.test(d[name])) fail(`dynamic.${name}`);
  integer("accounts.verifyTtlMs", config.accounts.verifyTtlMs, 1);
  integer("smtp.port", config.smtp.port, 1, 65535);
  integer("persistence.inactivityMs", config.persistence.inactivityMs, 1);
  integer("persistence.inactivityWarnLeadMs", config.persistence.inactivityWarnLeadMs, 1);
  if (config.persistence.inactivityWarnLeadMs >= config.persistence.inactivityMs) fail("inactivity warning must precede expiry");
  for (const [name, tier] of Object.entries(config.accounts.tiers)) {
    for (const field of ["deploysPerHour", "deploysPerDay", "maxLiveDeployments", "maxBytes", "maxDynamic", "volumeMaxBytes", "maxAlwaysOn"] as const) integer(`tiers.${name}.${field}`, tier[field]);
  }
  const billing = config.billing;
  if (typeof billing.checkoutPaused !== "boolean") fail("billing.checkoutPaused");
  integer("billing.signatureToleranceMs", billing.signatureToleranceMs, 1);
  origin("billing.apiBase", billing.apiBase);
  const configuredPrices = new Map<string, string>();
  for (const [tier, id] of [...Object.entries(billing.prices), ...Object.entries(billing.founderPrices)]) {
    if (!Object.hasOwn(config.accounts.tiers, tier) || typeof id !== "string" || !id || configuredPrices.has(id) && configuredPrices.get(id) !== tier) fail("billing price-to-tier mapping");
    configuredPrices.set(id, tier);
  }
  if (billing.provider && (!billing.apiKey || !billing.webhookSecret || !Object.keys(billing.prices).length)) fail("billing credentials and prices are required when enabled");
  if (billing.gaDate && !Number.isFinite(Date.parse(billing.gaDate))) fail("billing.gaDate");
}
