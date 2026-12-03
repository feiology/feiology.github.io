import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import type {
  ManifestIndex,
  MediaMap,
  RawDoubanTopicBundle,
} from "../shared/types.js";
import { createRawBundleFixture } from "./helpers/bundle-fixture.js";
import {
  loadCleaner,
  loadSharedMediaKey,
  loadSharedSchemas,
} from "./helpers/pipeline-api.js";
import { createTempWorkspace, type TempWorkspace } from "./helpers/temp-workspace.js";

const activeWorkspaces: TempWorkspace[] = [];

afterEach(async () => {
  while (activeWorkspaces.length > 0) {
    await activeWorkspaces.pop()?.cleanup();
  }
});

function writeRawSnapshot(
  ws: TempWorkspace,
  topicId: string,
  filename: string,
  bundle: RawDoubanTopicBundle
): string {
  const dir = path.join(ws.paths.rawDir, topicId);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, filename);
  fs.writeFileSync(filePath, JSON.stringify(bundle, null, 2), "utf8");
  return filePath;
}

function seedMediaMapEntry(
  ws: TempWorkspace,
  filename: string,
  sourceKey: string
): void {
  const map = JSON.parse(
    fs.readFileSync(ws.paths.mediaMapFile, "utf8")
  ) as MediaMap;
  const sha = filename.split(".")[0] ?? "a1b2c3d4e5f6";
  const ext = filename.split(".")[1] ?? "webp";
  map.updated_at = "2026-12-02T22:35:00+08:00";
  map.assets[filename] = {
    sha256_12: sha,
    ext,
    mime: ext === "gif" ? "image/gif" : "image/webp",
    width: 800,
    height: 600,
    bytes: 12345,
    is_animated: ext === "gif",
    source_keys: [sourceKey],
    synced_to_r2: false,
    first_seen_at: "2026-12-02T22:30:00+08:00",
  };
  fs.writeFileSync(ws.paths.mediaMapFile, JSON.stringify(map, null, 2), "utf8");
}

function parseMarkdownFrontmatter(md: string): {
  frontmatter: Record<string, unknown>;
  body: string;
} {
  const match = md.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!match || !match[1] || match[2] === undefined) {
    throw new Error("Markdown file is missing valid YAML frontmatter delimiters");
  }
  return {
    frontmatter: parseYaml(match[1]) as Record<string, unknown>,
    body: match[2],
  };
}

describe("E6 — Cleaner Pipeline, Grade-A Anonymization, Comment Dedup & Markdown/Manifest Rendering", () => {
  // Tier 1: T1-E6-01..05
  it("T1-E6-01: assigns deterministic OP / 已注销用户 / 评论者 #001 aliases across comments & quotes with zero leak", async () => {
    const ws = createTempWorkspace();
    activeWorkspaces.push(ws);
    const { cleanTopicSnapshot } = await loadCleaner();

    const bundle = createRawBundleFixture({
      comments: {
        popular: [
          {
            cid: "c1",
            author: {
              id: "u_alice",
              name: "秘密昵称Alice",
              url: "https://www.douban.com/people/u_alice/",
            },
            published_at: "2026-12-02 15:20:00",
            ip_location: "广东",
            like_count: 625,
            op_liked: true,
            text: "最赞评论内容",
            quote: {
              ref_cid: "c0",
              author_id: "u_bob",
              author_name: "秘密昵称Bob",
              text: "被引用Bob的发言",
            },
            media_refs: [],
            bucket: "popular",
          },
        ],
        op_replies: [
          {
            cid: "c2",
            author: {
              id: "9001001",
              name: "发帖楼主原名",
              is_op: true,
            },
            published_at: "2026-12-02 15:30:00",
            like_count: 48,
            op_liked: false,
            text: "楼主回应内容",
            media_refs: [],
            bucket: "op",
          },
        ],
        high_like: [
          {
            cid: "c3",
            author: { id: "u_bob", name: "秘密昵称Bob" },
            published_at: "2026-12-02 15:40:00",
            like_count: 89,
            op_liked: false,
            text: "Bob的高赞回应",
            media_refs: [],
            bucket: "high_like",
          },
          {
            cid: "c4",
            author: { id: "", name: "该用户已注销", is_deactivated: true },
            published_at: "2026-12-02 15:50:00",
            like_count: 35,
            op_liked: false,
            text: "注销用户发言",
            media_refs: [],
            bucket: "high_like",
          },
        ],
      },
    });

    const rawPath = writeRawSnapshot(
      ws,
      "507464478",
      "20261202-223000.raw.json",
      bundle
    );
    const result = await cleanTopicSnapshot(rawPath, ws.paths);
    const md = fs.readFileSync(
      path.join(ws.rootDir, result.outputFile),
      "utf8"
    );

    expect(md).toContain("评论者 #001");
    expect(md).toContain("评论者 #002");
    expect(md).toContain("OP");
    expect(md).toContain("已注销用户");

    // Zero privacy leak assertions
    expect(md).not.toContain("秘密昵称Alice");
    expect(md).not.toContain("秘密昵称Bob");
    expect(md).not.toContain("u_alice");
    expect(md).not.toContain("u_bob");
    expect(md).not.toContain("发帖楼主原名");
    expect(md).not.toContain("9001001");
    expect(md).not.toContain("douban.com/people/");
  });

  it("T1-E6-02: deduplicates comments by cid (popular > op_replies > high_like) and preserves OP badge in popular", async () => {
    const ws = createTempWorkspace();
    activeWorkspaces.push(ws);
    const { cleanTopicSnapshot } = await loadCleaner();

    const opComment = {
      cid: "cid_shared_op",
      author: { id: "9001001", name: "楼主", is_op: true },
      published_at: "2026-12-02 16:00:00",
      like_count: 200,
      op_liked: false,
      text: "楼主这条同时上了最赞和只看楼主",
      media_refs: [],
    };
    const sharedOther = {
      cid: "cid_shared_user",
      author: { id: "u_99", name: "网友99" },
      published_at: "2026-12-02 16:10:00",
      like_count: 150,
      op_liked: false,
      text: "这条同时出现在最赞和首页高赞",
      media_refs: [],
    };

    const bundle = createRawBundleFixture({
      comments: {
        popular: [
          { ...opComment, bucket: "popular" },
          { ...sharedOther, bucket: "popular" },
        ],
        op_replies: [
          { ...opComment, bucket: "op" },
          {
            cid: "cid_op_only",
            author: { id: "9001001", name: "楼主", is_op: true },
            published_at: "2026-12-02 16:20:00",
            like_count: 12,
            op_liked: false,
            text: "仅在只看楼主的回应",
            media_refs: [],
            bucket: "op",
          },
        ],
        high_like: [
          { ...opComment, bucket: "high_like" },
          { ...sharedOther, bucket: "high_like" },
          {
            cid: "cid_hl_only",
            author: { id: "u_100", name: "网友100" },
            published_at: "2026-12-02 16:30:00",
            like_count: 75,
            op_liked: false,
            text: "仅在高赞区的回应",
            media_refs: [],
            bucket: "high_like",
          },
        ],
      },
    });

    const rawPath = writeRawSnapshot(
      ws,
      "507464478",
      "20261202-223000.raw.json",
      bundle
    );
    const result = await cleanTopicSnapshot(rawPath, ws.paths);
    expect(result.bucketCounts).toEqual({ popular: 2, op: 1, high_like: 1 });
    expect(result.archivedComments).toBe(4);

    const md = fs.readFileSync(
      path.join(ws.rootDir, result.outputFile),
      "utf8"
    );
    expect(md.match(/楼主这条同时上了最赞和只看楼主/g)?.length).toBe(1);
    expect(md.match(/这条同时出现在最赞和首页高赞/g)?.length).toBe(1);
    expect(md).toContain("OP");
  });

  it("T1-E6-03: renders valid YAML Frontmatter, media:// links, and 3 comment sections to YYYY-MM/db-<id>.md", async () => {
    const ws = createTempWorkspace();
    activeWorkspaces.push(ws);
    const { cleanTopicSnapshot } = await loadCleaner();
    const { normalizeMediaSourceKey } = await loadSharedMediaKey();
    const { CorpusFrontmatterSchema } = await loadSharedSchemas();

    const imgUrl =
      "https://nenya1.doubanio.com/view/group_topic/l/public/p12345.jpg?sa_cv=1";
    const sourceKey = normalizeMediaSourceKey(imgUrl);
    seedMediaMapEntry(ws, "a1b2c3d4e5f6.webp", sourceKey);

    const bundle = createRawBundleFixture({
      topic: {
        ...createRawBundleFixture().topic,
        published_at: "2026-12-02 15:10:22",
        body_blocks: [
          { type: "paragraph", text: "正文考据第一段。" },
          { type: "image", media_ref: "m1", alt: "证据截图" },
          {
            type: "link_card",
            title: "关联节目切片",
            url: "https://example.com/clip",
            desc: "片段说明",
            source: "B站",
          },
        ],
      },
      media_candidates: [
        {
          media_id: "m1",
          url: imgUrl,
          source_key: sourceKey,
          context: "topic_body",
        },
      ],
      comments: {
        popular: [
          {
            cid: "p1",
            author: { id: "u1", name: "甲" },
            published_at: "2026-12-02 15:20:00",
            like_count: 100,
            op_liked: false,
            text: "最赞",
            media_refs: [],
            bucket: "popular",
          },
        ],
        op_replies: [
          {
            cid: "o1",
            author: { id: "9001001", name: "楼主", is_op: true },
            published_at: "2026-12-02 15:30:00",
            like_count: 10,
            op_liked: false,
            text: "楼主补充",
            media_refs: [],
            bucket: "op",
          },
        ],
        high_like: [
          {
            cid: "h1",
            author: { id: "u2", name: "乙" },
            published_at: "2026-12-02 15:40:00",
            like_count: 50,
            op_liked: false,
            text: "高赞",
            media_refs: [],
            bucket: "high_like",
          },
        ],
      },
    });

    const rawPath = writeRawSnapshot(
      ws,
      "507464478",
      "20261202-223000.raw.json",
      bundle
    );
    const result = await cleanTopicSnapshot(rawPath, ws.paths);
    expect(result.outputFile).toBe("data/corpus/douban/2026-12/db-507464478.md");

    const md = fs.readFileSync(
      path.join(ws.rootDir, result.outputFile),
      "utf8"
    );
    const { frontmatter, body } = parseMarkdownFrontmatter(md);
    expect(CorpusFrontmatterSchema.safeParse(frontmatter).success).toBe(true);
    expect(frontmatter.author_alias).toBe("OP");
    expect(frontmatter.comment_strategy).toBe("popular_and_op");
    expect(frontmatter.media_hashes).toContain("a1b2c3d4e5f6.webp");

    expect(body).toContain("## 正文");
    expect(body).toContain("![证据截图](media://a1b2c3d4e5f6.webp)");
    expect(body).toContain("关联节目切片");
    expect(body).toContain("## 精选评论归档");
    expect(body).toContain("### 最赞回复");
    expect(body).toContain("### 楼主回应（只看楼主）");
    expect(body).toContain("### 其他高赞热评");
  });

  it("T1-E6-04: cleanAllTopics selects latest snapshot per topic_id offline without network calls", async () => {
    const ws = createTempWorkspace();
    activeWorkspaces.push(ws);
    const { cleanAllTopics } = await loadCleaner();

    const snap1 = createRawBundleFixture({
      captured_at: "2026-12-02T10:00:00+08:00",
      topic: { ...createRawBundleFixture().topic, title: "旧快照标题" },
    });
    const snap2 = createRawBundleFixture({
      captured_at: "2026-12-02T14:00:00+08:00",
      topic: { ...createRawBundleFixture().topic, title: "最新快照标题" },
    });

    writeRawSnapshot(ws, "507464478", "20261202-100000.raw.json", snap1);
    writeRawSnapshot(ws, "507464478", "20261202-140000.raw.json", snap2);

    const res = await cleanAllTopics(ws.paths);
    expect(res.cleaned.length).toBe(1);
    const md = fs.readFileSync(
      path.join(ws.rootDir, res.cleaned[0]!.outputFile),
      "utf8"
    );
    expect(md).toContain("最新快照标题");
    expect(md).not.toContain("旧快照标题");
  });

  it("T1-E6-05: maintains data/manifest/index.json idempotently with accurate capture_count and timestamps", async () => {
    const ws = createTempWorkspace();
    activeWorkspaces.push(ws);
    const { cleanAllTopics } = await loadCleaner();
    const { ManifestIndexSchema } = await loadSharedSchemas();

    const t1 = "2026-12-02T10:00:00+08:00";
    const t2 = "2026-12-02T18:30:00+08:00";
    writeRawSnapshot(
      ws,
      "507464478",
      "20261202-100000.raw.json",
      createRawBundleFixture({ captured_at: t1 })
    );
    writeRawSnapshot(
      ws,
      "507464478",
      "20261202-183000.raw.json",
      createRawBundleFixture({ captured_at: t2 })
    );

    await cleanAllTopics(ws.paths);
    await cleanAllTopics(ws.paths);
    await cleanAllTopics(ws.paths);

    const index = JSON.parse(
      fs.readFileSync(ws.paths.indexFile, "utf8")
    ) as ManifestIndex;
    expect(ManifestIndexSchema.safeParse(index).success).toBe(true);

    const entry = index.items["douban_topic_507464478"];
    expect(entry).toBeDefined();
    expect(entry?.capture_count).toBe(2);
    expect(entry?.first_archived_at).toBe(t1);
    expect(entry?.last_archived_at).toBe(t2);
  });

  // Tier 2: T2-E6-01..05
  it("T2-E6-01: checks is_deactivated BEFORE OP and BEFORE Map even when sharing empty or OP ID", async () => {
    const ws = createTempWorkspace();
    activeWorkspaces.push(ws);
    const { cleanTopicSnapshot } = await loadCleaner();

    const bundle = createRawBundleFixture({
      topic: {
        ...createRawBundleFixture().topic,
        author: { id: "", name: "匿名/空ID楼主" },
      },
      comments: {
        popular: [
          {
            cid: "c_deact",
            author: { id: "", name: "该用户已注销", is_deactivated: true },
            published_at: "2026-12-02 15:20:00",
            like_count: 100,
            op_liked: false,
            text: "已注销用户的评论",
            media_refs: [],
            bucket: "popular",
          },
        ],
        op_replies: [],
        high_like: [],
      },
    });

    const rawPath = writeRawSnapshot(
      ws,
      "507464478",
      "20261202-223000.raw.json",
      bundle
    );
    const res = await cleanTopicSnapshot(rawPath, ws.paths);
    const md = fs.readFileSync(path.join(ws.rootDir, res.outputFile), "utf8");

    expect(md).toContain("已注销用户");
    expect(md).not.toContain("**[OP]");
  });

  it("T2-E6-02: prevents empty '' === '' OP match, isolates empty-ID commenters, and never leaks quote.author_name", async () => {
    const ws = createTempWorkspace();
    activeWorkspaces.push(ws);
    const { cleanTopicSnapshot } = await loadCleaner();

    const bundle = createRawBundleFixture({
      topic: {
        ...createRawBundleFixture().topic,
        author: { id: "", name: "空ID楼主" },
      },
      comments: {
        popular: [],
        op_replies: [],
        high_like: [
          {
            cid: "c_empty_1",
            author: { id: "", name: "路人甲" },
            published_at: "2026-12-02 16:00:00",
            like_count: 50,
            op_liked: false,
            text: "空ID路人甲评论",
            quote: {
              author_name: "绝不可泄露的被引用昵称",
              text: "无author_id的引用内容",
            },
            media_refs: [],
            bucket: "high_like",
          },
          {
            cid: "c_empty_2",
            author: { id: "", name: "路人乙" },
            published_at: "2026-12-02 16:05:00",
            like_count: 45,
            op_liked: false,
            text: "空ID路人乙评论",
            media_refs: [],
            bucket: "high_like",
          },
        ],
      },
    });

    const rawPath = writeRawSnapshot(
      ws,
      "507464478",
      "20261202-223000.raw.json",
      bundle
    );
    const res = await cleanTopicSnapshot(rawPath, ws.paths);
    const md = fs.readFileSync(path.join(ws.rootDir, res.outputFile), "utf8");

    expect(md).toContain("评论者 #001");
    expect(md).toContain("评论者 #002");
    expect(md).not.toContain("路人甲");
    expect(md).not.toContain("路人乙");
    expect(md).not.toContain("绝不可泄露的被引用昵称");
  });

  it("T2-E6-03: resolves category via category_hint > mapTabHint(tab_hint) > uncategorized", async () => {
    const ws = createTempWorkspace();
    activeWorkspaces.push(ws);
    const { cleanTopicSnapshot } = await loadCleaner();

    // Case 1: explicit category_hint overrides tab_hint
    const b1 = createRawBundleFixture({
      topic: {
        ...createRawBundleFixture().topic,
        id: "507464401",
        category_hint: "show_clip",
        tab_hint: "飞学王道",
      },
    });
    const r1 = await cleanTopicSnapshot(
      writeRawSnapshot(ws, "507464401", "20261202-100000.raw.json", b1),
      ws.paths
    );
    const fm1 = parseMarkdownFrontmatter(
      fs.readFileSync(path.join(ws.rootDir, r1.outputFile), "utf8")
    ).frontmatter;
    expect(fm1.category).toBe("show_clip");

    // Case 2: unknown tab_hint without category_hint falls back to uncategorized
    const b2 = createRawBundleFixture({
      topic: {
        ...createRawBundleFixture().topic,
        id: "507464402",
        category_hint: undefined,
        tab_hint: "未知分区名称",
      },
    });
    const r2 = await cleanTopicSnapshot(
      writeRawSnapshot(ws, "507464402", "20261202-100000.raw.json", b2),
      ws.paths
    );
    const fm2 = parseMarkdownFrontmatter(
      fs.readFileSync(path.join(ws.rootDir, r2.outputFile), "utf8")
    ).frontmatter;
    expect(fm2.category).toBe("uncategorized");
  });

  it("T2-E6-04: partitions corpus directory by published_at month (2026-11) rather than captured_at (2026-12)", async () => {
    const ws = createTempWorkspace();
    activeWorkspaces.push(ws);
    const { cleanTopicSnapshot } = await loadCleaner();

    const bundle = createRawBundleFixture({
      captured_at: "2026-12-02T01:00:00+08:00",
      topic: {
        ...createRawBundleFixture().topic,
        id: "507464490",
        published_at: "2026-11-30 23:55:00",
      },
    });

    const rawPath = writeRawSnapshot(
      ws,
      "507464490",
      "20261202-010000.raw.json",
      bundle
    );
    const res = await cleanTopicSnapshot(rawPath, ws.paths);
    expect(res.outputFile).toBe("data/corpus/douban/2026-11/db-507464490.md");
    expect(fs.existsSync(path.join(ws.rootDir, res.outputFile))).toBe(true);
  });

  it("T2-E6-05: handles topic with 0 comments across all buckets and keeps capture_count idempotent across 3 runs", async () => {
    const ws = createTempWorkspace();
    activeWorkspaces.push(ws);
    const { cleanAllTopics } = await loadCleaner();

    const bundle = createRawBundleFixture({
      comments: { popular: [], op_replies: [], high_like: [] },
    });
    writeRawSnapshot(ws, "507464478", "20261202-100000.raw.json", bundle);

    const run1 = await cleanAllTopics(ws.paths);
    await cleanAllTopics(ws.paths);
    const run3 = await cleanAllTopics(ws.paths);

    expect(run1.cleaned[0]?.archivedComments).toBe(0);
    expect(run3.cleaned[0]?.archivedComments).toBe(0);

    const index = JSON.parse(
      fs.readFileSync(ws.paths.indexFile, "utf8")
    ) as ManifestIndex;
    expect(index.items["douban_topic_507464478"]?.capture_count).toBe(1);
  });
});
