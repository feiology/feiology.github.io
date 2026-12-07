import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { cleanTopicSnapshot } from "../cleaner/cleaner.js";
import { resolvePipelinePaths, type PipelinePaths } from "../shared/paths.js";
import {
  IngestResponseSchema,
  RawDoubanTopicBundleSchema,
} from "../shared/schemas.js";
import type { IngestResponse } from "../shared/types.js";
import { processMediaCandidates, withFileMutex } from "./media.js";

export const MAX_INGEST_BODY_BYTES = 20 * 1024 * 1024;
export const ALLOWED_CORS_ORIGIN = "https://www.douban.com";
export const RECEIVER_SERVICE_INFO = {
  ok: true,
  service: "feiology-receiver",
  version: "0.1.0",
} as const;

export interface ReceiverServerOptions {
  host?: string;
  port?: number;
  paths?: Partial<PipelinePaths>;
  cleanerFn?: typeof cleanTopicSnapshot;
  mediaProcessor?: typeof processMediaCandidates;
}

class PayloadTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PayloadTooLargeError";
  }
}

function formatTimestampCompactPlus08(date: Date): string {
  const shifted = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const day = String(shifted.getUTCDate()).padStart(2, "0");
  const hour = String(shifted.getUTCHours()).padStart(2, "0");
  const minute = String(shifted.getUTCMinutes()).padStart(2, "0");
  const second = String(shifted.getUTCSeconds()).padStart(2, "0");
  return `${year}${month}${day}-${hour}${minute}${second}`;
}

function setCorsHeaders(res: http.ServerResponse): void {
  res.setHeader("Access-Control-Allow-Origin", ALLOWED_CORS_ORIGIN);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Allow-Private-Network", "true");
}

function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {}
): void {
  if (res.writableEnded) {
    return;
  }
  setCorsHeaders(res);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

async function readRequestBodyWithLimit(
  req: http.IncomingMessage,
  maxBytes: number
): Promise<string> {
  const contentLengthHeader = req.headers["content-length"];
  const declaredLength =
    typeof contentLengthHeader === "string"
      ? Number.parseInt(contentLengthHeader, 10)
      : Number.NaN;

  let tooLarge = Number.isFinite(declaredLength) && declaredLength > maxBytes;
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  return new Promise<string>((resolve, reject) => {
    if (tooLarge) {
      req.resume();
    }

    req.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      totalBytes += buf.byteLength;
      if (tooLarge || totalBytes > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (tooLarge) {
        reject(
          new PayloadTooLargeError(
            `Request body exceeds ${MAX_INGEST_BODY_BYTES} bytes limit`
          )
        );
        return;
      }
      try {
        const decoder = new TextDecoder("utf-8", { fatal: true });
        resolve(decoder.decode(Buffer.concat(chunks, totalBytes)));
      } catch {
        reject(new Error("Invalid UTF-8 in request body"));
      }
    });

    req.on("aborted", () => {
      reject(new Error("Request aborted"));
    });

    req.on("error", (err) => {
      reject(err);
    });
  });
}

function writeRawSnapshot(
  rawDir: string,
  topicId: string,
  rawBodyText: string,
  now: Date = new Date()
): string {
  const resolvedRawRoot = path.resolve(rawDir);
  const topicRawDir = path.resolve(resolvedRawRoot, topicId);
  if (!topicRawDir.startsWith(`${resolvedRawRoot}${path.sep}`)) {
    throw new Error(`Refusing to write outside rawDir for topicId "${topicId}"`);
  }

  fs.mkdirSync(topicRawDir, { recursive: true });

  const stamp = formatTimestampCompactPlus08(now);
  const primaryPath = path.join(topicRawDir, `${stamp}.raw.json`);
  try {
    fs.writeFileSync(primaryPath, rawBodyText, { encoding: "utf8", flag: "wx" });
    return primaryPath;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EEXIST") {
      throw err;
    }
  }

  for (let seq = 1; seq <= 99; seq++) {
    const suffix = String(seq).padStart(2, "0");
    const candidatePath = path.join(topicRawDir, `${stamp}s${suffix}.raw.json`);
    try {
      fs.writeFileSync(candidatePath, rawBodyText, {
        encoding: "utf8",
        flag: "wx",
      });
      return candidatePath;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        throw err;
      }
    }
  }

  throw new Error(
    `Exceeded same-second raw snapshot collision limit for topic "${topicId}" at ${stamp}`
  );
}

export function createReceiverServer(
  options: ReceiverServerOptions = {}
): http.Server {
  const paths = resolvePipelinePaths(options.paths);
  const cleanerFn = options.cleanerFn ?? cleanTopicSnapshot;
  const mediaProcessor = options.mediaProcessor ?? processMediaCandidates;

  let ingestTail: Promise<void> = Promise.resolve();
  const enqueueIngest = <T>(task: () => Promise<T>): Promise<T> => {
    const run = ingestTail.then(task, task);
    ingestTail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  };

  const server = http.createServer(async (req, res) => {
    try {
      setCorsHeaders(res);

      const method = (req.method ?? "GET").toUpperCase();
      let pathname: string;
      try {
        pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      } catch {
        sendJson(res, 400, { ok: false, error: "Invalid request URL" });
        return;
      }

      if (method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }

      if (pathname === "/health") {
        if (method !== "GET") {
          sendJson(res, 405, { ok: false, error: "Method not allowed" });
          return;
        }
        sendJson(res, 200, RECEIVER_SERVICE_INFO);
        return;
      }

      if (pathname === "/api/archived-ids") {
        if (method !== "GET") {
          sendJson(res, 405, { ok: false, error: "Method not allowed" });
          return;
        }
        const topicIds: string[] = [];
        try {
          if (fs.existsSync(paths.indexFile)) {
            const rawIndex = JSON.parse(
              fs.readFileSync(paths.indexFile, "utf8")
            ) as { items?: Record<string, unknown> };
            for (const key of Object.keys(rawIndex.items ?? {})) {
              const m = key.match(/^douban_topic_(\d+)$/);
              if (m?.[1]) {
                topicIds.push(m[1]);
              }
            }
          }
        } catch {
          sendJson(res, 500, {
            ok: false,
            error: "Failed to read manifest index",
          });
          return;
        }
        topicIds.sort();
        sendJson(res, 200, {
          ok: true,
          count: topicIds.length,
          topic_ids: topicIds,
        });
        return;
      }

      if (pathname === "/api/ingest/douban") {
        if (method !== "POST") {
          sendJson(res, 405, { ok: false, error: "Method not allowed" });
          return;
        }

        let rawBodyText: string;
        try {
          rawBodyText = await readRequestBodyWithLimit(
            req,
            MAX_INGEST_BODY_BYTES
          );
        } catch (err) {
          if (err instanceof PayloadTooLargeError) {
            sendJson(
              res,
              413,
              { ok: false, error: err.message },
              { Connection: "close" }
            );
            return;
          }
          const message =
            err instanceof Error ? err.message : "Failed to read request body";
          sendJson(res, 400, { ok: false, error: message });
          return;
        }

        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(rawBodyText);
        } catch {
          sendJson(res, 400, { ok: false, error: "Invalid JSON payload" });
          return;
        }

        const validation = RawDoubanTopicBundleSchema.safeParse(parsedJson);
        if (!validation.success) {
          const detail = validation.error.issues
            .map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`)
            .join("; ");
          sendJson(res, 400, {
            ok: false,
            error: `Invalid RawDoubanTopicBundle: ${detail}`,
          });
          return;
        }

        const bundle = validation.data;
        const resolvedRawRoot = path.resolve(paths.rawDir);
        const topicRawDir = path.resolve(resolvedRawRoot, bundle.topic.id);
        if (!topicRawDir.startsWith(`${resolvedRawRoot}${path.sep}`)) {
          sendJson(res, 400, {
            ok: false,
            error: "Invalid topic.id path traversal attempt",
          });
          return;
        }

        const responseBody = await enqueueIngest<IngestResponse>(async () => {
          const rawFilePath = writeRawSnapshot(
            paths.rawDir,
            bundle.topic.id,
            rawBodyText
          );

          const mediaResult = await mediaProcessor(bundle.media_candidates, paths);

          const cleanResult = await withFileMutex(paths.indexFile, async () =>
            cleanerFn(rawFilePath, paths)
          );

          return IngestResponseSchema.parse({
            ok: true,
            doc_code: cleanResult.docCode,
            output_file: cleanResult.outputFile,
            media: {
              total: mediaResult.stats.total,
              downloaded: mediaResult.stats.downloaded,
              deduplicated: mediaResult.stats.deduplicated,
              failed: mediaResult.stats.failed,
            },
            comments: {
              popular: cleanResult.bucketCounts.popular,
              op: cleanResult.bucketCounts.op,
              high_like: cleanResult.bucketCounts.high_like,
            },
          });
        });

        sendJson(res, 200, responseBody);
        return;
      }

      sendJson(res, 404, { ok: false, error: "Not found" });
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Internal server error";
      sendJson(res, 500, { ok: false, error: message });
    }
  });

  return server;
}
