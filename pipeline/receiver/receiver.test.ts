import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { cleanAllTopics } from "../cleaner/cleaner.js";
import { validateCorpus } from "../cleaner/validator.js";
import { normalizeMediaSourceKey } from "../shared/media-key.js";
import { resolvePipelinePaths, type PipelinePaths } from "../shared/paths.js";
import {
  IngestResponseSchema,
  ManifestIndexSchema,
  MediaMapSchema,
} from "../shared/schemas.js";
import type {
  IngestResponse,
  ManifestIndex,
  MediaMap,
  RawDoubanTopicBundle,
} from "../shared/types.js";
import {
  DEFAULT_RECEIVER_HOST,
  DEFAULT_RECEIVER_PORT,
  loadReceiverConfig,
} from "./config.js";
import {
  processMediaCandidates,
  transcodeImageBuffer,
} from "./media.js";
import { createReceiverServer } from "./server.js";

const TWO_FRAME_GIF89A_HEX =
  "474946383961" +
  "02000200800000" +
  "ff00000000ff" +
  "21ff0b4e45545343415045322e300301000000" +
  "21f904000a000000" +
  "2c000000000200020000" +
  "020304120500" +
  "21f904000a000000" +
  "2c000000000200020000" +
  "02034c000500" +
  "3b";

const ONE_FRAME_GIF89A_HEX =
  "474946383961" +
  "02000200800000" +
  "ff00000000ff" +
  "21f904000a000000" +
  "2c000000000200020000" +
  "020304120500" +
  "3b";

const tempDirs: string[] = [];
const activeClosers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (activeClosers.length > 0) {
    const close = activeClosers.pop();
    if (close) {
      await close();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function createTempRoot(): { rootDir: string; paths: PipelinePaths } {
  const rootDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "feiology-receiver-test-")
  );
  tempDirs.push(rootDir);
  const paths = resolvePipelinePaths({ rootDir });
  fs.mkdirSync(paths.rawDir, { recursive: true });
  fs.mkdirSync(paths.mediaDir, { recursive: true });
  fs.mkdirSync(paths.corpusDir, { recursive: true });
  fs.mkdirSync(paths.manifestDir, { recursive: true });
  return { rootDir, paths };
}

async function startServer(
  paths: Partial<PipelinePaths>
): Promise<{ url: string; server: http.Server }> {
  const server = createReceiverServer({ paths });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  activeClosers.push(
    () =>
      new Promise<void>((resolve, reject) => {
        server.closeIdleConnections?.();
        server.close((err) => (err ? reject(err) : resolve()));
      })
  );
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind ephemeral server address");
  }
  return { url: `http://127.0.0.1:${addr.port}`, server };
}

interface MockRoute {
  status?: number;
  contentType?: string;
  body?: Buffer;
  delayMs?: number;
  requireReferer?: string;
}

async function startMockCdn(): Promise<{
  baseUrl: string;
  routes: Map<string, MockRoute>;
  requests: Array<{
    path: string;
    referer: string | undefined;
    userAgent: string | undefined;
  }>;
  getMaxInFlight: () => number;
}> {
  const routes = new Map<string, MockRoute>();
  const requests: Array<{
    path: string;
    referer: string | undefined;
    userAgent: string | undefined;
  }> = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const server = http.createServer(async (req, res) => {
    inFlight += 1;
    if (inFlight > maxInFlight) {
      maxInFlight = inFlight;
    }
    try {
      const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
      requests.push({
        path: parsed.pathname,
        referer: req.headers.referer,
        userAgent: req.headers["user-agent"],
      });

      const route = routes.get(parsed.pathname);
      if (!route) {
        res.writeHead(404);
        res.end("not found");
        return;
      }

      if (route.delayMs && route.delayMs > 0) {
        await new Promise((r) => setTimeout(r, route.delayMs));
      }

      if (route.requireReferer && req.headers.referer !== route.requireReferer) {
        res.writeHead(403);
        res.end("forbidden referer");
        return;
      }

      const status = route.status ?? 200;
      res.writeHead(status, {
        "Content-Type": route.contentType ?? "application/octet-stream",
      });
      res.end(route.body ?? Buffer.alloc(0));
    } finally {
      inFlight -= 1;
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  activeClosers.push(
    () =>
      new Promise<void>((resolve, reject) => {
        server.closeIdleConnections?.();
        server.close((err) => (err ? reject(err) : resolve()));
      })
  );

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind mock CDN address");
  }

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    routes,
    requests,
    getMaxInFlight: () => maxInFlight,
  };
}

function makeBundle(
  overrides: Partial<RawDoubanTopicBundle> = {}
): RawDoubanTopicBundle {
  return {
    schema_version: "1.0",
    platform: "douban",
    captured_at: "2026-12-02T14:30:00+08:00",
    capture_mode: "userscript",
    group: {
      id: "700001",
      name: "测试小组",
      url: "https://www.douban.com/group/700001/",
    },
    topic: {
      id: "507464478",
      url: "https://www.douban.com/group/topic/507464478/",
      title: "Receiver 集成测试帖",
      category_hint: "evidence",
      author: {
        id: "990001",
        name: "测试楼主",
        is_op: true,
      },
      published_at: "2026-12-02 10:00:00",
      body_html: "<p>正文内容</p>",
      body_blocks: [{ type: "paragraph", text: "正文内容" }],
      metrics: { reply_count: 1, like_count: 10 },
    },
    comments: {
      popular: [
        {
          cid: "c1",
          author: { id: "1001", name: "路人甲" },
          published_at: "2026-12-02 10:05:00",
          like_count: 35,
          op_liked: false,
          text: "高赞评论",
          media_refs: [],
          bucket: "popular",
        },
      ],
      op_replies: [],
      high_like: [],
    },
    media_candidates: [],
    ...overrides,
  };
}

describe("receiver/config.ts", () => {
  it("uses default host and port when no env vars or .env exist", () => {
    const emptyDir = createTempRoot().rootDir;
    const cfg = loadReceiverConfig({
      rootDir: emptyDir,
      cwd: emptyDir,
      repoRoot: emptyDir,
      env: {},
    });
    expect(cfg.host).toBe(DEFAULT_RECEIVER_HOST);
    expect(cfg.port).toBe(DEFAULT_RECEIVER_PORT);
    expect(cfg.loadedEnvFiles).toEqual([]);
  });

  it("loads .env in priority order without clobbering pre-existing env vars", () => {
    const rootDir = createTempRoot().rootDir;
    const cwdDir = createTempRoot().rootDir;
    const repoDir = createTempRoot().rootDir;

    fs.writeFileSync(
      path.join(rootDir, ".env"),
      "RECEIVER_HOST=127.0.0.2\nRECEIVER_PORT=45001\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(cwdDir, ".env"),
      "RECEIVER_HOST=127.0.0.3\nRECEIVER_PORT=45002\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(repoDir, ".env"),
      "RECEIVER_HOST=127.0.0.4\nRECEIVER_PORT=45003\n",
      "utf8"
    );

    const cfgFromFiles = loadReceiverConfig({
      rootDir,
      cwd: cwdDir,
      repoRoot: repoDir,
      env: {},
    });
    expect(cfgFromFiles.host).toBe("127.0.0.2");
    expect(cfgFromFiles.port).toBe(45001);
    expect(cfgFromFiles.loadedEnvFiles).toEqual([
      path.join(rootDir, ".env"),
      path.join(cwdDir, ".env"),
      path.join(repoDir, ".env"),
    ]);

    const cfgWithPreexisting = loadReceiverConfig({
      rootDir,
      cwd: cwdDir,
      repoRoot: repoDir,
      env: { RECEIVER_PORT: "49999" },
    });
    expect(cfgWithPreexisting.host).toBe("127.0.0.2");
    expect(cfgWithPreexisting.port).toBe(49999);
  });

  it("rejects invalid RECEIVER_PORT values", () => {
    const emptyDir = createTempRoot().rootDir;
    for (const badPort of ["0", "-1", "65536", "abc", "12.5"]) {
      expect(() =>
        loadReceiverConfig({
          rootDir: emptyDir,
          cwd: emptyDir,
          repoRoot: emptyDir,
          env: { RECEIVER_PORT: badPort },
        })
      ).toThrow(/RECEIVER_PORT/);
    }
  });
});

describe("receiver/server.ts HTTP, CORS, Zod & raw persistence", () => {
  it("handles GET /health, strict CORS, OPTIONS 204, 404 and 405", async () => {
    const { paths } = createTempRoot();
    const { url } = await startServer(paths);

    const healthRes = await fetch(`${url}/health`, {
      headers: { Origin: "https://evil.example.com" },
    });
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get("access-control-allow-origin")).toBe(
      "https://www.douban.com"
    );
    expect(healthRes.headers.get("vary")).toContain("Origin");
    expect(await healthRes.json()).toEqual({
      ok: true,
      service: "feiology-receiver",
      version: "0.1.0",
    });

    const optRes = await fetch(`${url}/api/ingest/douban`, {
      method: "OPTIONS",
      headers: { Origin: "https://www.douban.com" },
    });
    expect(optRes.status).toBe(204);
    expect(optRes.headers.get("access-control-allow-origin")).toBe(
      "https://www.douban.com"
    );
    expect(optRes.headers.get("access-control-allow-methods")).toContain("POST");
    expect(optRes.headers.get("access-control-allow-headers")).toContain(
      "Content-Type"
    );

    const wrongMethodHealth = await fetch(`${url}/health`, { method: "POST" });
    expect(wrongMethodHealth.status).toBe(405);

    const wrongMethodIngest = await fetch(`${url}/api/ingest/douban`, {
      method: "GET",
    });
    expect(wrongMethodIngest.status).toBe(405);

    const unknownRes = await fetch(`${url}/unknown/path`);
    expect(unknownRes.status).toBe(404);
  });

  it("rejects malformed JSON, Zod errors, and path traversal with 400 and zero raw writes", async () => {
    const { paths } = createTempRoot();
    const { url } = await startServer(paths);

    const badJson = await fetch(`${url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{bad",
    });
    expect(badJson.status).toBe(400);
    expect(((await badJson.json()) as { ok: boolean }).ok).toBe(false);

    const badSchema = await fetch(`${url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ schema_version: "2.0" }),
    });
    expect(badSchema.status).toBe(400);

    const traversal = makeBundle();
    traversal.topic.id = "../../etc/passwd";
    const badPath = await fetch(`${url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(traversal),
    });
    expect(badPath.status).toBe(400);
    expect(fs.readdirSync(paths.rawDir)).toEqual([]);
  });

  it("rejects malformed protocol-relative URL (GET //) and invalid UTF-8 body bytes with 400", async () => {
    const { paths } = createTempRoot();
    const { url } = await startServer(paths);
    const parsed = new URL(url);

    const malformedUrlRes = await new Promise<{
      statusCode: number | undefined;
      acao: string | string[] | undefined;
      body: { ok: boolean; error?: string };
    }>((resolve, reject) => {
      const req = http.request(
        {
          hostname: parsed.hostname,
          port: Number(parsed.port),
          path: "//",
          method: "GET",
          headers: { Origin: "https://www.douban.com" },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            try {
              const body = JSON.parse(
                Buffer.concat(chunks).toString("utf8")
              ) as { ok: boolean; error?: string };
              resolve({
                statusCode: res.statusCode,
                acao: res.headers["access-control-allow-origin"],
                body,
              });
            } catch (err) {
              reject(err);
            }
          });
        }
      );
      req.on("error", reject);
      req.end();
    });

    expect(malformedUrlRes.statusCode).toBe(400);
    expect(malformedUrlRes.acao).toBe("https://www.douban.com");
    expect(malformedUrlRes.body).toEqual({
      ok: false,
      error: "Invalid request URL",
    });

    const invalidUtf8Body = Buffer.concat([
      Buffer.from('{"text":"', "utf8"),
      Buffer.from([0xff, 0xfe, 0x80]),
      Buffer.from('"}', "utf8"),
    ]);
    const badUtf8Res = await fetch(`${url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: invalidUtf8Body,
    });
    expect(badUtf8Res.status).toBe(400);
    expect(badUtf8Res.headers.get("access-control-allow-origin")).toBe(
      "https://www.douban.com"
    );
    expect(await badUtf8Res.json()).toEqual({
      ok: false,
      error: "Invalid UTF-8 in request body",
    });
    expect(fs.readdirSync(paths.rawDir)).toEqual([]);
  });

  it("enforces 20MB request size limit with HTTP 413", async () => {
    const { paths } = createTempRoot();
    const { url } = await startServer(paths);

    const oversized = JSON.stringify({
      ...makeBundle(),
      padding: "x".repeat(20 * 1024 * 1024 + 2048),
    });

    const res = await fetch(`${url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: oversized,
    });
    expect(res.status).toBe(413);
    const json = (await res.json()) as { ok: boolean; error?: string };
    expect(json.ok).toBe(false);
    expect(json.error).toMatch(/20971520|20MB/i);
  });

  it("writes collision-safe raw snapshots that sort consistently with cleaner.ts and initializes media-map.json", async () => {
    const { paths } = createTempRoot();
    const { url } = await startServer(paths);
    const baseBundle = makeBundle();
    const bundle1 = makeBundle({
      captured_at: "2026-12-02T14:30:00+08:00",
      topic: {
        ...baseBundle.topic,
        title: "FIRST_SNAPSHOT",
      },
    });
    const bundle2 = makeBundle({
      captured_at: "2026-12-02T14:30:00+08:00",
      topic: {
        ...baseBundle.topic,
        title: "SECOND_SNAPSHOT",
      },
    });

    // Align to start of a second so both requests hit the same second deterministically.
    const msIntoSecond = Date.now() % 1000;
    if (msIntoSecond > 450) {
      await new Promise((r) => setTimeout(r, 1020 - msIntoSecond));
    }

    const r1 = await fetch(`${url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bundle1),
    });
    expect(r1.status).toBe(200);
    const j1 = (await r1.json()) as IngestResponse;
    expect(IngestResponseSchema.safeParse(j1).success).toBe(true);

    const r2 = await fetch(`${url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bundle2),
    });
    expect(r2.status).toBe(200);

    const topicRawFiles = fs
      .readdirSync(path.join(paths.rawDir, bundle1.topic.id))
      .sort((a, b) => a.localeCompare(b));
    expect(topicRawFiles.length).toBe(2);
    expect(topicRawFiles[0]).toMatch(/^\d{8}-\d{6}\.raw\.json$/);
    const stamp = topicRawFiles[0]!.replace(/\.raw\.json$/, "");
    expect(topicRawFiles).toEqual([
      `${stamp}.raw.json`,
      `${stamp}s01.raw.json`,
    ]);

    const cleanAllRes = await cleanAllTopics(paths);
    expect(cleanAllRes.cleaned).toHaveLength(1);
    const corpusMd = fs.readFileSync(
      path.join(paths.rootDir, cleanAllRes.cleaned[0]!.outputFile),
      "utf8"
    );
    expect(corpusMd).toContain("SECOND_SNAPSHOT");
    expect(corpusMd).not.toContain("FIRST_SNAPSHOT");

    const indexJson = JSON.parse(
      fs.readFileSync(paths.indexFile, "utf8")
    ) as ManifestIndex;
    expect(
      indexJson.items[`douban_topic_${bundle1.topic.id}`]?.capture_count
    ).toBe(2);

    const val = await validateCorpus(paths);
    expect(val.ok).toBe(true);
    expect(val.checkedFiles).toBe(1);
  });
});

describe("receiver/media.ts sharp transcoding, concurrency & dedup", () => {
  it("handles EXIF orientation 6 before aspect-ratio check, tall vs standard resize, and animated/1-frame GIF/WebP", async () => {
    // 1. Standard 2400x1600 JPEG -> 1920x1280 WebP
    const stdJpg = await sharp({
      create: {
        width: 2400,
        height: 1600,
        channels: 3,
        background: { r: 20, g: 80, b: 140 },
      },
    })
      .jpeg({ quality: 90 })
      .toBuffer();
    const stdOut = await transcodeImageBuffer(stdJpg);
    expect(stdOut.ext).toBe("webp");
    expect(stdOut.width).toBe(1920);
    expect(stdOut.height).toBe(1280);
    expect(stdOut.isAnimated).toBe(false);

    // 2. Small 300x200 PNG -> 300x200 WebP (no upscaling)
    const smallPng = await sharp({
      create: {
        width: 300,
        height: 200,
        channels: 3,
        background: { r: 100, g: 120, b: 140 },
      },
    })
      .png()
      .toBuffer();
    const smallOut = await transcodeImageBuffer(smallPng);
    expect(smallOut.width).toBe(300);
    expect(smallOut.height).toBe(200);

    // 3. Exact 2.5 ratio (1500x3750) -> standard 1920 inside -> 768x1920
    const ratio250 = await sharp({
      create: {
        width: 1500,
        height: 3750,
        channels: 3,
        background: { r: 60, g: 60, b: 60 },
      },
    })
      .png()
      .toBuffer();
    const out250 = await transcodeImageBuffer(ratio250);
    expect(out250.width).toBe(768);
    expect(out250.height).toBe(1920);

    // 4. Tall > 2.5 ratio (1500x3765) -> width 1200 -> 1200x3012
    const ratio251 = await sharp({
      create: {
        width: 1500,
        height: 3765,
        channels: 3,
        background: { r: 90, g: 90, b: 90 },
      },
    })
      .png()
      .toBuffer();
    const out251 = await transcodeImageBuffer(ratio251);
    expect(out251.width).toBe(1200);
    expect(out251.height).toBe(3012);

    // 5. EXIF orientation 6: coded 3000x1000 -> rotated 1000x3000 (h/w = 3.0 > 2.5) -> stays 1000x3000
    const exifTall = await sharp({
      create: {
        width: 3000,
        height: 1000,
        channels: 3,
        background: { r: 150, g: 50, b: 50 },
      },
    })
      .withMetadata({ orientation: 6 })
      .jpeg({ quality: 90 })
      .toBuffer();
    const exifOut = await transcodeImageBuffer(exifTall);
    expect(exifOut.width).toBe(1000);
    expect(exifOut.height).toBe(3000);

    // 6. Animated 2-frame GIF -> preserved verbatim as .gif
    const animGif = Buffer.from(TWO_FRAME_GIF89A_HEX, "hex");
    const animGifOut = await transcodeImageBuffer(animGif);
    expect(animGifOut.ext).toBe("gif");
    expect(animGifOut.mime).toBe("image/gif");
    expect(animGifOut.isAnimated).toBe(true);
    expect(animGifOut.buffer.equals(animGif)).toBe(true);

    // 7. Animated 2-frame WebP -> preserved verbatim as .webp
    const animWebp = await sharp(animGif, { animated: true })
      .webp({ quality: 80 })
      .toBuffer();
    const animWebpOut = await transcodeImageBuffer(animWebp);
    expect(animWebpOut.ext).toBe("webp");
    expect(animWebpOut.mime).toBe("image/webp");
    expect(animWebpOut.isAnimated).toBe(true);
    expect(animWebpOut.buffer.equals(animWebp)).toBe(true);

    // 8. 1-frame static GIF -> transcoded to static .webp
    const singleGif = Buffer.from(ONE_FRAME_GIF89A_HEX, "hex");
    const singleGifOut = await transcodeImageBuffer(singleGif);
    expect(singleGifOut.ext).toBe("webp");
    expect(singleGifOut.mime).toBe("image/webp");
    expect(singleGifOut.isAnimated).toBe(false);
  });

  it("enforces concurrency <= 3, sends Referer & Chrome UA, recovers via fallback_url, and isolates failures", async () => {
    const { paths } = createTempRoot();
    const cdn = await startMockCdn();

    const candidates = [];
    for (let i = 1; i <= 7; i++) {
      const buf = await sharp({
        create: {
          width: 400,
          height: 300,
          channels: 3,
          background: { r: i * 25, g: 100, b: 120 },
        },
      })
        .png()
        .toBuffer();
      const route = `/ok_${i}.png`;
      cdn.routes.set(route, {
        contentType: "image/png",
        body: buf,
        delayMs: 45,
        requireReferer: "https://www.douban.com/",
      });
      const url = `${cdn.baseUrl}${route}?sa_cv=s${i}`;
      candidates.push({
        media_id: `m${i}`,
        url,
        source_key: normalizeMediaSourceKey(url),
        context: "topic_body" as const,
      });
    }

    // m8: primary returns 200 corrupt bytes -> fallback_url succeeds
    const fbBuf = await sharp({
      create: {
        width: 320,
        height: 240,
        channels: 3,
        background: { r: 10, g: 200, b: 30 },
      },
    })
      .png()
      .toBuffer();
    cdn.routes.set("/corrupt.jpg", {
      status: 200,
      contentType: "text/html",
      body: Buffer.from("<html>blocked</html>"),
    });
    cdn.routes.set("/fallback.jpg", {
      contentType: "image/png",
      body: fbBuf,
      requireReferer: "https://www.douban.com/",
    });
    candidates.push({
      media_id: "m8",
      url: `${cdn.baseUrl}/corrupt.jpg?sa_cv=bad`,
      fallback_url: `${cdn.baseUrl}/fallback.jpg?sa_ct=99`,
      source_key: normalizeMediaSourceKey(`${cdn.baseUrl}/corrupt.jpg?sa_cv=bad`),
      context: "topic_body" as const,
    });

    // m9: both primary and fallback fail
    cdn.routes.set("/dead1.jpg", { status: 403 });
    cdn.routes.set("/dead2.jpg", { status: 500 });
    candidates.push({
      media_id: "m9",
      url: `${cdn.baseUrl}/dead1.jpg`,
      fallback_url: `${cdn.baseUrl}/dead2.jpg`,
      source_key: normalizeMediaSourceKey(`${cdn.baseUrl}/dead1.jpg`),
      context: "comment" as const,
    });

    const result = await processMediaCandidates(candidates, paths);
    expect(result.stats).toEqual({
      total: 9,
      downloaded: 8,
      deduplicated: 0,
      failed: 1,
    });
    expect(cdn.getMaxInFlight()).toBeGreaterThanOrEqual(2);
    expect(cdn.getMaxInFlight()).toBeLessThanOrEqual(3);
    for (const req of cdn.requests) {
      expect(req.referer).toBe("https://www.douban.com/");
      expect(req.userAgent).toMatch(/Mozilla\/5\.0.*Chrome\//);
    }

    const fbAssetKey = result.resolvedKeys.m8!;
    expect(fbAssetKey).toMatch(/^[a-f0-9]{12}\.webp$/);
    const fbAsset = result.mediaMap.assets[fbAssetKey];
    expect(fbAsset?.source_keys).toContain(
      normalizeMediaSourceKey(`${cdn.baseUrl}/corrupt.jpg`)
    );
    expect(fbAsset?.source_keys).toContain(
      normalizeMediaSourceKey(`${cdn.baseUrl}/fallback.jpg`)
    );
    expect(MediaMapSchema.safeParse(result.mediaMap).success).toBe(true);
  });

  it("deduplicates by SHA-256, preserves synced_to_r2/first_seen_at, and falls back to cached disk media when expired URL 404s", async () => {
    const { paths } = createTempRoot();
    const cdn = await startMockCdn();
    const imgBuf = await sharp({
      create: {
        width: 600,
        height: 400,
        channels: 3,
        background: { r: 30, g: 90, b: 210 },
      },
    })
      .png()
      .toBuffer();

    cdn.routes.set("/photo_a.png", { contentType: "image/png", body: imgBuf });
    cdn.routes.set("/photo_b.png", { contentType: "image/png", body: imgBuf });

    const urlA = `${cdn.baseUrl}/photo_a.png?sa_cv=1`;
    const urlB = `${cdn.baseUrl}/photo_b.png?sa_cv=2`;

    const first = await processMediaCandidates(
      [
        {
          media_id: "m1",
          url: urlA,
          source_key: normalizeMediaSourceKey(urlA),
          context: "topic_body",
        },
      ],
      paths
    );
    expect(first.stats.downloaded).toBe(1);
    const assetKey = first.resolvedKeys.m1!;

    // Mutate synced_to_r2 & first_seen_at to simulate R2-synced baseline
    const storedMap = JSON.parse(
      fs.readFileSync(paths.mediaMapFile, "utf8")
    ) as MediaMap;
    storedMap.assets[assetKey]!.synced_to_r2 = true;
    storedMap.assets[assetKey]!.first_seen_at = "2026-01-15T08:00:00+08:00";
    fs.writeFileSync(
      paths.mediaMapFile,
      JSON.stringify(storedMap, null, 2),
      "utf8"
    );

    const second = await processMediaCandidates(
      [
        {
          media_id: "m1",
          url: urlB,
          source_key: normalizeMediaSourceKey(urlB),
          context: "topic_body",
        },
      ],
      paths
    );
    expect(second.stats.deduplicated).toBe(1);
    expect(second.resolvedKeys.m1).toBe(assetKey);
    expect(second.mediaMap.assets[assetKey]?.synced_to_r2).toBe(true);
    expect(second.mediaMap.assets[assetKey]?.first_seen_at).toBe(
      "2026-01-15T08:00:00+08:00"
    );
    expect(second.mediaMap.assets[assetKey]?.source_keys).toEqual(
      expect.arrayContaining([
        normalizeMediaSourceKey(urlA),
        normalizeMediaSourceKey(urlB),
      ])
    );

    // Expire route A (404) and re-ingest with rotated signature -> uses disk cache via source_key
    cdn.routes.delete("/photo_a.png");
    const urlARotated = `${cdn.baseUrl}/photo_a.png?sa_cv=expired_new`;
    const third = await processMediaCandidates(
      [
        {
          media_id: "m1",
          url: urlARotated,
          source_key: normalizeMediaSourceKey(urlARotated),
          context: "topic_body",
        },
      ],
      paths
    );
    expect(third.stats.deduplicated).toBe(1);
    expect(third.stats.failed).toBe(0);
  });
});

describe("receiver/server.ts parallel ingest + cleaner + validator + repo isolation", () => {
  it("serializes concurrent POST ingests cleanly and passes validateCorpus without touching repo baseline", async () => {
    const repoPaths = resolvePipelinePaths();
    const indexBefore = fs.readFileSync(repoPaths.indexFile, "utf8");
    const mediaMapBefore = fs.readFileSync(repoPaths.mediaMapFile, "utf8");
    const rawCountBefore = fs.existsSync(repoPaths.rawDir)
      ? fs.readdirSync(repoPaths.rawDir, { recursive: true }).length
      : -1;
    const repoLocalMediaDir = path.join(repoPaths.rootDir, "local-media");
    const localMediaCountBefore = fs.existsSync(repoLocalMediaDir)
      ? fs.readdirSync(repoLocalMediaDir, { recursive: true }).length
      : -1;

    const { paths } = createTempRoot();
    const { url } = await startServer(paths);
    const cdn = await startMockCdn();
    const imgBuf = await sharp({
      create: {
        width: 500,
        height: 400,
        channels: 3,
        background: { r: 200, g: 100, b: 50 },
      },
    })
      .png()
      .toBuffer();
    cdn.routes.set("/shared.png", { contentType: "image/png", body: imgBuf });
    const imgUrl = `${cdn.baseUrl}/shared.png`;

    const topicIds = ["507464601", "507464602", "507464603"];
    const responses = await Promise.all(
      topicIds.map(async (id) => {
        const bundle = makeBundle({
          topic: {
            ...makeBundle().topic,
            id,
            title: `并发帖子 ${id}`,
            body_blocks: [{ type: "image", media_ref: "m1", alt: "配图" }],
          },
          media_candidates: [
            {
              media_id: "m1",
              url: `${imgUrl}?sa_cv=${id}`,
              source_key: normalizeMediaSourceKey(imgUrl),
              context: "topic_body",
            },
          ],
        });
        const res = await fetch(`${url}/api/ingest/douban`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(bundle),
        });
        expect(res.status).toBe(200);
        return (await res.json()) as IngestResponse;
      })
    );

    const totalDownloaded = responses.reduce(
      (sum, r) => sum + (r.media?.downloaded ?? 0),
      0
    );
    const totalDedup = responses.reduce(
      (sum, r) => sum + (r.media?.deduplicated ?? 0),
      0
    );
    expect(totalDownloaded).toBe(1);
    expect(totalDedup).toBe(2);

    const indexJson = JSON.parse(
      fs.readFileSync(paths.indexFile, "utf8")
    ) as ManifestIndex;
    expect(ManifestIndexSchema.safeParse(indexJson).success).toBe(true);
    expect(Object.keys(indexJson.items)).toHaveLength(3);

    const mediaMapJson = JSON.parse(
      fs.readFileSync(paths.mediaMapFile, "utf8")
    ) as MediaMap;
    expect(MediaMapSchema.safeParse(mediaMapJson).success).toBe(true);
    expect(Object.keys(mediaMapJson.assets)).toHaveLength(1);

    const val = await validateCorpus(paths);
    expect(val.ok).toBe(true);
    expect(val.checkedFiles).toBe(3);

    expect(fs.readFileSync(repoPaths.indexFile, "utf8")).toBe(indexBefore);
    expect(fs.readFileSync(repoPaths.mediaMapFile, "utf8")).toBe(mediaMapBefore);
    expect(
      fs.existsSync(repoPaths.rawDir)
        ? fs.readdirSync(repoPaths.rawDir, { recursive: true }).length
        : -1
    ).toBe(rawCountBefore);
    expect(
      fs.existsSync(repoLocalMediaDir)
        ? fs.readdirSync(repoLocalMediaDir, { recursive: true }).length
        : -1
    ).toBe(localMediaCountBefore);
  });

  it("caps extreme tall static screenshots (e.g. 1000x17000) to WebP max 16383px", async () => {
    const tallPng = await sharp({
      create: {
        width: 1000,
        height: 17000,
        channels: 3,
        background: { r: 220, g: 220, b: 220 },
      },
    })
      .png()
      .toBuffer();

    const out = await transcodeImageBuffer(tallPng);
    expect(out.ext).toBe("webp");
    expect(out.height).toBeLessThanOrEqual(16383);
    expect(out.width).toBeLessThanOrEqual(1200);
    const meta = await sharp(out.buffer).metadata();
    expect(meta.format).toBe("webp");
    expect(meta.height).toBeLessThanOrEqual(16383);
  });

  it("exposes GET /api/archived-ids returning sorted archived Douban topic IDs", async () => {
    const { paths } = createTempRoot();
    fs.mkdirSync(paths.manifestDir, { recursive: true });
    fs.writeFileSync(
      paths.indexFile,
      JSON.stringify({
        schema_version: "1.0",
        updated_at: "2026-12-03T12:00:00+08:00",
        items: {
          douban_topic_507519715: { doc_code: "DOC-DB-507519715" },
          douban_topic_507198374: { doc_code: "DOC-DB-507198374" },
        },
      }),
      "utf8"
    );
    const { url } = await startServer(paths);

    const res = await fetch(`${url}/api/archived-ids`);
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe(
      "https://www.douban.com"
    );
    const body = (await res.json()) as {
      ok: boolean;
      count: number;
      topic_ids: string[];
    };
    expect(body).toEqual({
      ok: true,
      count: 2,
      topic_ids: ["507198374", "507519715"],
    });

    const postRes = await fetch(`${url}/api/archived-ids`, { method: "POST" });
    expect(postRes.status).toBe(405);
  });
});
