/**
 * Pure ES canonicalizer for Douban media URLs (zero Node imports so the
 * Tampermonkey userscript can embed the exact same algorithm verbatim).
 */

const EPHEMERAL_EXACT_PARAMS = new Set([
  "sa_cv",
  "sa_ct",
  "token",
  "sign",
  "sig",
  "signature",
  "expires",
  "expire",
  "exp",
  "ts",
  "timestamp",
  "auth",
  "auth_key",
  "cache",
  "cb",
  "rand",
  "t",
  "_",
]);

const EPHEMERAL_PARAM_PREFIXES = [
  "sa_",
  "_nc_",
  "utm_",
  "x-oss-",
  "x-cos-",
  "x-amz-",
];

function isEphemeralParam(key: string): boolean {
  const lower = key.toLowerCase();
  if (EPHEMERAL_EXACT_PARAMS.has(lower)) {
    return true;
  }
  for (const prefix of EPHEMERAL_PARAM_PREFIXES) {
    if (lower.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

function sortAndFormatParams(params: URLSearchParams): string {
  const kept: Array<[string, string]> = [];
  params.forEach((value, key) => {
    if (!isEphemeralParam(key)) {
      kept.push([key, value]);
    }
  });
  kept.sort((a, b) => {
    if (a[0] < b[0]) return -1;
    if (a[0] > b[0]) return 1;
    if (a[1] < b[1]) return -1;
    if (a[1] > b[1]) return 1;
    return 0;
  });
  if (kept.length === 0) {
    return "";
  }
  const clean = new URLSearchParams();
  for (const [k, v] of kept) {
    clean.append(k, v);
  }
  return clean.toString();
}

export function normalizeMediaSourceKey(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return "";
  }

  const candidate = trimmed.startsWith("//") ? `https:${trimmed}` : trimmed;

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return trimmed;
    }

    if (parsed.protocol === "http:") {
      parsed.protocol = "https:";
      if (parsed.port === "443" || parsed.port === "80") {
        parsed.port = "";
      }
    }

    parsed.hash = "";
    const sortedQuery = sortAndFormatParams(parsed.searchParams);
    parsed.search = sortedQuery ? `?${sortedQuery}` : "";
    return parsed.toString();
  } catch {
    // Fallback for relative or malformed URLs without throwing.
    const hashIdx = trimmed.indexOf("#");
    const withoutHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
    const qIdx = withoutHash.indexOf("?");
    if (qIdx < 0) {
      return withoutHash;
    }
    const base = withoutHash.slice(0, qIdx);
    const rawQuery = withoutHash.slice(qIdx + 1);
    try {
      const sortedQuery = sortAndFormatParams(new URLSearchParams(rawQuery));
      return sortedQuery ? `${base}?${sortedQuery}` : base;
    } catch {
      return withoutHash;
    }
  }
}
