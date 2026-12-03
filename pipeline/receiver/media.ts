import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { normalizeMediaSourceKey } from "../shared/media-key.js";
import { resolvePipelinePaths, type PipelinePaths } from "../shared/paths.js";
import { MediaMapSchema } from "../shared/schemas.js";
import type {
  MediaAssetRecord,
  MediaMap,
  RawMediaCandidate,
} from "../shared/types.js";

export const MEDIA_DOWNLOAD_CONCURRENCY = 3;
export const MEDIA_DOWNLOAD_TIMEOUT_MS = 15_000;
export const MAX_MEDIA_BYTES = 50 * 1024 * 1024;
export const WEBP_MAX_DIMENSION = 16_383;
export const DOUBAN_REFERER = "https://www.douban.com/";
export const CHROME_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export interface TranscodedImage {
  buffer: Buffer;
  ext: string;
  mime: string;
  width: number;
  height: number;
  isAnimated: boolean;
}

export interface MediaProcessStats {
  total: number;
  downloaded: number;
  deduplicated: number;
  failed: number;
}

export interface MediaProcessResult {
  stats: MediaProcessStats;
  mediaMap: MediaMap;
  resolvedKeys: Record<string, string>;
}

export interface ProcessMediaOptions {
  fetchFn?: typeof fetch;
  concurrency?: number;
  timeoutMs?: number;
  maxBytes?: number;
}

const fileMutexes = new Map<string, Promise<void>>();

export async function withFileMutex<T>(
  filePath: string,
  fn: () => Promise<T>
): Promise<T> {
  const key = path.resolve(filePath);
  const previous = fileMutexes.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  fileMutexes.set(key, tail);

  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (fileMutexes.get(key) === tail) {
      fileMutexes.delete(key);
    }
  }
}

export function formatDateInPlus08(date: Date): string {
  const shifted = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const day = String(shifted.getUTCDate()).padStart(2, "0");
  const hour = String(shifted.getUTCHours()).padStart(2, "0");
  const minute = String(shifted.getUTCMinutes()).padStart(2, "0");
  const second = String(shifted.getUTCSeconds()).padStart(2, "0");
  return `${year}-${month}-${day}T${hour}:${minute}:${second}+08:00`;
}

function emptyMediaMap(): MediaMap {
  return {
    schema_version: "1.0",
    updated_at: "",
    assets: {},
  };
}

function readMediaMapFromDisk(mediaMapFile: string): MediaMap {
  if (!fs.existsSync(mediaMapFile)) {
    return emptyMediaMap();
  }
  try {
    const raw = fs.readFileSync(mediaMapFile, "utf8");
    const parsedJson = JSON.parse(raw) as unknown;
    const parsed = MediaMapSchema.safeParse(parsedJson);
    if (parsed.success) {
      return parsed.data;
    }
  } catch {
    // Fall back to empty baseline if file is unreadable or corrupt.
  }
  return emptyMediaMap();
}

function writeFileAtomic(targetPath: string, content: Buffer | string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const base = path.basename(targetPath);
  const tmpName = `.tmp-${base}-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const tmpPath = path.join(dir, tmpName);
  try {
    fs.writeFileSync(tmpPath, content);
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  }
}

function saveMediaMapAtomic(mediaMapFile: string, mediaMap: MediaMap): MediaMap {
  const sortedAssets: Record<string, MediaAssetRecord> = {};
  for (const key of Object.keys(mediaMap.assets).sort((a, b) =>
    a.localeCompare(b)
  )) {
    const record = mediaMap.assets[key];
    if (record !== undefined) {
      sortedAssets[key] = record;
    }
  }

  const nextMap: MediaMap = MediaMapSchema.parse({
    schema_version: "1.0",
    updated_at:
      Object.keys(sortedAssets).length > 0
        ? mediaMap.updated_at || formatDateInPlus08(new Date())
        : "",
    assets: sortedAssets,
  });

  writeFileAtomic(mediaMapFile, `${JSON.stringify(nextMap, null, 2)}\n`);
  return nextMap;
}

function normalizeHttpUrl(rawUrl: string | undefined): string | null {
  if (!rawUrl) {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return null;
  }
  const candidate = trimmed.startsWith("//") ? `https:${trimmed}` : trimmed;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

async function fetchImageBuffer(
  url: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
  maxBytes: number
): Promise<Buffer> {
  const response = await fetchFn(url, {
    method: "GET",
    headers: {
      Referer: DOUBAN_REFERER,
      "User-Agent": CHROME_USER_AGENT,
    },
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status} fetching ${url}`);
  }

  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declaredLength = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      throw new Error(
        `Media response Content-Length (${declaredLength}) exceeds ${maxBytes} bytes`
      );
    }
  }

  let buffer: Buffer;
  if (response.body) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new Error(
              `Media response size exceeded ${maxBytes} bytes for ${url}`
            );
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    buffer = Buffer.concat(chunks, total);
  } else {
    const ab = await response.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw new Error(
        `Media response size (${ab.byteLength}) exceeds ${maxBytes} bytes for ${url}`
      );
    }
    buffer = Buffer.from(ab);
  }

  if (buffer.byteLength === 0) {
    throw new Error(`Empty response body fetching ${url}`);
  }

  return buffer;
}

export async function transcodeImageBuffer(
  inputBuffer: Buffer
): Promise<TranscodedImage> {
  const meta = await sharp(inputBuffer, { animated: true }).metadata();
  if (
    !meta.format ||
    meta.width === undefined ||
    meta.width <= 0 ||
    meta.height === undefined ||
    meta.height <= 0
  ) {
    throw new Error("Invalid image metadata");
  }

  const isAnimated = (meta.pages ?? 1) > 1;
  if (isAnimated) {
    if (meta.format === "gif") {
      return {
        buffer: inputBuffer,
        ext: "gif",
        mime: "image/gif",
        width: meta.width,
        height: meta.pageHeight ?? meta.height,
        isAnimated: true,
      };
    }

    if (meta.format === "webp") {
      return {
        buffer: inputBuffer,
        ext: "webp",
        mime: "image/webp",
        width: meta.width,
        height: meta.pageHeight ?? meta.height,
        isAnimated: true,
      };
    }

    let animPipeline = sharp(inputBuffer, { animated: true });
    const pageH = meta.pageHeight ?? meta.height;
    if (meta.width > WEBP_MAX_DIMENSION || pageH > WEBP_MAX_DIMENSION) {
      animPipeline = animPipeline.resize({
        width: WEBP_MAX_DIMENSION,
        height: WEBP_MAX_DIMENSION,
        fit: "inside",
        withoutEnlargement: true,
      });
    }
    const transcodedAnim = await animPipeline
      .webp({ quality: 82 })
      .toBuffer();
    const animMeta = await sharp(transcodedAnim, { animated: true }).metadata();
    return {
      buffer: transcodedAnim,
      ext: "webp",
      mime: "image/webp",
      width: animMeta.width ?? meta.width,
      height: animMeta.pageHeight ?? animMeta.height ?? meta.height,
      isAnimated: (animMeta.pages ?? 1) > 1,
    };
  }

  const needsSwap =
    meta.orientation !== undefined &&
    meta.orientation >= 5 &&
    meta.orientation <= 8;
  const orientedWidth = needsSwap ? meta.height : meta.width;
  const orientedHeight = needsSwap ? meta.width : meta.height;
  const isTall = orientedHeight / orientedWidth > 2.5;

  let pipeline = sharp(inputBuffer).rotate();
  if (isTall) {
    pipeline = pipeline.resize({
      width: 1200,
      height: WEBP_MAX_DIMENSION,
      fit: "inside",
      withoutEnlargement: true,
    });
  } else {
    pipeline = pipeline.resize({
      width: 1920,
      height: 1920,
      fit: "inside",
      withoutEnlargement: true,
    });
  }

  const { data, info } = await pipeline
    .webp({ quality: 82 })
    .toBuffer({ resolveWithObject: true });

  return {
    buffer: data,
    ext: "webp",
    mime: "image/webp",
    width: info.width,
    height: info.height,
    isAnimated: false,
  };
}

function collectCandidateKeys(
  candidate: RawMediaCandidate,
  includeFallback: boolean
): string[] {
  const rawKeys = [
    candidate.source_key ? normalizeMediaSourceKey(candidate.source_key) : "",
    candidate.source_key?.trim() ?? "",
    normalizeMediaSourceKey(candidate.url),
  ];

  if (includeFallback && candidate.fallback_url) {
    rawKeys.push(normalizeMediaSourceKey(candidate.fallback_url));
  }

  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawKeys) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    unique.push(trimmed);
  }
  return unique;
}

function mergeSourceKeys(existing: string[], incoming: string[]): string[] {
  const merged = [...existing];
  const seen = new Set(existing);
  for (const key of incoming) {
    if (key && !seen.has(key)) {
      seen.add(key);
      merged.push(key);
    }
  }
  return merged;
}

export async function processMediaCandidates(
  candidates: RawMediaCandidate[],
  paths?: Partial<PipelinePaths>,
  options: ProcessMediaOptions = {}
): Promise<MediaProcessResult> {
  const resolved = resolvePipelinePaths(paths);
  const fetchFn = options.fetchFn ?? fetch;
  const concurrency = Math.max(
    1,
    options.concurrency ?? MEDIA_DOWNLOAD_CONCURRENCY
  );
  const timeoutMs = options.timeoutMs ?? MEDIA_DOWNLOAD_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? MAX_MEDIA_BYTES;

  fs.mkdirSync(resolved.mediaDir, { recursive: true });
  fs.mkdirSync(resolved.manifestDir, { recursive: true });

  let latestMediaMap = await withFileMutex(resolved.mediaMapFile, async () => {
    if (!fs.existsSync(resolved.mediaMapFile)) {
      return saveMediaMapAtomic(resolved.mediaMapFile, emptyMediaMap());
    }
    const existing = readMediaMapFromDisk(resolved.mediaMapFile);
    return existing;
  });

  if (candidates.length === 0) {
    return {
      stats: { total: 0, downloaded: 0, deduplicated: 0, failed: 0 },
      mediaMap: latestMediaMap,
      resolvedKeys: {},
    };
  }

  type Outcome =
    | { status: "downloaded" | "deduplicated"; mediaId: string; assetKey: string }
    | { status: "failed"; mediaId: string };

  const outcomes: Outcome[] = new Array<Outcome>(candidates.length);
  let nextIndex = 0;

  const processOne = async (candidate: RawMediaCandidate): Promise<Outcome> => {
    const primaryUrl = normalizeHttpUrl(candidate.url);
    const fallbackUrl = normalizeHttpUrl(candidate.fallback_url);
    const attempts: Array<{ url: string; isFallback: boolean }> = [];

    if (primaryUrl) {
      attempts.push({ url: primaryUrl, isFallback: false });
    }
    if (fallbackUrl && fallbackUrl !== primaryUrl) {
      attempts.push({ url: fallbackUrl, isFallback: true });
    }

    let processed: TranscodedImage | null = null;
    let usedFallback = false;

    for (const attempt of attempts) {
      try {
        const rawBuf = await fetchImageBuffer(
          attempt.url,
          fetchFn,
          timeoutMs,
          maxBytes
        );
        processed = await transcodeImageBuffer(rawBuf);
        usedFallback = attempt.isFallback;
        break;
      } catch {
        // Try next fallback URL if available
      }
    }

    if (processed === null) {
      // Fallback to already-cached local media if a matching source_key exists on disk
      const lookupKeys = collectCandidateKeys(candidate, true);
      const cachedOutcome = await withFileMutex(
        resolved.mediaMapFile,
        async (): Promise<Outcome | null> => {
          const currentMap = readMediaMapFromDisk(resolved.mediaMapFile);
          for (const [assetKey, record] of Object.entries(currentMap.assets)) {
            const matchesKey = record.source_keys.some((k) => {
              const norm = normalizeMediaSourceKey(k);
              return lookupKeys.includes(k) || lookupKeys.includes(norm);
            });
            if (!matchesKey) {
              continue;
            }
            const diskPath = path.join(resolved.mediaDir, assetKey);
            if (!fs.existsSync(diskPath)) {
              continue;
            }
            const nowIso = formatDateInPlus08(new Date());
            const mergedKeys = mergeSourceKeys(record.source_keys, lookupKeys);
            if (mergedKeys.length !== record.source_keys.length) {
              currentMap.assets[assetKey] = {
                ...record,
                source_keys: mergedKeys,
              };
              currentMap.updated_at = nowIso;
              latestMediaMap = saveMediaMapAtomic(
                resolved.mediaMapFile,
                currentMap
              );
            } else {
              latestMediaMap = currentMap;
            }
            return {
              status: "deduplicated",
              mediaId: candidate.media_id,
              assetKey,
            };
          }
          return null;
        }
      );

      if (cachedOutcome) {
        return cachedOutcome;
      }
      return { status: "failed", mediaId: candidate.media_id };
    }

    const sha256_12 = crypto
      .createHash("sha256")
      .update(processed.buffer)
      .digest("hex")
      .slice(0, 12);
    const assetKey = `${sha256_12}.${processed.ext}`;
    const targetPath = path.join(resolved.mediaDir, assetKey);
    const keysToMerge = collectCandidateKeys(candidate, usedFallback);

    return withFileMutex(resolved.mediaMapFile, async () => {
      const existedOnDisk = fs.existsSync(targetPath);
      if (!existedOnDisk) {
        writeFileAtomic(targetPath, processed.buffer);
      }

      const currentMap = readMediaMapFromDisk(resolved.mediaMapFile);
      const existingRecord = currentMap.assets[assetKey];
      const nowIso = formatDateInPlus08(new Date());
      const mergedSourceKeys = mergeSourceKeys(
        existingRecord?.source_keys ?? [],
        keysToMerge
      );

      const nextRecord: MediaAssetRecord = {
        sha256_12,
        ext: processed.ext,
        mime: processed.mime,
        ...(processed.width > 0 ? { width: processed.width } : {}),
        ...(processed.height > 0 ? { height: processed.height } : {}),
        bytes: processed.buffer.byteLength,
        is_animated: processed.isAnimated,
        source_keys: mergedSourceKeys,
        synced_to_r2: existingRecord?.synced_to_r2 ?? false,
        first_seen_at: existingRecord?.first_seen_at ?? nowIso,
      };

      currentMap.assets[assetKey] = nextRecord;
      currentMap.updated_at = nowIso;
      latestMediaMap = saveMediaMapAtomic(resolved.mediaMapFile, currentMap);

      return {
        status: existedOnDisk ? "deduplicated" : "downloaded",
        mediaId: candidate.media_id,
        assetKey,
      };
    });
  };

  const workerCount = Math.min(concurrency, candidates.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const idx = nextIndex;
      nextIndex += 1;
      const candidate = candidates[idx];
      if (candidate === undefined) {
        break;
      }
      outcomes[idx] = await processOne(candidate);
    }
  });

  await Promise.all(workers);

  const stats: MediaProcessStats = {
    total: candidates.length,
    downloaded: 0,
    deduplicated: 0,
    failed: 0,
  };
  const resolvedKeys: Record<string, string> = {};

  for (const outcome of outcomes) {
    if (!outcome || outcome.status === "failed") {
      stats.failed += 1;
    } else if (outcome.status === "downloaded") {
      stats.downloaded += 1;
      resolvedKeys[outcome.mediaId] = outcome.assetKey;
    } else {
      stats.deduplicated += 1;
      resolvedKeys[outcome.mediaId] = outcome.assetKey;
    }
  }

  return {
    stats,
    mediaMap: latestMediaMap,
    resolvedKeys,
  };
}
