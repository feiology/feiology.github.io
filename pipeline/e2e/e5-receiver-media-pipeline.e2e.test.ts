import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  IngestResponse,
  MediaMap,
  RawMediaCandidate,
} from "../shared/types.js";
import { createRawBundleFixture } from "./helpers/bundle-fixture.js";
import {
  createAnimatedGif,
  createAnimatedWebp,
  createStaticJpeg,
  createStaticPng,
  inspectImageBuffer,
} from "./helpers/image-fixtures.js";
import { MockImageServer } from "./helpers/mock-image-server.js";
import {
  loadSharedMediaKey,
  loadSharedSchemas,
  startTestReceiverServer,
  type RunningReceiverServer,
} from "./helpers/pipeline-api.js";
import { createTempWorkspace, type TempWorkspace } from "./helpers/temp-workspace.js";

const activeWorkspaces: TempWorkspace[] = [];
const activeReceivers: RunningReceiverServer[] = [];
const activeMockServers: MockImageServer[] = [];

afterEach(async () => {
  while (activeReceivers.length > 0) {
    await activeReceivers.pop()?.close();
  }
  while (activeMockServers.length > 0) {
    await activeMockServers.pop()?.stop();
  }
  while (activeWorkspaces.length > 0) {
    await activeWorkspaces.pop()?.cleanup();
  }
});

async function setupEnv(): Promise<{
  ws: TempWorkspace;
  srv: RunningReceiverServer;
  imgSrv: MockImageServer;
}> {
  const ws = createTempWorkspace();
  activeWorkspaces.push(ws);
  const imgSrv = new MockImageServer();
  await imgSrv.start();
  activeMockServers.push(imgSrv);
  const srv = await startTestReceiverServer({ paths: ws.paths });
  activeReceivers.push(srv);
  return { ws, srv, imgSrv };
}

function readMediaMap(ws: TempWorkspace): MediaMap {
  return JSON.parse(fs.readFileSync(ws.paths.mediaMapFile, "utf8")) as MediaMap;
}

describe("E5 — Anti-Link-Rot Media Downloader, sharp Transcoding & Content-Addressed Dedup", () => {
  // Tier 1: T1-E5-01..05
  it("T1-E5-01: sends Referer: https://www.douban.com/ and desktop Chrome User-Agent to CDN", async () => {
    const { srv, imgSrv } = await setupEnv();
    const { normalizeMediaSourceKey } = await loadSharedMediaKey();
    const pngBuf = await createStaticPng(800, 600);

    imgSrv.setRoute("/view/group_topic/l/public/p100.png", {
      contentType: "image/png",
      body: pngBuf,
      requireReferer: "https://www.douban.com/",
    });

    const imgUrl = imgSrv.urlFor("/view/group_topic/l/public/p100.png", {
      sa_cv: "sig1",
      sa_ct: "1733140000",
    });

    const bundle = createRawBundleFixture({
      media_candidates: [
        {
          media_id: "m1",
          url: imgUrl,
          source_key: normalizeMediaSourceKey(imgUrl),
          context: "topic_body",
        },
      ],
    });
    bundle.topic.body_blocks = [{ type: "image", media_ref: "m1", alt: "防盗链图" }];

    const res = await fetch(`${srv.url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bundle),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as IngestResponse;
    expect(body.media?.downloaded).toBe(1);
    expect(body.media?.failed).toBe(0);

    expect(imgSrv.requests.length).toBe(1);
    const req = imgSrv.requests[0];
    expect(req?.referer).toBe("https://www.douban.com/");
    expect(req?.userAgent).toMatch(/Mozilla\/5\.0.*Chrome\//);
  });

  it("T1-E5-02: caps concurrent image downloads strictly at <= 3", async () => {
    const { srv, imgSrv } = await setupEnv();
    const { normalizeMediaSourceKey } = await loadSharedMediaKey();

    const candidates: RawMediaCandidate[] = [];
    for (let i = 1; i <= 9; i++) {
      const buf = await createStaticPng(400, 300, { r: i * 20, g: 100, b: 150 });
      const routePath = `/view/group_topic/l/public/conc_${i}.png`;
      imgSrv.setRoute(routePath, {
        contentType: "image/png",
        body: buf,
        delayMs: 60,
      });
      const url = imgSrv.urlFor(routePath);
      candidates.push({
        media_id: `m${i}`,
        url,
        source_key: normalizeMediaSourceKey(url),
        context: "topic_body",
      });
    }

    const bundle = createRawBundleFixture({ media_candidates: candidates });
    bundle.topic.body_blocks = candidates.map((c) => ({
      type: "image",
      media_ref: c.media_id,
    }));

    const res = await fetch(`${srv.url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bundle),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as IngestResponse;
    expect(json.media?.downloaded).toBe(9);
    expect(imgSrv.maxInFlight).toBeGreaterThanOrEqual(2);
    expect(imgSrv.maxInFlight).toBeLessThanOrEqual(3);
  });

  it("T1-E5-03: transcodes 2400x1600 JPEG to <=1920 WebP at flat local-media/<hash>.webp and updates media-map.json", async () => {
    const { ws, srv, imgSrv } = await setupEnv();
    const { normalizeMediaSourceKey } = await loadSharedMediaKey();
    const { MediaMapSchema } = await loadSharedSchemas();
    const jpgBuf = await createStaticJpeg(2400, 1600);

    const routePath = "/view/group_topic/l/public/std_2400.jpg";
    imgSrv.setRoute(routePath, { contentType: "image/jpeg", body: jpgBuf });
    const imgUrl = imgSrv.urlFor(routePath, { sa_cv: "abc", sa_ct: "123" });
    const sourceKey = normalizeMediaSourceKey(imgUrl);

    const bundle = createRawBundleFixture({
      media_candidates: [
        { media_id: "m1", url: imgUrl, source_key: sourceKey, context: "topic_body" },
      ],
    });
    bundle.topic.body_blocks = [{ type: "image", media_ref: "m1" }];

    const res = await fetch(`${srv.url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bundle),
    });
    expect(res.status).toBe(200);

    const mediaFiles = fs.readdirSync(ws.paths.mediaDir);
    expect(mediaFiles.length).toBe(1);
    const filename = mediaFiles[0]!;
    expect(filename).toMatch(/^[a-f0-9]{12}\.webp$/);

    const meta = await inspectImageBuffer(
      fs.readFileSync(path.join(ws.paths.mediaDir, filename))
    );
    expect(meta.format).toBe("webp");
    expect(meta.width).toBe(1920);
    expect(meta.height).toBe(1280);

    const mediaMap = readMediaMap(ws);
    expect(MediaMapSchema.safeParse(mediaMap).success).toBe(true);
    const asset = mediaMap.assets[filename];
    expect(asset).toBeDefined();
    expect(asset?.ext).toBe("webp");
    expect(asset?.mime).toBe("image/webp");
    expect(asset?.is_animated).toBe(false);
    expect(asset?.source_keys).toContain(sourceKey);
  });

  it("T1-E5-04: preserves full proportional height for tall screenshot (1400x4200 -> 1200x3600 WebP)", async () => {
    const { ws, srv, imgSrv } = await setupEnv();
    const { normalizeMediaSourceKey } = await loadSharedMediaKey();
    const tallBuf = await createStaticPng(1400, 4200, { r: 220, g: 220, b: 220 });

    const routePath = "/view/group_topic/l/public/tall_chat.png";
    imgSrv.setRoute(routePath, { contentType: "image/png", body: tallBuf });
    const imgUrl = imgSrv.urlFor(routePath);

    const bundle = createRawBundleFixture({
      media_candidates: [
        {
          media_id: "m1",
          url: imgUrl,
          source_key: normalizeMediaSourceKey(imgUrl),
          context: "topic_body",
        },
      ],
    });
    bundle.topic.body_blocks = [{ type: "image", media_ref: "m1" }];

    const res = await fetch(`${srv.url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bundle),
    });
    expect(res.status).toBe(200);

    const filename = fs.readdirSync(ws.paths.mediaDir)[0]!;
    const meta = await inspectImageBuffer(
      fs.readFileSync(path.join(ws.paths.mediaDir, filename))
    );
    expect(meta.format).toBe("webp");
    expect(meta.width).toBe(1200);
    expect(meta.height).toBe(3600);
  });

  it("T1-E5-05: preserves animated multi-frame GIF and deduplicates identical content across source_keys", async () => {
    const { ws, srv, imgSrv } = await setupEnv();
    const { normalizeMediaSourceKey } = await loadSharedMediaKey();
    const gifBuf = createAnimatedGif();

    imgSrv.setRoute("/view/group_topic/l/public/meme_a.gif", {
      contentType: "image/gif",
      body: gifBuf,
    });
    imgSrv.setRoute("/view/group_topic/l/public/meme_b.gif", {
      contentType: "image/gif",
      body: gifBuf,
    });

    const urlA = imgSrv.urlFor("/view/group_topic/l/public/meme_a.gif", {
      sa_cv: "1",
    });
    const urlB = imgSrv.urlFor("/view/group_topic/l/public/meme_b.gif", {
      sa_cv: "2",
    });

    const b1 = createRawBundleFixture({
      topic: { ...createRawBundleFixture().topic, id: "507464478" },
      media_candidates: [
        {
          media_id: "m1",
          url: urlA,
          source_key: normalizeMediaSourceKey(urlA),
          context: "topic_body",
          is_gif_hint: true,
        },
      ],
    });
    b1.topic.body_blocks = [{ type: "image", media_ref: "m1" }];

    const r1 = await fetch(`${srv.url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(b1),
    });
    expect(r1.status).toBe(200);

    const b2 = createRawBundleFixture({
      topic: { ...createRawBundleFixture().topic, id: "507464479" },
      media_candidates: [
        {
          media_id: "m1",
          url: urlB,
          source_key: normalizeMediaSourceKey(urlB),
          context: "topic_body",
          is_gif_hint: true,
        },
      ],
    });
    b2.topic.body_blocks = [{ type: "image", media_ref: "m1" }];

    const r2 = await fetch(`${srv.url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(b2),
    });
    expect(r2.status).toBe(200);
    const j2 = (await r2.json()) as IngestResponse;
    expect(j2.media?.deduplicated).toBe(1);

    const mediaFiles = fs.readdirSync(ws.paths.mediaDir);
    expect(mediaFiles.length).toBe(1);
    const filename = mediaFiles[0]!;
    expect(filename).toMatch(/^[a-f0-9]{12}\.gif$/);

    const meta = await inspectImageBuffer(
      fs.readFileSync(path.join(ws.paths.mediaDir, filename))
    );
    expect(meta.format).toBe("gif");
    expect(meta.pages).toBe(2);

    const mediaMap = readMediaMap(ws);
    const asset = mediaMap.assets[filename];
    expect(asset?.is_animated).toBe(true);
    expect(asset?.source_keys).toContain(normalizeMediaSourceKey(urlA));
    expect(asset?.source_keys).toContain(normalizeMediaSourceKey(urlB));
  });

  // Tier 2: T2-E5-01..05
  it("T2-E5-01: falls back to fallback_url when primary URL returns 403", async () => {
    const { srv, imgSrv } = await setupEnv();
    const { normalizeMediaSourceKey } = await loadSharedMediaKey();
    const pngBuf = await createStaticPng(600, 400);

    imgSrv.setRoute("/primary_403.jpg", { status: 403, body: Buffer.from("forbidden") });
    imgSrv.setRoute("/fallback_ok.jpg", { contentType: "image/png", body: pngBuf });

    const primaryUrl = imgSrv.urlFor("/primary_403.jpg");
    const fallbackUrl = imgSrv.urlFor("/fallback_ok.jpg");

    const bundle = createRawBundleFixture({
      media_candidates: [
        {
          media_id: "m1",
          url: primaryUrl,
          fallback_url: fallbackUrl,
          source_key: normalizeMediaSourceKey(primaryUrl),
          context: "topic_body",
        },
      ],
    });
    bundle.topic.body_blocks = [{ type: "image", media_ref: "m1" }];

    const res = await fetch(`${srv.url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bundle),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as IngestResponse;
    expect(json.media?.failed).toBe(0);
    expect(json.media?.downloaded).toBe(1);
  });

  it("T2-E5-02: isolates failed image (404/500) so remaining 2 images and cleaner still succeed", async () => {
    const { srv, imgSrv } = await setupEnv();
    const { normalizeMediaSourceKey } = await loadSharedMediaKey();

    imgSrv.setRoute("/ok1.png", {
      contentType: "image/png",
      body: await createStaticPng(500, 500, { r: 10, g: 20, b: 30 }),
    });
    imgSrv.setRoute("/dead_primary.png", { status: 404 });
    imgSrv.setRoute("/dead_fallback.png", { status: 500 });
    imgSrv.setRoute("/ok2.png", {
      contentType: "image/png",
      body: await createStaticPng(500, 500, { r: 200, g: 50, b: 10 }),
    });

    const u1 = imgSrv.urlFor("/ok1.png");
    const u2 = imgSrv.urlFor("/dead_primary.png");
    const u2Fb = imgSrv.urlFor("/dead_fallback.png");
    const u3 = imgSrv.urlFor("/ok2.png");

    const bundle = createRawBundleFixture({
      media_candidates: [
        { media_id: "m1", url: u1, source_key: normalizeMediaSourceKey(u1), context: "topic_body" },
        {
          media_id: "m2",
          url: u2,
          fallback_url: u2Fb,
          source_key: normalizeMediaSourceKey(u2),
          context: "topic_body",
        },
        { media_id: "m3", url: u3, source_key: normalizeMediaSourceKey(u3), context: "topic_body" },
      ],
    });
    bundle.topic.body_blocks = [
      { type: "image", media_ref: "m1" },
      { type: "image", media_ref: "m2" },
      { type: "image", media_ref: "m3" },
    ];

    const res = await fetch(`${srv.url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bundle),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as IngestResponse;
    expect(json.ok).toBe(true);
    expect(json.media).toEqual({
      total: 3,
      downloaded: 2,
      deduplicated: 0,
      failed: 1,
    });
  });

  it("T2-E5-03: does not upscale small 300x200 static image (withoutEnlargement: true)", async () => {
    const { ws, srv, imgSrv } = await setupEnv();
    const { normalizeMediaSourceKey } = await loadSharedMediaKey();

    imgSrv.setRoute("/small.png", {
      contentType: "image/png",
      body: await createStaticPng(300, 200),
    });
    const url = imgSrv.urlFor("/small.png");
    const bundle = createRawBundleFixture({
      media_candidates: [
        { media_id: "m1", url, source_key: normalizeMediaSourceKey(url), context: "topic_body" },
      ],
    });
    bundle.topic.body_blocks = [{ type: "image", media_ref: "m1" }];

    const res = await fetch(`${srv.url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bundle),
    });
    expect(res.status).toBe(200);

    const file = fs.readdirSync(ws.paths.mediaDir)[0]!;
    const meta = await inspectImageBuffer(
      fs.readFileSync(path.join(ws.paths.mediaDir, file))
    );
    expect(meta.width).toBe(300);
    expect(meta.height).toBe(200);
  });

  it("T2-E5-04: distinguishes exact 2.5 aspect ratio (standard 1920 inside) from > 2.5 (tall width 1200)", async () => {
    const { ws, srv, imgSrv } = await setupEnv();
    const { normalizeMediaSourceKey } = await loadSharedMediaKey();

    // 1500x3750 -> h/w = 2.5 (NOT > 2.5) -> 1920x1920 inside -> 768x1920
    const bufExact = await createStaticPng(1500, 3750, { r: 20, g: 30, b: 40 });
    // 1500x3765 -> h/w = 2.51 (> 2.5) -> width 1200 -> 1200x3012
    const bufTall = await createStaticPng(1500, 3765, { r: 90, g: 120, b: 150 });

    imgSrv.setRoute("/exact_250.png", { contentType: "image/png", body: bufExact });
    imgSrv.setRoute("/tall_251.png", { contentType: "image/png", body: bufTall });

    const uExact = imgSrv.urlFor("/exact_250.png");
    const uTall = imgSrv.urlFor("/tall_251.png");

    const bundle = createRawBundleFixture({
      media_candidates: [
        { media_id: "m1", url: uExact, source_key: normalizeMediaSourceKey(uExact), context: "topic_body" },
        { media_id: "m2", url: uTall, source_key: normalizeMediaSourceKey(uTall), context: "topic_body" },
      ],
    });
    bundle.topic.body_blocks = [
      { type: "image", media_ref: "m1" },
      { type: "image", media_ref: "m2" },
    ];

    const res = await fetch(`${srv.url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bundle),
    });
    expect(res.status).toBe(200);

    const files = fs.readdirSync(ws.paths.mediaDir);
    expect(files.length).toBe(2);

    const dims = await Promise.all(
      files.map(async (f) => {
        const m = await inspectImageBuffer(
          fs.readFileSync(path.join(ws.paths.mediaDir, f))
        );
        return { width: m.width, height: m.height };
      })
    );
    expect(dims).toEqual(
      expect.arrayContaining([
        { width: 768, height: 1920 },
        { width: 1200, height: 3012 },
      ])
    );
  });

  it("T2-E5-05: preserves animated WebP frames and preserves synced_to_r2 & first_seen_at on dedup", async () => {
    const { ws, srv, imgSrv } = await setupEnv();
    const { normalizeMediaSourceKey } = await loadSharedMediaKey();
    const animWebp = await createAnimatedWebp();

    imgSrv.setRoute("/anim1.webp", { contentType: "image/webp", body: animWebp });
    imgSrv.setRoute("/anim2.webp", { contentType: "image/webp", body: animWebp });

    const u1 = imgSrv.urlFor("/anim1.webp");
    const u2 = imgSrv.urlFor("/anim2.webp");

    const b1 = createRawBundleFixture({
      topic: { ...createRawBundleFixture().topic, id: "507464481" },
      media_candidates: [
        { media_id: "m1", url: u1, source_key: normalizeMediaSourceKey(u1), context: "topic_body" },
      ],
    });
    b1.topic.body_blocks = [{ type: "image", media_ref: "m1" }];

    const r1 = await fetch(`${srv.url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(b1),
    });
    expect(r1.status).toBe(200);

    const files = fs.readdirSync(ws.paths.mediaDir);
    expect(files.length).toBe(1);
    const filename = files[0]!;
    const meta = await inspectImageBuffer(
      fs.readFileSync(path.join(ws.paths.mediaDir, filename))
    );
    expect(meta.format).toBe("webp");
    expect(meta.pages).toBe(2);

    // Mark synced_to_r2 = true and a fixed first_seen_at, then ingest duplicate under new source_key
    const map1 = readMediaMap(ws);
    const originalFirstSeen = "2026-01-01T00:00:00+08:00";
    map1.assets[filename]!.synced_to_r2 = true;
    map1.assets[filename]!.first_seen_at = originalFirstSeen;
    fs.writeFileSync(ws.paths.mediaMapFile, JSON.stringify(map1, null, 2), "utf8");

    const b2 = createRawBundleFixture({
      topic: { ...createRawBundleFixture().topic, id: "507464482" },
      media_candidates: [
        { media_id: "m1", url: u2, source_key: normalizeMediaSourceKey(u2), context: "topic_body" },
      ],
    });
    b2.topic.body_blocks = [{ type: "image", media_ref: "m1" }];

    const r2 = await fetch(`${srv.url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(b2),
    });
    expect(r2.status).toBe(200);

    const map2 = readMediaMap(ws);
    expect(map2.assets[filename]?.synced_to_r2).toBe(true);
    expect(map2.assets[filename]?.first_seen_at).toBe(originalFirstSeen);
    expect(map2.assets[filename]?.source_keys).toContain(normalizeMediaSourceKey(u2));
  });
});
