/** Deployment header parsing must never silently drop config or echo values. */
export function decodeAppEnvironment(header: string | string[] | undefined): Record<string, string> | undefined {
  if (header === undefined) return undefined;
  const invalid = () => Object.assign(new Error("invalid deployment environment; use up to 50 string variables and 4096 UTF-8 bytes, excluding reserved names"), { statusCode: 400 });
  if (typeof header !== "string" || header.length > 8192 || !/^[A-Za-z0-9+/]+={0,2}$/.test(header)) throw invalid();
  let value: unknown;
  try {
    const decoded = Buffer.from(header, "base64");
    if (decoded.toString("base64").replace(/=+$/, "") !== header.replace(/=+$/, "")) throw invalid();
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(decoded));
  } catch { throw invalid(); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  const entries = Object.entries(value);
  let bytes = 0;
  if (entries.length > 50) throw invalid();
  for (const [key, val] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || ["PORT", "HOME", "__proto__"].includes(key) || typeof val !== "string" || val.includes("\0")) throw invalid();
    bytes += Buffer.byteLength(key) + Buffer.byteLength(val) + 2;
    if (bytes > 4096) throw invalid();
  }
  return Object.fromEntries(entries) as Record<string, string>;
}
