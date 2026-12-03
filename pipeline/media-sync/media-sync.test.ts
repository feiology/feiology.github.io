import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { MediaMap } from "../shared/types.js";
import {
  IMMUTABLE_CACHE_CONTROL,
  buildObjectKey,
  loadR2Config,
  syncMediaToR2,
  type R2UploadParams,
  type R2Uploader,
} from "./r2-sync.js";

const tempDirs: string[] = [];

function createTempMediaWorkspace(assets: MediaMap["assets"]): {
  rootDir: string;
  mediaDir: string;
  mediaMapFile: string;
} {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "feiology-r2-sync-"));
  tempDirs.push(rootDir);
  const mediaDir = path.join(rootDir, "local-media");
  const manifestDir = path.join(rootDir, "data", "manifest");
  fs.mkdirSync(mediaDir, { recursive: true });
  fs.mkdirSync(manifestDir, { recursive: true });
  const mediaMapFile = path.join(manifestDir, "media-map.json");
  const map: MediaMap = {
    schema_version: "1.0",
    updated_at: "2026-12-03T10:00:00+08:00",
    assets,
  };
  fs.writeFileSync(mediaMapFile, JSON.stringify(map, null, 2), "utf8");
  return { rootDir, mediaDir, mediaMapFile };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("media-sync/r2-sync", () => {
  it("supports --dry-run without R2 credentials and reports pending bytes without modifying media-map.json", async () => {
    const ws = createTempMediaWorkspace({
      "aaaaaaaaaaaa.webp": {
        sha256_12: "aaaaaaaaaaaa",
        ext: "webp",
        mime: "image/webp",
        width: 800,
        height: 600,
        bytes: 10,
        is_animated: false,
        source_keys: ["douban:test:p1"],
        synced_to_r2: false,
        first_seen_at: "2026-12-03T10:00:00+08:00",
      },
      "bbbbbbbbbbbb.gif": {
        sha256_12: "bbbbbbbbbbbb",
        ext: "gif",
        mime: "image/gif",
        bytes: 5,
        is_animated: true,
        source_keys: ["douban:test:p2"],
        synced_to_r2: true,
        first_seen_at: "2026-12-03T10:00:00+08:00",
      },
    });
    fs.writeFileSync(path.join(ws.mediaDir, "aaaaaaaaaaaa.webp"), Buffer.alloc(1024, 1));
    const mapBefore = fs.readFileSync(ws.mediaMapFile, "utf8");

    const res = await syncMediaToR2({
      paths: { rootDir: ws.rootDir },
      dryRun: true,
      env: {},
    });

    expect(res.dryRun).toBe(true);
    expect(res.totalAssets).toBe(2);
    expect(res.pendingCount).toBe(1);
    expect(res.alreadySynced).toBe(1);
    expect(res.totalPendingBytes).toBe(1024);
    expect(res.uploaded).toBe(0);
    expect(res.manifestUpdated).toBe(false);
    expect(fs.readFileSync(ws.mediaMapFile, "utf8")).toBe(mapBefore);
  });

  it("uploads pending files with immutable Cache-Control, skips existing remote keys, and atomically flips synced_to_r2", async () => {
    const ws = createTempMediaWorkspace({
      "111111111111.webp": {
        sha256_12: "111111111111",
        ext: "webp",
        mime: "image/webp",
        bytes: 16,
        is_animated: false,
        source_keys: ["douban:test:p1"],
        synced_to_r2: false,
        first_seen_at: "2026-12-03T10:00:00+08:00",
      },
      "222222222222.gif": {
        sha256_12: "222222222222",
        ext: "gif",
        mime: "image/gif",
        bytes: 32,
        is_animated: true,
        source_keys: ["douban:test:p2"],
        synced_to_r2: false,
        first_seen_at: "2026-12-03T10:00:00+08:00",
      },
    });
    fs.writeFileSync(path.join(ws.mediaDir, "111111111111.webp"), Buffer.from("webp-bytes"));
    fs.writeFileSync(path.join(ws.mediaDir, "222222222222.gif"), Buffer.from("gif-bytes"));

    const uploadedCalls: R2UploadParams[] = [];
    const mockUploader: R2Uploader = {
      async exists(key) {
        return key === "222222222222.gif";
      },
      async upload(params) {
        uploadedCalls.push(params);
      },
    };

    const res = await syncMediaToR2({
      paths: { rootDir: ws.rootDir },
      uploader: mockUploader,
    });

    expect(res.uploaded).toBe(1);
    expect(res.skippedExisting).toBe(1);
    expect(res.failed).toBe(0);
    expect(res.manifestUpdated).toBe(true);
    expect(uploadedCalls).toHaveLength(1);
    expect(uploadedCalls[0]).toMatchObject({
      key: "111111111111.webp",
      contentType: "image/webp",
      cacheControl: IMMUTABLE_CACHE_CONTROL,
    });

    const updatedMap = JSON.parse(fs.readFileSync(ws.mediaMapFile, "utf8")) as MediaMap;
    expect(updatedMap.assets["111111111111.webp"]?.synced_to_r2).toBe(true);
    expect(updatedMap.assets["222222222222.gif"]?.synced_to_r2).toBe(true);
  });

  it("isolates individual upload failures and does not mark failed items as synced_to_r2", async () => {
    const ws = createTempMediaWorkspace({
      "333333333333.webp": {
        sha256_12: "333333333333",
        ext: "webp",
        mime: "image/webp",
        bytes: 8,
        is_animated: false,
        source_keys: ["douban:test:p3"],
        synced_to_r2: false,
        first_seen_at: "2026-12-03T10:00:00+08:00",
      },
      "444444444444.webp": {
        sha256_12: "444444444444",
        ext: "webp",
        mime: "image/webp",
        bytes: 8,
        is_animated: false,
        source_keys: ["douban:test:p4"],
        synced_to_r2: false,
        first_seen_at: "2026-12-03T10:00:00+08:00",
      },
    });
    fs.writeFileSync(path.join(ws.mediaDir, "333333333333.webp"), Buffer.from("ok"));
    fs.writeFileSync(path.join(ws.mediaDir, "444444444444.webp"), Buffer.from("fail"));

    const mockUploader: R2Uploader = {
      async exists() {
        return false;
      },
      async upload(params) {
        if (params.key === "444444444444.webp") {
          throw new Error("Simulated R2 503");
        }
      },
    };

    const res = await syncMediaToR2({
      paths: { rootDir: ws.rootDir },
      uploader: mockUploader,
    });

    expect(res.uploaded).toBe(1);
    expect(res.failed).toBe(1);
    expect(res.failures[0]?.filename).toBe("444444444444.webp");

    const updatedMap = JSON.parse(fs.readFileSync(ws.mediaMapFile, "utf8")) as MediaMap;
    expect(updatedMap.assets["333333333333.webp"]?.synced_to_r2).toBe(true);
    expect(updatedMap.assets["444444444444.webp"]?.synced_to_r2).toBe(false);
  });

  it("validates required R2 env vars and normalizes object key prefixes", () => {
    const ws = createTempMediaWorkspace({});
    expect(() => loadR2Config(ws.rootDir, {})).toThrow(/R2_ACCOUNT_ID/);

    const cfg = loadR2Config(ws.rootDir, {
      R2_ACCOUNT_ID: "acc123",
      R2_ACCESS_KEY_ID: "key123",
      R2_SECRET_ACCESS_KEY: "sec123",
      R2_BUCKET_NAME: "feiology-media",
      R2_KEY_PREFIX: "/v1/",
    });
    expect(cfg.endpoint).toBe("https://acc123.r2.cloudflarestorage.com");
    expect(buildObjectKey("abcdef123456.webp", cfg.keyPrefix)).toBe(
      "v1/abcdef123456.webp"
    );
  });
});
