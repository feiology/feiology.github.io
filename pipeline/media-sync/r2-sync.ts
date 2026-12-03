import fs from "node:fs";
import path from "node:path";
import {
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import dotenv from "dotenv";
import { resolvePipelinePaths, type PipelinePaths } from "../shared/paths.js";
import { MediaMapSchema } from "../shared/schemas.js";
import type { MediaMap } from "../shared/types.js";

export const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";
export const DEFAULT_SYNC_CONCURRENCY = 4;

export interface R2Config {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucketName: string;
  endpoint: string;
  keyPrefix: string;
}

export interface R2UploadParams {
  key: string;
  body: Buffer;
  contentType: string;
  cacheControl: string;
}

export interface R2Uploader {
  exists(key: string): Promise<boolean>;
  upload(params: R2UploadParams): Promise<void>;
}

export interface SyncFailure {
  filename: string;
  error: string;
}

export interface SyncMediaOptions {
  paths?: Partial<PipelinePaths> & { rootDir?: string };
  dryRun?: boolean;
  force?: boolean;
  concurrency?: number;
  config?: R2Config;
  uploader?: R2Uploader;
  env?: NodeJS.ProcessEnv;
  now?: Date;
}

export interface SyncMediaResult {
  dryRun: boolean;
  totalAssets: number;
  pendingCount: number;
  uploaded: number;
  skippedExisting: number;
  alreadySynced: number;
  missingLocal: number;
  failed: number;
  totalPendingBytes: number;
  uploadedBytes: number;
  failures: SyncFailure[];
  manifestUpdated: boolean;
}

function formatIsoPlus08(date: Date): string {
  const shifted = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  const yyyy = shifted.getUTCFullYear();
  const mm = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(shifted.getUTCDate()).padStart(2, "0");
  const hh = String(shifted.getUTCHours()).padStart(2, "0");
  const mi = String(shifted.getUTCMinutes()).padStart(2, "0");
  const ss = String(shifted.getUTCSeconds()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}+08:00`;
}

function loadEnvFiles(rootDir: string, env: NodeJS.ProcessEnv): void {
  const candidates = [
    path.resolve(rootDir, ".env"),
    path.resolve(process.cwd(), ".env"),
  ];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate) || !fs.existsSync(candidate)) {
      continue;
    }
    seen.add(candidate);
    dotenv.config({
      path: candidate,
      processEnv: env as Record<string, string>,
      override: false,
      quiet: true,
    });
  }
}

export function loadR2Config(
  rootDir: string,
  env: NodeJS.ProcessEnv = process.env
): R2Config {
  loadEnvFiles(rootDir, env);

  const accountId = env.R2_ACCOUNT_ID?.trim() || "";
  const accessKeyId = env.R2_ACCESS_KEY_ID?.trim() || "";
  const secretAccessKey = env.R2_SECRET_ACCESS_KEY?.trim() || "";
  const bucketName = env.R2_BUCKET_NAME?.trim() || "";
  const keyPrefix = (env.R2_KEY_PREFIX?.trim() || "").replace(/^\/+|\/+$/g, "");

  const missing: string[] = [];
  if (!accountId) missing.push("R2_ACCOUNT_ID");
  if (!accessKeyId) missing.push("R2_ACCESS_KEY_ID");
  if (!secretAccessKey) missing.push("R2_SECRET_ACCESS_KEY");
  if (!bucketName) missing.push("R2_BUCKET_NAME");

  if (missing.length > 0) {
    throw new Error(
      `Missing Cloudflare R2 config in .env / environment: ${missing.join(", ")}. See docs/DEPLOY_GUIDE.md for setup steps.`
    );
  }

  return {
    accountId,
    accessKeyId,
    secretAccessKey,
    bucketName,
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    keyPrefix,
  };
}

function isNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const e = err as {
    name?: string;
    Code?: string;
    $metadata?: { httpStatusCode?: number };
  };
  return (
    e.$metadata?.httpStatusCode === 404 ||
    e.name === "NotFound" ||
    e.name === "NoSuchKey" ||
    e.Code === "NotFound" ||
    e.Code === "NoSuchKey"
  );
}

export function createS3Uploader(config: R2Config): R2Uploader {
  const client = new S3Client({
    region: "auto",
    endpoint: config.endpoint,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
  });

  return {
    async exists(key: string): Promise<boolean> {
      try {
        await client.send(
          new HeadObjectCommand({
            Bucket: config.bucketName,
            Key: key,
          })
        );
        return true;
      } catch (err) {
        if (isNotFoundError(err)) {
          return false;
        }
        throw err;
      }
    },

    async upload(params: R2UploadParams): Promise<void> {
      await client.send(
        new PutObjectCommand({
          Bucket: config.bucketName,
          Key: params.key,
          Body: params.body,
          ContentType: params.contentType,
          CacheControl: params.cacheControl,
        })
      );
    },
  };
}

export function buildObjectKey(filename: string, keyPrefix = ""): string {
  const cleanPrefix = keyPrefix.replace(/^\/+|\/+$/g, "");
  return cleanPrefix ? `${cleanPrefix}/${filename}` : filename;
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, filePath);
}

export async function syncMediaToR2(
  options: SyncMediaOptions = {}
): Promise<SyncMediaResult> {
  const paths = resolvePipelinePaths(options.paths);
  const dryRun = options.dryRun === true;
  const force = options.force === true;
  const concurrency = Math.max(
    1,
    Math.min(16, Math.floor(options.concurrency ?? DEFAULT_SYNC_CONCURRENCY))
  );

  if (!fs.existsSync(paths.mediaMapFile)) {
    throw new Error(`media-map.json not found at ${paths.mediaMapFile}`);
  }

  const rawJson = JSON.parse(fs.readFileSync(paths.mediaMapFile, "utf8")) as unknown;
  const mediaMap: MediaMap = MediaMapSchema.parse(rawJson);

  const allEntries = Object.entries(mediaMap.assets);
  const candidates = allEntries.filter(
    ([, asset]) => force || !asset.synced_to_r2
  );
  const alreadySynced = allEntries.length - candidates.length;

  let totalPendingBytes = 0;
  let missingLocal = 0;
  const failures: SyncFailure[] = [];

  const runnable: Array<{ filename: string; filePath: string; mime: string; bytes: number }> = [];
  for (const [filename, asset] of candidates) {
    const filePath = path.join(paths.mediaDir, filename);
    if (!fs.existsSync(filePath)) {
      missingLocal += 1;
      failures.push({
        filename,
        error: `Local file missing: ${filePath}`,
      });
      continue;
    }
    const stat = fs.statSync(filePath);
    totalPendingBytes += stat.size;
    runnable.push({
      filename,
      filePath,
      mime: asset.mime,
      bytes: stat.size,
    });
  }

  if (dryRun || runnable.length === 0) {
    return {
      dryRun,
      totalAssets: allEntries.length,
      pendingCount: candidates.length,
      uploaded: 0,
      skippedExisting: 0,
      alreadySynced,
      missingLocal,
      failed: failures.length,
      totalPendingBytes,
      uploadedBytes: 0,
      failures,
      manifestUpdated: false,
    };
  }

  const config =
    options.config ??
    (options.uploader
      ? {
          accountId: "injected",
          accessKeyId: "injected",
          secretAccessKey: "injected",
          bucketName: "injected",
          endpoint: "https://injected.r2.cloudflarestorage.com",
          keyPrefix: "",
        }
      : loadR2Config(paths.rootDir, options.env));
  const uploader = options.uploader ?? createS3Uploader(config);

  let uploaded = 0;
  let skippedExisting = 0;
  let uploadedBytes = 0;
  let manifestDirty = false;
  let cursor = 0;

  async function worker(): Promise<void> {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= runnable.length) {
        return;
      }
      const item = runnable[idx];
      if (!item) {
        return;
      }
      const key = buildObjectKey(item.filename, config.keyPrefix);
      try {
        if (!force && (await uploader.exists(key))) {
          skippedExisting += 1;
          const record = mediaMap.assets[item.filename];
          if (record && !record.synced_to_r2) {
            record.synced_to_r2 = true;
            manifestDirty = true;
          }
          continue;
        }

        const body = fs.readFileSync(item.filePath);
        await uploader.upload({
          key,
          body,
          contentType: item.mime,
          cacheControl: IMMUTABLE_CACHE_CONTROL,
        });
        uploaded += 1;
        uploadedBytes += body.byteLength;
        const record = mediaMap.assets[item.filename];
        if (record && !record.synced_to_r2) {
          record.synced_to_r2 = true;
          manifestDirty = true;
        }
      } catch (err) {
        failures.push({
          filename: item.filename,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  const workerCount = Math.min(concurrency, runnable.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  if (manifestDirty) {
    mediaMap.updated_at = formatIsoPlus08(options.now ?? new Date());
    writeJsonAtomic(paths.mediaMapFile, mediaMap);
  }

  return {
    dryRun: false,
    totalAssets: allEntries.length,
    pendingCount: candidates.length,
    uploaded,
    skippedExisting,
    alreadySynced,
    missingLocal,
    failed: failures.length,
    totalPendingBytes,
    uploadedBytes,
    failures,
    manifestUpdated: manifestDirty,
  };
}
