import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { normalizeMediaSourceKey } from "../shared/media-key.js";
import type { PipelinePaths } from "../shared/paths.js";
import {
  CorpusFrontmatterSchema,
  ManifestIndexSchema,
} from "../shared/schemas.js";
import type {
  ManifestIndex,
  MediaMap,
  RawDoubanTopicBundle,
} from "../shared/types.js";
import {
  assertNoPrivacyLeaks,
  createTopicAnonymizer,
  scanBundlePrivacyLeaks,
  scanMarkdownPrivacyLeaks,
} from "./anonymizer.js";
import {
  cleanAllTopics,
  cleanTopicSnapshot,
  mapTabHint,
  normalizeDoubanTimestampToIso08,
} from "./cleaner.js";
import { validateCorpus } from "./validator.js";

const execFileAsync = promisify(execFile);
const PIPELINE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);

interface TempWorkspace {
  rootDir: string;
  paths: PipelinePaths;
}

const activeTempDirs: string[] = [];

afterEach(() => {
  while (activeTempDirs.length > 0) {
    const dir = activeTempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function createTempWorkspace(): TempWorkspace {
  const rootDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "feiology-cleaner-test-")
  );
  activeTempDirs.push(rootDir);

  const rawDir = path.join(rootDir, "raw", "douban");
  const mediaDir = path.join(rootDir, "local-media");
  const corpusDir = path.join(rootDir, "data", "corpus", "douban");
  const manifestDir = path.join(rootDir, "data", "manifest");
  const indexFile = path.join(manifestDir, "index.json");
  const mediaMapFile = path.join(manifestDir, "media-map.json");

  fs.mkdirSync(rawDir, { recursive: true });
  fs.mkdirSync(mediaDir, { recursive: true });
  fs.mkdirSync(corpusDir, { recursive: true });
  fs.mkdirSync(manifestDir, { recursive: true });

  fs.writeFileSync(
    indexFile,
    `${JSON.stringify({ schema_version: "1.0", updated_at: "", items: {} }, null, 2)}\n`,
    "utf8"
  );
  fs.writeFileSync(
    mediaMapFile,
    `${JSON.stringify({ schema_version: "1.0", updated_at: "", assets: {} }, null, 2)}\n`,
    "utf8"
  );

  return {
    rootDir,
    paths: {
      rootDir,
      rawDir,
      mediaDir,
      corpusDir,
      manifestDir,
      indexFile,
      mediaMapFile,
    },
  };
}

function makeBundle(
  overrides: Partial<RawDoubanTopicBundle> = {}
): RawDoubanTopicBundle {
  const topicId = overrides.topic?.id ?? "507464478";
  const base: RawDoubanTopicBundle = {
    schema_version: "1.0",
    platform: "douban",
    captured_at: "2026-12-02T22:30:00+08:00",
    capture_mode: "userscript",
    group: {
      id: "766393",
      name: "一直下小雪",
      url: "https://www.douban.com/group/766393/",
    },
    topic: {
      id: topicId,
      url: `https://www.douban.com/group/topic/${topicId}/`,
      title: "第一期节目时间线梳理",
      category_hint: "evidence",
      author: {
        id: "9001001",
        name: "发帖楼主原名",
        url: "https://www.douban.com/people/9001001/",
      },
      published_at: "2026-12-02 15:10:22",
      updated_at: "2026-12-02 16:05:00",
      ip_location: "上海",
      body_html: "<p>正文第一段。</p>",
      body_blocks: [{ type: "paragraph", text: "正文第一段。" }],
      metrics: { reply_count: 55, like_count: 88 },
    },
    comments: {
      popular: [],
      op_replies: [],
      high_like: [],
    },
    media_candidates: [],
  };

  return {
    ...base,
    ...overrides,
    group: { ...base.group, ...(overrides.group ?? {}) },
    topic: {
      ...base.topic,
      ...(overrides.topic ?? {}),
      author: { ...base.topic.author, ...(overrides.topic?.author ?? {}) },
      metrics: { ...base.topic.metrics, ...(overrides.topic?.metrics ?? {}) },
    },
    comments: {
      ...base.comments,
      ...(overrides.comments ?? {}),
    },
  };
}

function writeSnapshot(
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

function seedMediaAsset(
  ws: TempWorkspace,
  filename: string,
  sourceKey: string
): void {
  const map = JSON.parse(
    fs.readFileSync(ws.paths.mediaMapFile, "utf8")
  ) as MediaMap;
  const [sha = "a1b2c3d4e5f6", ext = "webp"] = filename.split(".");
  map.updated_at = "2026-12-02T22:30:00+08:00";
  map.assets[filename] = {
    sha256_12: sha,
    ext,
    mime: ext === "gif" ? "image/gif" : "image/webp",
    width: 1000,
    height: 800,
    bytes: 10240,
    is_animated: ext === "gif",
    source_keys: [sourceKey],
    synced_to_r2: false,
    first_seen_at: "2026-12-02T22:30:00+08:00",
  };
  fs.writeFileSync(
    ws.paths.mediaMapFile,
    JSON.stringify(map, null, 2),
    "utf8"
  );
}

describe("anonymizer.ts — Grade-A anonymization & privacy leak scanning", () => {
  it("enforces deactivated-before-OP and prevents empty-ID OP collisions", () => {
    const bundle = makeBundle({
      topic: {
        ...makeBundle().topic,
        author: { id: "", name: "空ID楼主" },
      },
      comments: {
        popular: [
          {
            cid: "c_deact_empty",
            author: { id: "", name: "该用户已注销", is_deactivated: true },
            published_at: "2026-12-02 15:20:00",
            like_count: 99,
            op_liked: false,
            text: "空ID注销用户",
            media_refs: [],
            bucket: "popular",
          },
          {
            cid: "c_deact_op_flag",
            author: {
              id: "9001001",
              name: "[已注销]",
              is_op: true,
              is_deactivated: true,
            },
            published_at: "2026-12-02 15:21:00",
            like_count: 88,
            op_liked: false,
            text: "带is_op标记但已注销",
            media_refs: [],
            bucket: "popular",
          },
        ],
        op_replies: [],
        high_like: [
          {
            cid: "c_empty_1",
            author: { id: "", name: "路人甲" },
            published_at: "2026-12-02 15:25:00",
            like_count: 40,
            op_liked: false,
            text: "第一位空ID网友",
            media_refs: [],
            bucket: "high_like",
          },
          {
            cid: "c_empty_2",
            author: { id: "", name: "路人乙" },
            published_at: "2026-12-02 15:26:00",
            like_count: 35,
            op_liked: false,
            text: "第二位空ID网友",
            media_refs: [],
            bucket: "high_like",
          },
        ],
      },
    });

    const anonymizer = createTopicAnonymizer(bundle);
    const p0 = anonymizer.anonymizeComment(bundle.comments.popular[0]!);
    const p1 = anonymizer.anonymizeComment(bundle.comments.popular[1]!);
    const h0 = anonymizer.anonymizeComment(bundle.comments.high_like[0]!);
    const h1 = anonymizer.anonymizeComment(bundle.comments.high_like[1]!);

    expect(p0.authorAlias).toBe("已注销用户");
    expect(p0.isOp).toBe(false);
    expect(p1.authorAlias).toBe("已注销用户");
    expect(p1.isOp).toBe(false);
    expect(h0.authorAlias).toBe("评论者 #001");
    expect(h1.authorAlias).toBe("评论者 #002");
  });

  it("anonymizes quotes consistently via author_id, ref_cid, and fallback author_name without leaking", () => {
    const bundle = makeBundle({
      comments: {
        popular: [
          {
            cid: "c1",
            author: { id: "u_alice", name: "敏感Alice" },
            published_at: "2026-12-02 15:20:00",
            like_count: 100,
            op_liked: false,
            text: "回复 @敏感Bob 和 @敏感Charlie",
            quote: {
              ref_cid: "c3",
              author_id: "u_bob",
              author_name: "敏感Bob",
              text: "引用Bob的发言",
            },
            media_refs: [],
            bucket: "popular",
          },
          {
            cid: "c2",
            author: { id: "u_dave", name: "敏感Dave" },
            published_at: "2026-12-02 15:22:00",
            like_count: 90,
            op_liked: false,
            text: "引用无author_id的网友两次",
            quote: {
              author_name: "神秘无ID路人",
              text: "无ID发言",
            },
            media_refs: [],
            bucket: "popular",
          },
        ],
        op_replies: [],
        high_like: [
          {
            cid: "c3",
            author: { id: "u_bob", name: "敏感Bob" },
            published_at: "2026-12-02 15:30:00",
            like_count: 60,
            op_liked: false,
            text: "Bob本人出现",
            quote: {
              ref_cid: "c4",
              text: "通过ref_cid关联的发言",
            },
            media_refs: [],
            bucket: "high_like",
          },
          {
            cid: "c4",
            author: { id: "u_charlie", name: "敏感Charlie" },
            published_at: "2026-12-02 15:35:00",
            like_count: 55,
            op_liked: false,
            text: "Charlie本人出现",
            quote: {
              author_name: "神秘无ID路人",
              text: "再次引用同名无ID路人",
            },
            media_refs: [],
            bucket: "high_like",
          },
        ],
      },
    });

    const anonymizer = createTopicAnonymizer(bundle);
    const a1 = anonymizer.anonymizeComment(bundle.comments.popular[0]!);
    const a2 = anonymizer.anonymizeComment(bundle.comments.popular[1]!);
    const a3 = anonymizer.anonymizeComment(bundle.comments.high_like[0]!);
    const a4 = anonymizer.anonymizeComment(bundle.comments.high_like[1]!);

    expect(a1.authorAlias).toBe("评论者 #001");
    expect(a1.quote?.authorAlias).toBe("评论者 #002");
    expect(a3.authorAlias).toBe("评论者 #002");
    expect(a1.text).toContain("评论者 #002");
    expect(a1.text).not.toContain("敏感Bob");
    expect(a1.text).not.toContain("敏感Charlie");
    expect(a2.quote?.authorAlias).toBe(a4.quote?.authorAlias);
    expect(a2.quote?.authorAlias).toMatch(/^评论者 #\d{3}$/);
    expect(a3.quote?.authorAlias).toBe(a4.authorAlias);
  });

  it("scrubs douban.com/people URLs, avatar URLs, raw IDs while preserving years/topicId/groupId", () => {
    const bundle = makeBundle({
      topic: {
        ...makeBundle().topic,
        id: "507464478",
        author: { id: "998877", name: "楼主" },
        body_blocks: [
          {
            type: "paragraph",
            text: "2026年帖子507464478小组766393：楼主这条同时上了最赞，见 https://www.douban.com/people/665544/ 和 https://img1.doubanio.com/icon/u665544-1.jpg 以及ID 665544 与 998877",
          },
          {
            type: "link_card",
            title: "引用 @小红帽 主页",
            url: "https://www.douban.com/people/665544/",
          },
        ],
      },
      comments: {
        popular: [
          {
            cid: "c1",
            author: { id: "665544", name: "小红帽" },
            published_at: "2026-12-02 15:20:00",
            like_count: 50,
            op_liked: false,
            text: "我的主页 https://m.douban.com/people/custom_slug_99/",
            media_refs: [],
            bucket: "popular",
          },
        ],
        op_replies: [],
        high_like: [],
      },
    });

    const anonymizer = createTopicAnonymizer(bundle);
    const blocks = anonymizer.anonymizeBodyBlocks(bundle.topic.body_blocks);
    const p0 = blocks[0];
    const card = blocks[1];

    expect(p0?.type).toBe("paragraph");
    if (p0?.type === "paragraph") {
      expect(p0.text).toContain("2026年帖子507464478小组766393");
      expect(p0.text).toContain("楼主这条同时上了最赞");
      expect(p0.text).not.toContain("douban.com/people/");
      expect(p0.text).not.toContain("doubanio.com/icon/");
      expect(p0.text).not.toContain("665544");
      expect(p0.text).not.toContain("998877");
    }

    expect(card?.type).toBe("link_card");
    if (card?.type === "link_card") {
      expect(card.title).not.toContain("小红帽");
      expect(card.url).toBe("[已脱敏链接]");
    }

    const c1 = anonymizer.anonymizeComment(bundle.comments.popular[0]!);
    expect(c1.text).not.toContain("douban.com/people/");
  });

  it("scanBundlePrivacyLeaks & scanMarkdownPrivacyLeaks catch injected leaks", () => {
    const bundle = makeBundle({
      comments: {
        popular: [
          {
            cid: "c1",
            author: { id: "556677", name: "隐私昵称Z" },
            published_at: "2026-12-02 15:20:00",
            like_count: 10,
            op_liked: false,
            text: "正常内容",
            media_refs: [],
            bucket: "popular",
          },
        ],
        op_replies: [],
        high_like: [],
      },
    });

    const leakyMd = [
      '---\nauthor_alias: "NotOP"\n---\n',
      "> **[#1] 隐私昵称Z** · `2026-12-02 15:20` · 👍 10",
      "> > 引用 **泄漏引用名**：hello",
      "> 见 https://www.douban.com/people/556677/",
      "> <img src='https://img2.doubanio.com/icon/u556677-2.jpg' data-author-id='556677'>",
    ].join("\n");

    const standaloneLeaks = scanMarkdownPrivacyLeaks(leakyMd);
    expect(standaloneLeaks.some((l) => l.kind === "douban_people_url")).toBe(
      true
    );
    expect(standaloneLeaks.some((l) => l.kind === "douban_avatar_url")).toBe(
      true
    );
    expect(
      standaloneLeaks.some((l) => l.kind === "unmasked_header_alias")
    ).toBe(true);
    expect(standaloneLeaks.some((l) => l.kind === "unmasked_quote_alias")).toBe(
      true
    );
    expect(standaloneLeaks.some((l) => l.kind === "raw_html_attribute")).toBe(
      true
    );

    const bundleLeaks = scanBundlePrivacyLeaks(leakyMd, bundle);
    expect(bundleLeaks.some((l) => l.kind === "raw_nickname")).toBe(true);
    expect(bundleLeaks.some((l) => l.kind === "raw_user_id")).toBe(true);
    expect(() => assertNoPrivacyLeaks(leakyMd, bundle)).toThrow(
      /Privacy leak detected/
    );
  });

  it("2e & protocol-less avatar: scrubs bare /people/ and /icon/ URLs and protocol-less avatar URLs", async () => {
    const ws = createTempWorkspace();
    const bundle = makeBundle({
      topic: {
        ...makeBundle().topic,
        title: "含裸链接 https://www.douban.com/people/ 和 img2.doubanio.com/icon/",
        body_blocks: [
          {
            type: "paragraph",
            text: "链接是 https://www.douban.com/people/ 还有 https://img1.doubanio.com/icon/ 以及 img1.doubanio.com/icon/u12345.jpg 结束",
          },
        ],
      },
      comments: {
        popular: [
          {
            cid: "c1",
            author: { id: "u1", name: "测试路人" },
            published_at: "2026-12-02 15:20:00",
            like_count: 10,
            op_liked: false,
            text: "见 www.douban.com/people/ 和 doubanio.com/icon/",
            media_refs: [],
            bucket: "popular",
          },
        ],
        op_replies: [],
        high_like: [],
      },
    });

    const rawPath = writeSnapshot(
      ws,
      "507464478",
      "20261202-223000.raw.json",
      bundle
    );
    const res = await cleanTopicSnapshot(rawPath, ws.paths);
    const md = fs.readFileSync(path.join(ws.rootDir, res.outputFile), "utf8");
    expect(md).not.toContain("douban.com/people/");
    expect(md).not.toContain("doubanio.com/icon/");
    expect(md).toContain("[已脱敏主页链接]");
    expect(md).toContain("[已脱敏头像]");
    expect((await validateCorpus(ws.paths)).ok).toBe(true);
  });

  it("2b & 2c: resolveQuoteAuthor without author_id/ref_cid matches OP and existing commenters without corrupting @OP mentions", () => {
    const bundle = makeBundle({
      topic: {
        ...makeBundle().topic,
        author: { id: "900001", name: "RealOpNick" },
      },
      comments: {
        popular: [
          {
            cid: "c1",
            author: { id: "555666", name: "SameNick" },
            published_at: "2026-12-02 15:20:00",
            like_count: 100,
            op_liked: false,
            text: "先出现的SameNick发言",
            media_refs: [],
            bucket: "popular",
          },
          {
            cid: "c2",
            author: { id: "777888", name: "OtherUser" },
            published_at: "2026-12-02 15:21:00",
            like_count: 80,
            op_liked: false,
            text: "回复 @RealOpNick 的话，也引用SameNick",
            quote: {
              author_name: "RealOpNick",
              text: "楼主原话",
            },
            media_refs: [],
            bucket: "popular",
          },
        ],
        op_replies: [],
        high_like: [
          {
            cid: "c3",
            author: { id: "888999", name: "ThirdUser" },
            published_at: "2026-12-02 15:22:00",
            like_count: 50,
            op_liked: false,
            text: "引用先前的SameNick和后出现的LaterSameNick",
            quote: {
              author_name: "SameNick",
              text: "SameNick的原话",
            },
            media_refs: [],
            bucket: "high_like",
          },
          {
            cid: "c4",
            author: { id: "999000", name: "FourthUser" },
            published_at: "2026-12-02 15:23:00",
            like_count: 45,
            op_liked: false,
            text: "提前引用后出现的LaterSameNick",
            quote: {
              author_name: "LaterSameNick",
              text: "LaterSameNick的原话",
            },
            media_refs: [],
            bucket: "high_like",
          },
          {
            cid: "c5",
            author: { id: "111222", name: "LaterSameNick" },
            published_at: "2026-12-02 15:24:00",
            like_count: 40,
            op_liked: false,
            text: "LaterSameNick本人评论",
            media_refs: [],
            bucket: "high_like",
          },
        ],
      },
    });

    const anonymizer = createTopicAnonymizer(bundle);
    const a1 = anonymizer.anonymizeComment(bundle.comments.popular[0]!);
    const a2 = anonymizer.anonymizeComment(bundle.comments.popular[1]!);
    const a3 = anonymizer.anonymizeComment(bundle.comments.high_like[0]!);
    const a4 = anonymizer.anonymizeComment(bundle.comments.high_like[1]!);
    const a5 = anonymizer.anonymizeComment(bundle.comments.high_like[2]!);

    expect(a2.quote?.authorAlias).toBe("OP");
    expect(a2.text).toBe("回复 OP 的话，也引用评论者 #001");
    expect(a3.quote?.authorAlias).toBe(a1.authorAlias);
    expect(a3.quote?.authorAlias).toBe("评论者 #001");
    expect(a4.quote?.authorAlias).toBe(a5.authorAlias);
  });

  it("Reviewer #1: completely anonymous quote preserves continuous commenter index without skipping", () => {
    const bundle = makeBundle({
      comments: {
        popular: [
          {
            cid: "c1",
            author: { id: "u1", name: "UserOne" },
            published_at: "2026-12-02 15:20:00",
            like_count: 10,
            op_liked: false,
            text: "第一条",
            quote: {
              text: "完全匿名的引用",
            },
            media_refs: [],
            bucket: "popular",
          },
          {
            cid: "c2",
            author: { id: "u2", name: "UserTwo" },
            published_at: "2026-12-02 15:21:00",
            like_count: 5,
            op_liked: false,
            text: "第二条",
            media_refs: [],
            bucket: "popular",
          },
        ],
        op_replies: [],
        high_like: [],
      },
    });

    const anonymizer = createTopicAnonymizer(bundle);
    const a1 = anonymizer.anonymizeComment(bundle.comments.popular[0]!);
    const a2 = anonymizer.anonymizeComment(bundle.comments.popular[1]!);

    expect(a1.authorAlias).toBe("评论者 #001");
    expect(a1.quote?.authorAlias).toBe("评论者 #002");
    expect(a2.authorAlias).toBe("评论者 #003");
  });

  it("2f: sanitizeUrl redacts link_card URLs containing raw user ID or nickname while keeping benign URLs", async () => {
    const ws = createTempWorkspace();
    const bundle = makeBundle({
      topic: {
        ...makeBundle().topic,
        author: { id: "9001001", name: "楼主敏感名" },
        body_blocks: [
          {
            type: "link_card",
            title: "含UID与昵称的外链",
            url: "https://example.com/profile?uid=6543210&nick=NonOpNick",
          },
          {
            type: "link_card",
            title: "含OP ID的外链",
            url: "https://example.com/op/9001001",
          },
          {
            type: "link_card",
            title: "正常外链",
            url: "https://example.com/article/42",
          },
        ],
      },
      comments: {
        popular: [
          {
            cid: "c1",
            author: { id: "6543210", name: "NonOpNick" },
            published_at: "2026-12-02 15:20:00",
            like_count: 20,
            op_liked: false,
            text: "普通回复",
            media_refs: [],
            bucket: "popular",
          },
        ],
        op_replies: [],
        high_like: [],
      },
    });

    const rawPath = writeSnapshot(
      ws,
      "507464478",
      "20261202-223000.raw.json",
      bundle
    );
    const res = await cleanTopicSnapshot(rawPath, ws.paths);
    const md = fs.readFileSync(path.join(ws.rootDir, res.outputFile), "utf8");

    expect(md).not.toContain("6543210");
    expect(md).not.toContain("NonOpNick");
    expect(md).not.toContain("9001001");
    expect(md).toContain("([已脱敏链接])");
    expect(md).toContain("https://example.com/article/42");
    expect((await validateCorpus(ws.paths)).ok).toBe(true);
  });

  it("2h & 2i: single-pass replacement prevents alias corruption and common-word nicknames do not false-positive against static template", async () => {
    const ws = createTempWorkspace();
    const bundle = makeBundle({
      topic: {
        ...makeBundle().topic,
        title: "普通测试帖",
        body_blocks: [
          {
            type: "paragraph",
            text: "支持 @Alice 的观点，以及 @评论 和 @active 和 @douban 的观点",
          },
        ],
      },
      comments: {
        popular: [
          {
            cid: "c1",
            author: { id: "u_alice", name: "Alice" },
            published_at: "2026-12-02 15:20:00",
            like_count: 50,
            op_liked: false,
            text: "我是Alice",
            media_refs: [],
            bucket: "popular",
          },
          {
            cid: "c2",
            author: { id: "u_pinglun", name: "评论" },
            published_at: "2026-12-02 15:21:00",
            like_count: 40,
            op_liked: false,
            text: "我的名字是评论，不是回复也不是正文或评论者",
            media_refs: [],
            bucket: "popular",
          },
          {
            cid: "c3",
            author: { id: "u_huifu", name: "回复" },
            published_at: "2026-12-02 15:22:00",
            like_count: 30,
            op_liked: false,
            text: "active状态和douban平台",
            media_refs: [],
            bucket: "popular",
          },
          {
            cid: "c4",
            author: { id: "u_active", name: "active" },
            published_at: "2026-12-02 15:23:00",
            like_count: 25,
            op_liked: false,
            text: "我是active",
            media_refs: [],
            bucket: "popular",
          },
          {
            cid: "c5",
            author: { id: "u_douban", name: "douban" },
            published_at: "2026-12-02 15:24:00",
            like_count: 20,
            op_liked: false,
            text: "我是douban",
            media_refs: [],
            bucket: "popular",
          },
          {
            cid: "c6",
            author: { id: "u_pinglunzhe", name: "评论者" },
            published_at: "2026-12-02 15:25:00",
            like_count: 15,
            op_liked: false,
            text: "我是评论者",
            media_refs: [],
            bucket: "popular",
          },
          {
            cid: "c7",
            author: { id: "u_zhengwen", name: "正文" },
            published_at: "2026-12-02 15:26:00",
            like_count: 12,
            op_liked: false,
            text: "我是正文",
            media_refs: [],
            bucket: "popular",
          },
        ],
        op_replies: [],
        high_like: [],
      },
    });

    const rawPath = writeSnapshot(
      ws,
      "507464478",
      "20261202-223000.raw.json",
      bundle
    );
    const res = await cleanTopicSnapshot(rawPath, ws.paths);
    const md = fs.readFileSync(path.join(ws.rootDir, res.outputFile), "utf8");

    expect(md).toContain(
      "支持 评论者 #001 的观点，以及 评论者 #002 和 评论者 #004 和 评论者 #005 的观点"
    );
    expect(md).not.toContain("评论者 #002者 #001");
    expect(md).toContain("## 精选评论归档");
    expect((await validateCorpus(ws.paths)).ok).toBe(true);

    // Ensure real unredacted leak of common-word nickname in user-controlled text STILL fails
    const leakedBodyMd = md.replace(
      "我是评论者 #001",
      "我是评论者 #001 且泄露了 评论"
    );
    expect(
      scanBundlePrivacyLeaks(leakedBodyMd, bundle).some(
        (l) => l.kind === "raw_nickname" && l.detail.includes('"评论"')
      )
    ).toBe(true);

    const leakedIndex = JSON.stringify({
      doc_code: "DOC-DB-507464478",
      file: res.outputFile,
      source_url: bundle.topic.url,
      title: "包含真实泄漏 douban",
      status: "active",
      first_archived_at: bundle.captured_at,
      last_archived_at: bundle.captured_at,
      capture_count: 1,
    });
    expect(
      scanBundlePrivacyLeaks(md, bundle, leakedIndex).some(
        (l) =>
          l.location === "index.json" &&
          l.kind === "raw_nickname" &&
          l.detail.includes('"douban"')
      )
    ).toBe(true);
  });

  it("n8 & n8_topic_ip: commenter nickname matching comment/topic ip_location cleans cleanly while real leaks still fail", async () => {
    const ws = createTempWorkspace();
    const bundle = makeBundle({
      topic: {
        ...makeBundle().topic,
        id: "507464501",
        title: "地区同名测试帖",
        ip_location: "广东",
        body_blocks: [{ type: "paragraph", text: "楼里提到了 四川 和 广东 的网友" }],
      },
      comments: {
        popular: [
          {
            cid: "c_sc",
            author: { id: "123456", name: "四川" },
            published_at: "2026-12-02 15:20:00",
            ip_location: "北京",
            like_count: 50,
            op_liked: false,
            text: "我是四川",
            media_refs: [],
            bucket: "popular",
          },
          {
            cid: "c_gd",
            author: { id: "234567", name: "广东" },
            published_at: "2026-12-02 15:21:00",
            ip_location: "四川",
            like_count: 40,
            op_liked: false,
            text: "回复 @四川 的看法",
            media_refs: [],
            bucket: "popular",
          },
        ],
        op_replies: [],
        high_like: [],
      },
    });

    const rawPath = writeSnapshot(
      ws,
      "507464501",
      "20261202-223000.raw.json",
      bundle
    );
    const res = await cleanTopicSnapshot(rawPath, ws.paths);
    const md = fs.readFileSync(path.join(ws.rootDir, res.outputFile), "utf8");

    expect(md).toContain('ip_location: "广东"');
    expect(md).toContain("· 四川 · 👍 40");
    expect(md).toContain("我是评论者 #001");
    expect(md).toContain("回复 评论者 #001 的看法");
    expect((await validateCorpus(ws.paths)).ok).toBe(true);

    // Unredacted "四川" or "广东" leaked into comment body, quote, or title MUST still fail scanBundlePrivacyLeaks
    const leakedCommentBody = md.replace("我是评论者 #001", "我是 四川");
    expect(
      scanBundlePrivacyLeaks(leakedCommentBody, bundle).some(
        (l) => l.kind === "raw_nickname" && l.detail.includes('"四川"')
      )
    ).toBe(true);

    const leakedTitle = md.replace(
      'title: "地区同名测试帖"',
      'title: "广东 地区同名测试帖"'
    );
    expect(
      scanBundlePrivacyLeaks(leakedTitle, bundle).some(
        (l) => l.kind === "raw_nickname" && l.detail.includes('"广东"')
      )
    ).toBe(true);
  });

  it("n7: topic.title containing a participant numeric UID scrubs to [已脱敏ID] cleanly and guards group.name collisions", async () => {
    const ws = createTempWorkspace();
    const bundle = makeBundle({
      group: {
        id: "766393",
        name: "数字8899001小组",
        url: "https://www.douban.com/group/766393/",
      },
      topic: {
        ...makeBundle().topic,
        id: "507464502",
        title: "关于数字 6543210 和 9001001 的话题讨论",
        author: { id: "9001001", name: "楼主原名" },
      },
      comments: {
        popular: [
          {
            cid: "c1",
            author: { id: "6543210", name: "User654" },
            published_at: "2026-12-02 15:20:00",
            like_count: 25,
            op_liked: false,
            text: "测试回复",
            media_refs: [],
            bucket: "popular",
          },
          {
            cid: "c2",
            author: { id: "8899001", name: "GroupNumUser" },
            published_at: "2026-12-02 15:21:00",
            like_count: 15,
            op_liked: false,
            text: "群名碰撞测试",
            media_refs: [],
            bucket: "popular",
          },
        ],
        op_replies: [],
        high_like: [],
      },
    });

    const rawPath = writeSnapshot(
      ws,
      "507464502",
      "20261202-223000.raw.json",
      bundle
    );
    const res = await cleanTopicSnapshot(rawPath, ws.paths);
    const md = fs.readFileSync(path.join(ws.rootDir, res.outputFile), "utf8");
    const index = JSON.parse(
      fs.readFileSync(ws.paths.indexFile, "utf8")
    ) as ManifestIndex;
    const indexEntry = index.items["douban_topic_507464502"];

    expect(md).toContain("关于数字 [已脱敏ID] 和 [已脱敏ID] 的话题讨论");
    expect(md).not.toContain("6543210");
    expect(md).not.toContain("9001001");
    expect(indexEntry?.title).toBe("关于数字 [已脱敏ID] 和 [已脱敏ID] 的话题讨论");
    expect((await validateCorpus(ws.paths)).ok).toBe(true);
  });

  it("n10: link_card.url with malformed percent sequences still redacts valid encoded/double-encoded nicknames", async () => {
    const ws = createTempWorkspace();
    const bundle = makeBundle({
      topic: {
        ...makeBundle().topic,
        id: "507464503",
        body_blocks: [
          {
            type: "link_card",
            title: "含异常编码的链接1",
            url: "https://example.com/u/%E0%A4%A?nick=%E5%B0%8F%E7%BA%A2",
          },
          {
            type: "link_card",
            title: "含异常编码与连续编码的链接2",
            url: "https://example.com/u/%E0%A4%E5%B0%8F%E7%BA%A2/profile",
          },
          {
            type: "link_card",
            title: "双重编码链接3",
            url: "https://example.com/u/%25E5%25B0%258F%25E7%25BA%25A2",
          },
          {
            type: "link_card",
            title: "加号空格编码链接4",
            url: "https://example.com/u?q=Alice+Bob",
          },
          {
            type: "link_card",
            title: "正常外部链接",
            url: "https://example.com/article/42",
          },
        ],
      },
      comments: {
        popular: [
          {
            cid: "c1",
            author: { id: "445566", name: "小红" },
            published_at: "2026-12-02 15:20:00",
            like_count: 10,
            op_liked: false,
            text: "普通评论",
            media_refs: [],
            bucket: "popular",
          },
          {
            cid: "c2",
            author: { id: "556677", name: "Alice Bob" },
            published_at: "2026-12-02 15:21:00",
            like_count: 8,
            op_liked: false,
            text: "第二条评论",
            media_refs: [],
            bucket: "popular",
          },
        ],
        op_replies: [],
        high_like: [],
      },
    });

    const rawPath = writeSnapshot(
      ws,
      "507464503",
      "20261202-223000.raw.json",
      bundle
    );
    const res = await cleanTopicSnapshot(rawPath, ws.paths);
    const md = fs.readFileSync(path.join(ws.rootDir, res.outputFile), "utf8");

    expect(md).not.toContain("%E5%B0%8F%E7%BA%A2");
    expect(md).not.toContain("%25E5%25B0%258F%25E7%25BA%25A2");
    expect(md).not.toContain("Alice+Bob");
    expect(md.match(/\(\[已脱敏链接\]\)/g)?.length).toBe(4);
    expect(md).toContain("https://example.com/article/42");
    expect((await validateCorpus(ws.paths)).ok).toBe(true);
  });

  it("ReDoS guard: processes adversarial 100k+ char runs across anonymizer, leak scanners, and cleanTopicSnapshot in sub-second time", async () => {
    const ws = createTempWorkspace();
    const xRun = "X".repeat(120_000);
    const dotRun = "a.".repeat(50_000);
    const slashRun = "//X".repeat(20_000);
    const unarchivedRun = "[图片未本地归档：".repeat(30_000);

    const bundle = makeBundle({
      topic: {
        ...makeBundle().topic,
        id: "507464550",
        title: `${xRun.slice(0, 100_000)} ${dotRun.slice(0, 50_000)}`,
        body_blocks: [
          { type: "paragraph", text: `${xRun} ${dotRun}` },
          { type: "paragraph", text: `${slashRun} ${unarchivedRun}` },
          {
            type: "link_card",
            title: "外链",
            url: `https://example.com/${xRun}`,
          },
        ],
      },
      comments: {
        popular: [
          {
            cid: "c_redos_1",
            author: { id: "4455667", name: "测试路人甲" },
            published_at: "2026-12-02 15:20:00",
            like_count: 10,
            op_liked: false,
            text: `${xRun} ${dotRun} ${slashRun} ${unarchivedRun}`,
            media_refs: [],
            bucket: "popular",
          },
        ],
        op_replies: [],
        high_like: [],
      },
    });

    const start = performance.now();
    const anonymizer = createTopicAnonymizer(bundle);
    const sanitizedTitle = anonymizer.sanitizeTopicTitle(bundle.topic.title);
    const sanitizedBody = anonymizer.anonymizeBodyBlocks(bundle.topic.body_blocks);
    const sanitizedComment = anonymizer.anonymizeComment(
      bundle.comments.popular[0]!
    );
    expect(sanitizedTitle.length).toBeGreaterThan(100_000);
    expect(sanitizedBody.length).toBe(3);
    expect(sanitizedComment.text.length).toBeGreaterThan(100_000);

    const syntheticMd = [
      "---",
      'author_alias: "OP"',
      "---",
      "",
      `## 正文`,
      "",
      `${xRun}`,
      `${dotRun}`,
      `${slashRun}`,
      `${unarchivedRun}`,
    ].join("\n");
    expect(scanMarkdownPrivacyLeaks(syntheticMd)).toEqual([]);
    expect(scanBundlePrivacyLeaks(syntheticMd, bundle)).toEqual([]);

    const rawPath = writeSnapshot(
      ws,
      "507464550",
      "20261202-223000.raw.json",
      bundle
    );
    const res = await cleanTopicSnapshot(rawPath, ws.paths);
    const elapsedMs = performance.now() - start;

    expect(res.topicId).toBe("507464550");
    expect(elapsedMs).toBeLessThan(800);
  });

  it("scrubs multi-subdomain, scheme-relative, bare, CJK-adjacent Douban URLs while preserving lookalike domains", () => {
    const bundle = makeBundle({
      topic: {
        ...makeBundle().topic,
        id: "507464551",
      },
    });
    const anonymizer = createTopicAnonymizer(bundle);

    const scrubbed = anonymizer.sanitizeText(
      [
        "https://www.douban.com/people/123/",
        "https://m.douban.com/people/abc/",
        "https://a.b.douban.com/people/xyz/",
        "//www.douban.com/people/456/",
        "foohttps://www.douban.com/people/123/",
        "douban.com/people/789/",
        "www.douban.com/people/101/",
        "a.b.douban.com/people/xyz/",
        "https://img1.doubanio.com/icon/u123.jpg",
        "https://a.b.doubanio.com/icon/u123.jpg",
        "//img1.doubanio.com/icon/u123.jpg",
        "img1.doubanio.com/icon/u123.jpg",
        "doubanio.com/icon/u123.jpg",
        "见www.douban.com/people/123/",
        "(img1.doubanio.com/icon/u123.jpg)",
        "（img1.doubanio.com/icon/u123.jpg）",
        "...douban.com/people/123/",
      ].join(" | ")
    );

    expect(scrubbed).not.toContain("douban.com/people/");
    expect(scrubbed).not.toContain("doubanio.com/icon/");
    expect(scrubbed).toContain("foo[已脱敏主页链接]");
    expect(scrubbed).toContain("见[已脱敏主页链接]");
    expect(scrubbed).toContain("([已脱敏头像])");
    expect(scrubbed).toContain("（[已脱敏头像]");
    expect(scrubbed).toContain("...[已脱敏主页链接]");
    expect(scanMarkdownPrivacyLeaks(scrubbed)).toEqual([]);

    const lookalikes = [
      "https://notdouban.com/people/123/",
      "https://not-douban.com/people/123/",
      "https://notdoubanio.com/icon/u123.jpg",
      "https://not-doubanio.com/icon/u123.jpg",
    ].join(" | ");
    expect(anonymizer.sanitizeText(lookalikes)).toBe(lookalikes);
    expect(anonymizer.sanitizeUrl("https://notdouban.com/people/123/")).toBe(
      "https://notdouban.com/people/123/"
    );
    expect(anonymizer.sanitizeUrl("https://not-doubanio.com/icon/u123.jpg")).toBe(
      "https://not-doubanio.com/icon/u123.jpg"
    );
    expect(scanMarkdownPrivacyLeaks(lookalikes)).toEqual([]);

    expect(
      scanMarkdownPrivacyLeaks("见www.douban.com/people/123/").some(
        (l) => l.kind === "douban_people_url"
      )
    ).toBe(true);
    expect(
      scanMarkdownPrivacyLeaks("见img1.doubanio.com/icon/u123.jpg").some(
        (l) => l.kind === "douban_avatar_url"
      )
    ).toBe(true);
  });

  it("e3: deactivated ref_cid quote carrying non-deactivated quote.author_name scrubs nickname consistently", async () => {
    const ws = createTempWorkspace();
    const bundle = makeBundle({
      topic: {
        ...makeBundle().topic,
        id: "507464552",
      },
      comments: {
        popular: [
          {
            cid: "c_deact_target",
            author: { id: "887766", name: "该用户已注销", is_deactivated: true },
            published_at: "2026-12-02 15:20:00",
            like_count: 50,
            op_liked: false,
            text: "已注销用户的原话",
            media_refs: [],
            bucket: "popular",
          },
          {
            cid: "c_reply_to_deact",
            author: { id: "112233", name: "普通回复者" },
            published_at: "2026-12-02 15:25:00",
            like_count: 20,
            op_liked: false,
            text: "回复 @旧昵称泄露名 的观点",
            quote: {
              ref_cid: "c_deact_target",
              author_name: "旧昵称泄露名",
              text: "引用 旧昵称泄露名 的话",
            },
            media_refs: [],
            bucket: "popular",
          },
        ],
        op_replies: [],
        high_like: [],
      },
    });

    const rawPath = writeSnapshot(
      ws,
      "507464552",
      "20261202-223000.raw.json",
      bundle
    );
    const res = await cleanTopicSnapshot(rawPath, ws.paths);
    const md = fs.readFileSync(path.join(ws.rootDir, res.outputFile), "utf8");

    expect(md).toContain("> > 引用 **已注销用户**：");
    expect(md).not.toContain("旧昵称泄露名");
    expect((await validateCorpus(ws.paths)).ok).toBe(true);
  });
});

describe("cleaner.ts — cleaning, dedup, media resolution, partitioning & idempotency", () => {
  it("normalizes Douban timestamps and maps tab_hint categories accurately", () => {
    expect(normalizeDoubanTimestampToIso08("2026-11-30 23:55:00")).toBe(
      "2026-11-30T23:55:00+08:00"
    );
    expect(normalizeDoubanTimestampToIso08("2026-12-02 09:30")).toBe(
      "2026-12-02T09:30:00+08:00"
    );
    expect(normalizeDoubanTimestampToIso08("2026-12-02T10:00:00+08:00")).toBe(
      "2026-12-02T10:00:00+08:00"
    );
    expect(
      normalizeDoubanTimestampToIso08(
        "2026-02-30 12:00:00",
        "2026-12-02T22:30:00+08:00"
      )
    ).toBe("2026-12-02T22:30:00+08:00");
    expect(
      normalizeDoubanTimestampToIso08(
        "2026-02-29",
        "2026-12-02T22:30:00+08:00"
      )
    ).toBe("2026-12-02T22:30:00+08:00");
    expect(normalizeDoubanTimestampToIso08("2024-02-29")).toBe(
      "2024-02-29T00:00:00+08:00"
    );

    expect(mapTabHint("不得不看")).toBe("evidence");
    expect(mapTabHint("飞学王道")).toBe("discourse");
    expect(mapTabHint("碟言碟语")).toBe("show_clip");
    expect(mapTabHint("场外舆情")).toBe("pr_watch");
    expect(mapTabHint("未知分类")).toBe("uncategorized");
    expect(mapTabHint(undefined)).toBe("uncategorized");
  });

  it("deduplicates comments (popular > op_replies > high_like), resolves rotated/fallback media, and omits broken media://", async () => {
    const ws = createTempWorkspace();
    const imgUrl1 =
      "https://nenya1.doubanio.com/view/group_topic/l/public/p111.jpg?sa_cv=abc&sa_ct=123";
    const imgFallback2 =
      "https://img2.doubanio.com/view/group_topic/l/public/p222.webp?sa_cv=old";
    seedMediaAsset(ws, "111111111111.webp", normalizeMediaSourceKey(imgUrl1));
    seedMediaAsset(
      ws,
      "222222222222.webp",
      normalizeMediaSourceKey(imgFallback2)
    );

    const sharedOp = {
      cid: "c_shared_op",
      author: { id: "9001001", name: "楼主", is_op: true },
      published_at: "2026-12-02 15:20:00",
      like_count: 300,
      op_liked: false,
      text: "楼主这条同时上了最赞和只看楼主",
      media_refs: [],
    };

    const bundle = makeBundle({
      topic: {
        ...makeBundle().topic,
        id: "507464801",
        category_hint: undefined,
        tab_hint: "飞学王道",
        published_at: "2026-11-30 23:55:00",
        author: { id: "9001001", name: "楼主" },
        body_blocks: [
          { type: "paragraph", text: "第一段正文。" },
          { type: "image", media_ref: "m1", alt: "旋转签名图" },
          { type: "image", media_ref: "m_missing", alt: "下载失败图" },
          {
            type: "link_card",
            title: "极简卡片",
            url: "https://example.com/post",
          },
        ],
      },
      media_candidates: [
        {
          media_id: "m1",
          url: "https://nenya1.doubanio.com/view/group_topic/l/public/p111.jpg?sa_cv=rotated&sa_ct=999",
          context: "topic_body",
        },
        {
          media_id: "m2",
          url: "https://nenya9.doubanio.com/dead.jpg",
          fallback_url: imgFallback2,
          context: "comment",
        },
        {
          media_id: "m_missing",
          url: "https://nenya9.doubanio.com/not-in-map.jpg",
          context: "topic_body",
        },
      ],
      comments: {
        popular: [{ ...sharedOp, bucket: "popular" }],
        op_replies: [
          { ...sharedOp, bucket: "op" },
          {
            cid: "c_op_2",
            author: { id: "9001001", name: "楼主", is_op: true },
            published_at: "2026-12-02 15:30:00",
            like_count: 10,
            op_liked: false,
            text: "仅在只看楼主",
            media_refs: ["m2", "m_missing"],
            bucket: "op",
          },
        ],
        high_like: [{ ...sharedOp, bucket: "high_like" }],
      },
    });

    const rawPath = writeSnapshot(
      ws,
      "507464801",
      "20261202-223000.raw.json",
      bundle
    );
    const result = await cleanTopicSnapshot(rawPath, ws.paths);

    expect(result.outputFile).toBe("data/corpus/douban/2026-11/db-507464801.md");
    expect(result.bucketCounts).toEqual({ popular: 1, op: 1, high_like: 0 });
    expect(result.archivedComments).toBe(2);
    expect(result.mediaHashes).toEqual([
      "111111111111.webp",
      "222222222222.webp",
    ]);

    const md = fs.readFileSync(
      path.join(ws.rootDir, result.outputFile),
      "utf8"
    );
    expect(md).toContain('category: "discourse"');
    expect(md).toContain('author_alias: "OP"');
    expect(md).toContain("![旋转签名图](media://111111111111.webp)");
    expect(md).toContain("![评论配图](media://222222222222.webp)");
    expect(md).toContain("[图片未本地归档：下载失败图]");
    expect(md).toContain("[评论图片未本地归档]");
    expect(md).not.toContain("undefined");
    expect(md).toContain("> **[OP] OP**");
    expect(md.match(/楼主这条同时上了最赞和只看楼主/g)?.length).toBe(1);

    const fmMatch = md.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    expect(fmMatch?.[1]).toBeDefined();
    const fm = parseYaml(fmMatch![1]!) as Record<string, unknown>;
    expect(CorpusFrontmatterSchema.safeParse(fm).success).toBe(true);

    const validation = await validateCorpus(ws.paths);
    expect(validation.ok).toBe(true);
    expect(validation.issues).toEqual([]);
  });

  it("cleanAllTopics selects latest snapshot, renders 0-comment topics, and is byte-for-byte idempotent", async () => {
    const ws = createTempWorkspace();
    const t1 = "2026-12-02T10:00:00+08:00";
    const t2 = "2026-12-02T18:00:00+08:00";

    writeSnapshot(
      ws,
      "507464900",
      "20261202-100000.raw.json",
      makeBundle({
        captured_at: t1,
        topic: { ...makeBundle().topic, id: "507464900", title: "第一版标题" },
      })
    );
    writeSnapshot(
      ws,
      "507464900",
      "20261202-180000.raw.json",
      makeBundle({
        captured_at: t2,
        topic: { ...makeBundle().topic, id: "507464900", title: "最终版标题" },
        comments: { popular: [], op_replies: [], high_like: [] },
      })
    );

    const r1 = await cleanAllTopics(ws.paths);
    expect(r1.cleaned.length).toBe(1);
    expect(r1.cleaned[0]?.archivedComments).toBe(0);

    const mdPath = path.join(ws.rootDir, r1.cleaned[0]!.outputFile);
    const md1 = fs.readFileSync(mdPath, "utf8");
    const idx1 = fs.readFileSync(ws.paths.indexFile, "utf8");

    expect(md1).toContain("最终版标题");
    expect(md1).not.toContain("第一版标题");

    await cleanAllTopics(ws.paths);
    await cleanAllTopics(ws.paths);

    const md3 = fs.readFileSync(mdPath, "utf8");
    const idx3 = fs.readFileSync(ws.paths.indexFile, "utf8");
    expect(md3).toBe(md1);
    expect(idx3).toBe(idx1);

    const parsedIdx = JSON.parse(idx3) as ManifestIndex;
    expect(ManifestIndexSchema.safeParse(parsedIdx).success).toBe(true);
    expect(parsedIdx.items["douban_topic_507464900"]?.capture_count).toBe(2);
    expect(parsedIdx.items["douban_topic_507464900"]?.first_archived_at).toBe(
      t1
    );
    expect(parsedIdx.items["douban_topic_507464900"]?.last_archived_at).toBe(
      t2
    );
  });

  it("cli-clean.ts handles empty/missing rawDir gracefully and cleans populated FEIOLOGY_ROOT_DIR", async () => {
    const ws = createTempWorkspace();
    fs.rmSync(ws.paths.rawDir, { recursive: true, force: true });

    const tsxBin = path.resolve(PIPELINE_DIR, "node_modules", ".bin", "tsx");
    const cliCleanPath = path.resolve(
      PIPELINE_DIR,
      "cleaner",
      "cli-clean.ts"
    );

    const emptyRun = await execFileAsync(tsxBin, [cliCleanPath], {
      cwd: PIPELINE_DIR,
      env: { ...process.env, FEIOLOGY_ROOT_DIR: ws.rootDir },
    });
    expect(emptyRun.stdout).toContain("Nothing to clean");

    writeSnapshot(
      ws,
      "507464999",
      "20261202-200000.raw.json",
      makeBundle({
        topic: { ...makeBundle().topic, id: "507464999", title: "CLI测试帖" },
      })
    );

    const populatedRun = await execFileAsync(tsxBin, [cliCleanPath], {
      cwd: PIPELINE_DIR,
      env: { ...process.env, FEIOLOGY_ROOT_DIR: ws.rootDir },
    });
    expect(populatedRun.stdout).toContain("Cleaned 1 topic(s)");
    expect(
      fs.existsSync(
        path.join(ws.paths.corpusDir, "2026-12", "db-507464999.md")
      )
    ).toBe(true);
  });

  it("Tier-5 unit checks: percent-encoded URLs, comment header backtick leaks, calendar-invalid TZ/slash dates, and deactivated non-deactivated names", async () => {
    const ws = createTempWorkspace();
    const fallback = "2026-12-02T22:30:00+08:00";

    // T5-04 unit assertions
    expect(normalizeDoubanTimestampToIso08("2026-02-30T00:00:00Z", fallback)).toBe(fallback);
    expect(normalizeDoubanTimestampToIso08("2026-02-29T12:00:00+08:00", fallback)).toBe(fallback);
    expect(normalizeDoubanTimestampToIso08("2026-04-31T00:00:00Z", fallback)).toBe(fallback);
    expect(normalizeDoubanTimestampToIso08("2026/02/30 12:00:00", fallback)).toBe(fallback);
    expect(normalizeDoubanTimestampToIso08("2026/02/29", fallback)).toBe(fallback);

    // T5-02 + T5-03 + T5-05 unit assertions
    const bundle = makeBundle({
      topic: {
        ...makeBundle().topic,
        id: "507464998",
        title: "含编码链接 https://www.douban.com/%70eople/999/",
        author: { id: "888001", name: "前楼主已注销真名", is_deactivated: true },
      },
      comments: {
        popular: [
          {
            cid: "c_u1",
            author: { id: "99887766", name: "秘密昵称Alice" },
            published_at: "秘密昵称Alice 99887766`break\nline",
            ip_location: "上海\n99887766`bad",
            like_count: 10,
            op_liked: false,
            text: "见 https://img1.doubanio.com/%69con/u999-1.jpg 与 前楼主已注销真名",
            media_refs: [],
            bucket: "popular",
          },
        ],
        op_replies: [],
        high_like: [],
      },
    });
    const rawPath = writeSnapshot(ws, "507464998", "20261202-223000.raw.json", bundle);
    const res = await cleanTopicSnapshot(rawPath, ws.paths);
    const md = fs.readFileSync(path.join(ws.rootDir, res.outputFile), "utf8");

    expect(md).not.toContain("%70eople");
    expect(md).not.toContain("%69con");
    expect(md).not.toContain("秘密昵称Alice");
    expect(md).not.toContain("99887766");
    expect(md).not.toContain("前楼主已注销真名");
    expect((await validateCorpus(ws.paths)).ok).toBe(true);
    expect(scanMarkdownPrivacyLeaks("https://www.douban.com/people%2f999/").length).toBeGreaterThan(0);
    expect(
      scanBundlePrivacyLeaks(
        md.replace("`评论者 #001 评论者 #001 break line`", "`秘密昵称Alice 99887766`"),
        bundle
      ).length
    ).toBeGreaterThan(0);
  });

  it("T5-07a & T5-07b: redacts query-param-wrapped percent-encoded Douban URLs and explicit-port Douban URLs while preserving lookalikes", async () => {
    const ws = createTempWorkspace();
    const bundle = makeBundle({
      topic: {
        ...makeBundle().topic,
        id: "507464997",
        title:
          "外链跳转 https://example.com/go?next=https%3A%2F%2Fdouban.com%2Fpeople%2F999%2F 与端口 https://www.douban.com:443/people/999/",
        body_blocks: [
          {
            type: "paragraph",
            text: [
              "bare+encoded: https://example.com/go?next=https%3A%2F%2Fdouban.com%2Fpeople%2F999%2F",
              "scheme-rel: https://example.com/go?next=%2F%2Fdouban.com%2Fpeople%2F999%2F",
              "double-enc: https://example.com/go?next=https%253A%252F%252Fdouban.com%252Fpeople%252F999%252F",
              "www-enc: https://example.com/go?next=https%3A%2F%2Fwww.douban.com%2Fpeople%2F999%2F",
              "avatar-enc: https://example.com/go?next=https%3A%2F%2Fdoubanio.com%2Ficon%2Fu999-1.jpg",
              "bare-query: ?next=https%3A%2F%2Fwww.douban.com%2Fpeople%2F999%2F",
              "port-people: https://www.douban.com:443/people/999/ http://douban.com:80/people/999/",
              "port-avatar: https://img1.doubanio.com:443/icon/u999-1.jpg",
              "lookalikes: https://example.com/go?next=https%3A%2F%2Fnotdouban.com%2Fpeople%2F999%2F https://not-douban.com:443/people/999/",
            ].join("\n"),
          },
          {
            type: "link_card",
            title: "端口外链卡片",
            url: "https://www.douban.com:443/people/999/",
          },
        ],
      },
      comments: {
        popular: [
          {
            cid: "c_t507",
            author: { id: "778899", name: "测试网友" },
            published_at: "2026-12-02 15:20:00",
            like_count: 15,
            op_liked: false,
            text: "见 https://example.com/go?next=https%3A%2F%2Fwww.douban.com%2Fpeople%2F999%2F 与 https://img1.doubanio.com:443/icon/u999-1.jpg",
            media_refs: [],
            bucket: "popular",
          },
        ],
        op_replies: [],
        high_like: [],
      },
    });

    const rawPath = writeSnapshot(ws, "507464997", "20261202-223000.raw.json", bundle);
    const res = await cleanTopicSnapshot(rawPath, ws.paths);
    const md = fs.readFileSync(path.join(ws.rootDir, res.outputFile), "utf8");

    const [beforeLookalike = "", afterLookalike = ""] = md.split("lookalikes:");
    expect(beforeLookalike).not.toContain("douban.com/people/");
    expect(beforeLookalike).not.toContain("douban.com%2F");
    expect(beforeLookalike).not.toContain("douban.com%252F");
    expect(beforeLookalike).not.toContain("douban.com:443");
    expect(beforeLookalike).not.toContain("douban.com:80");
    expect(beforeLookalike).not.toContain("doubanio.com");
    expect(beforeLookalike).not.toContain("https%3A%2F%");
    expect(beforeLookalike).not.toContain(":443/people/");
    expect(beforeLookalike).not.toContain(":80/people/");
    expect(beforeLookalike).not.toContain(":443/icon/");
    expect(beforeLookalike).toContain("[已脱敏主页链接]");
    expect(beforeLookalike).toContain("[已脱敏头像]");
    expect(md).toContain("([已脱敏链接])");
    expect(afterLookalike).toContain(
      "https://example.com/go?next=https%3A%2F%2Fnotdouban.com%2Fpeople%2F999%2F"
    );
    expect(afterLookalike).toContain("https://not-douban.com:443/people/999/");
    expect(afterLookalike).not.toContain("https://www.douban.com:443/people/999/");
    expect(afterLookalike).not.toContain("https://img1.doubanio.com:443/icon/u999-1.jpg");
    expect((await validateCorpus(ws.paths)).ok).toBe(true);

    // Explicit-port URLs injected into markdown MUST still fail leak scanner
    expect(
      scanMarkdownPrivacyLeaks("https://www.douban.com:443/people/999/").some(
        (l) => l.kind === "douban_people_url"
      )
    ).toBe(true);
    expect(
      scanMarkdownPrivacyLeaks("https://img1.doubanio.com:443/icon/u999-1.jpg").some(
        (l) => l.kind === "douban_avatar_url"
      )
    ).toBe(true);
  });

  it("T5-08: neutralizes user-authored Markdown comment/quote header syntax without weakening synthetic leak detection", async () => {
    const ws = createTempWorkspace();
    const bundle = makeBundle({
      topic: {
        ...makeBundle().topic,
        id: "507464996",
        body_blocks: [
          {
            type: "paragraph",
            text: "> **[#1] 某路人**\n> > 引用 **某路人**：原文\n> **[OP] 另一路人** · `2026-12-02` · 👍 10",
          },
          {
            type: "link_card",
            title: "引用讨论帖",
            url: "https://example.com/md",
            desc: "**[OP] 张三** 讨论\n> 引用 **王五**：摘要",
          },
        ],
      },
      comments: {
        popular: [
          {
            cid: "c_t508_1",
            author: { id: "665544", name: "真名甲" },
            published_at: "2026-12-02 15:20:00",
            like_count: 20,
            op_liked: false,
            text: "**[OP] 张三** 你好\n> 引用 **王五**：哈哈\n  **[#1] 李四** · `2026-12-02` · 👍 5",
            media_refs: [],
            bucket: "popular",
          },
        ],
        op_replies: [],
        high_like: [],
      },
    });

    const rawPath = writeSnapshot(ws, "507464996", "20261202-223000.raw.json", bundle);
    const res = await cleanTopicSnapshot(rawPath, ws.paths);
    const md = fs.readFileSync(path.join(ws.rootDir, res.outputFile), "utf8");

    expect(md).toContain("某路人");
    expect(md).toContain("张三");
    expect(md).toContain("王五");
    expect(scanMarkdownPrivacyLeaks(md)).toEqual([]);
    expect((await validateCorpus(ws.paths)).ok).toBe(true);

    // Synthetic unmasked comment/quote headers MUST still fail scanMarkdownPrivacyLeaks
    const syntheticLeaks = scanMarkdownPrivacyLeaks(
      "> **[#1] 张三**\n> > 引用 **李四**：原文"
    );
    expect(
      syntheticLeaks.some((l) => l.kind === "unmasked_header_alias")
    ).toBe(true);
    expect(
      syntheticLeaks.some((l) => l.kind === "unmasked_quote_alias")
    ).toBe(true);
  });

  it("T5-08b: normalizes \\r, \\u2028, \\u2029 line terminators and strips link_card.url newlines while catching synthetic leaks across all terminators", async () => {
    const ws = createTempWorkspace();
    const bundle = makeBundle({
      topic: {
        ...makeBundle().topic,
        id: "507464995",
        title: "标题含分隔符\r\u2028\u2029> **[#1] 张三**",
        body_blocks: [
          {
            type: "paragraph",
            text: "第一行\r> **[#1] 张三**\u2028> **[#2] 李四**\u2029> > 引用 **王五**：原文",
          },
          {
            type: "image",
            media_ref: "m_missing_1",
            alt: "图片说明\u2028> **[#1] 张三**",
          },
          {
            type: "link_card",
            title: "卡片标题\r\u2028> **[#1] 张三**",
            url: "https://example.com/a\n> **[#1] 张三**\u2028line2",
            desc: "描述\u2028> **[#1] 张三**",
            source: "来源\u2029> **[#1] 张三**",
          },
        ],
      },
      comments: {
        popular: [
          {
            cid: "c_08b",
            author: { id: "665544", name: "真名甲" },
            published_at: "2026-12-02 15:20:00\u2028> **[#1] 张三**",
            ip_location: "广东\u2029> **[#1] 张三**",
            like_count: 15,
            op_liked: false,
            text: "第一行\r**[OP] 张三**\u2028> 引用 **李四**：原文\u2029**[#1] 王五**",
            quote: {
              author_id: "778899",
              author_name: "被引用真名",
              text: "引用内容\u2028> **[#1] 张三**",
            },
            media_refs: [],
            bucket: "popular",
          },
        ],
        op_replies: [],
        high_like: [],
      },
    });

    const rawPath = writeSnapshot(ws, "507464995", "20261202-223000.raw.json", bundle);
    const res = await cleanTopicSnapshot(rawPath, ws.paths);
    const md = fs.readFileSync(path.join(ws.rootDir, res.outputFile), "utf8");

    expect(md).not.toMatch(/[\r\u2028\u2029]/);
    expect(scanMarkdownPrivacyLeaks(md)).toEqual([]);
    expect((await validateCorpus(ws.paths)).ok).toBe(true);

    for (const sep of ["\r", "\n", "\u2028", "\u2029"]) {
      const syntheticHeader = scanMarkdownPrivacyLeaks(`prefix${sep}> **[#1] 张三**`);
      expect(syntheticHeader.some((l) => l.kind === "unmasked_header_alias")).toBe(true);
      const syntheticQuote = scanMarkdownPrivacyLeaks(`prefix${sep}> > 引用 **李四**：原文`);
      expect(syntheticQuote.some((l) => l.kind === "unmasked_quote_alias")).toBe(true);
    }
  });

  it("T5-09: scopes RAW_FRONTMATTER_AUTHOR_KEY_REGEX to frontmatter and neutralizes literal data-cid/data-author-id in user text", async () => {
    const ws = createTempWorkspace();
    const bundle = makeBundle({
      topic: {
        ...makeBundle().topic,
        id: "507464994",
        title: "讨论 author_id: 123 与 <li data-cid='999'>",
        body_blocks: [
          {
            type: "paragraph",
            text: [
              "author_id: 123",
              "author_name: 路人甲",
              "author_url: https://example.com/u/1",
              '<li data-cid="999" data-author-id="888">代码片段</li>',
            ].join("\n"),
          },
        ],
      },
      comments: {
        popular: [
          {
            cid: "c_09",
            author: { id: "665544", name: "真名甲" },
            published_at: "2026-12-02 15:20:00",
            like_count: 12,
            op_liked: false,
            text: '评论贴出 <li data-cid="999" data-author-id="888"> 和\nauthor_id: 456',
            quote: {
              author_id: "778899",
              author_name: "被引用乙",
              text: '引用 <li data-cid="111" data-author-id="222">',
            },
            media_refs: [],
            bucket: "popular",
          },
        ],
        op_replies: [],
        high_like: [],
      },
    });

    const rawPath = writeSnapshot(ws, "507464994", "20261202-223000.raw.json", bundle);
    const res = await cleanTopicSnapshot(rawPath, ws.paths);
    const md = fs.readFileSync(path.join(ws.rootDir, res.outputFile), "utf8");

    expect(md).toContain("author_id: 123");
    expect(md).toContain("author_id: 456");
    expect(scanMarkdownPrivacyLeaks(md)).toEqual([]);
    expect((await validateCorpus(ws.paths)).ok).toBe(true);

    // Frontmatter author_* keys and raw unescaped HTML attributes STILL fail
    expect(
      scanMarkdownPrivacyLeaks('---\nauthor_id: "123"\nauthor_alias: "OP"\n---\n').some(
        (l) => l.kind === "raw_html_attribute"
      )
    ).toBe(true);
    expect(
      scanMarkdownPrivacyLeaks('---\nauthor_name: "abc"\nauthor_alias: "OP"\n---\n').some(
        (l) => l.kind === "raw_html_attribute"
      )
    ).toBe(true);
    expect(
      scanMarkdownPrivacyLeaks('---\nauthor_url: "https://x"\nauthor_alias: "OP"\n---\n').some(
        (l) => l.kind === "raw_html_attribute"
      )
    ).toBe(true);
    expect(
      scanMarkdownPrivacyLeaks('<li data-cid="999" data-author-id="888">').some(
        (l) => l.kind === "raw_html_attribute"
      )
    ).toBe(true);
  });

  it("T5-10: scrubs bare %2e-dot Douban URLs and triple-encoded single-slash prefixes while preserving lookalikes", async () => {
    const ws = createTempWorkspace();
    const bundle = makeBundle({
      topic: {
        ...makeBundle().topic,
        id: "507464993",
        title: "裸编码点 www.douban%2ecom/people/999/ 与三重斜杠 foo%25252Fdouban.com%25252Fpeople%25252F999%25252F",
        body_blocks: [
          {
            type: "paragraph",
            text: [
              "bare1: www.douban%2ecom/people/999/",
              "bare2: douban%2ecom/people/999/",
              "bare3: doubanio%2ecom/icon/u999-1.jpg",
              "bare4: www%2edouban%252ecom/people/999/",
              "triple1: foo%25252Fdouban.com%25252Fpeople%25252F999%25252F",
              "triple2: foo%25252Fdouban%25252ecom%25252Fpeople%25252F999%25252F",
              "safe: notdouban%2ecom/people/999/ not-douban%2ecom/people/999/ foo%25252Fnotdouban.com%25252Fpeople%25252F999%25252F",
            ].join("\n"),
          },
        ],
      },
      comments: {
        popular: [
          {
            cid: "c_t510",
            author: { id: "665544", name: "真名甲" },
            published_at: "2026-12-02 15:20:00",
            like_count: 10,
            op_liked: false,
            text: "评论 www.douban%2ecom/people/999/ 与 foo%25252Fdouban.com%25252Fpeople%25252F999%25252F",
            media_refs: [],
            bucket: "popular",
          },
        ],
        op_replies: [],
        high_like: [],
      },
    });

    const rawPath = writeSnapshot(ws, "507464993", "20261202-223000.raw.json", bundle);
    const res = await cleanTopicSnapshot(rawPath, ws.paths);
    const md = fs.readFileSync(path.join(ws.rootDir, res.outputFile), "utf8");

    const [redactedPart = "", safePart = ""] = md.split("safe:");
    expect(redactedPart).not.toContain("douban%2ecom");
    expect(redactedPart).not.toContain("douban%252ecom");
    expect(redactedPart).not.toContain("douban%25252ecom");
    expect(redactedPart).not.toContain("doubanio%2ecom");
    expect(redactedPart).not.toContain("douban.com%25252F");
    expect(redactedPart).toContain("[已脱敏主页链接]");
    expect(redactedPart).toContain("[已脱敏头像]");
    expect(safePart).toContain("notdouban%2ecom/people/999/");
    expect(safePart).toContain("not-douban%2ecom/people/999/");
    expect(safePart).toContain("foo%25252Fnotdouban.com%25252Fpeople%25252F999%25252F");
    expect(scanMarkdownPrivacyLeaks(md)).toEqual([]);
    expect((await validateCorpus(ws.paths)).ok).toBe(true);
  });

  it("does not corrupt prose numbers or domain terms when commenters use nicknames like '00', '飞飞', '救命', or single-emoji '🪐'", async () => {
    const ws = createTempWorkspace();
    const bundle = makeBundle({
      topic: {
        ...makeBundle().topic,
        id: "507464994",
        title: "时间线梳理",
        body_blocks: [
          {
            type: "paragraph",
            text: "2007年卖了600万，2008年飞飞资源暴涨，救命🪐！同时提醒 @00 和 @飞飞 别泄露隐私。",
          },
        ],
      },
      comments: {
        popular: [
          {
            cid: "c_num",
            author: { id: "7771001", name: "00" },
            published_at: "2026-12-03 00:20:00",
            like_count: 50,
            op_liked: false,
            text: "2008年真的离谱，飞飞太能演了",
            media_refs: [],
            bucket: "popular",
          },
          {
            cid: "c_domain",
            author: { id: "7771002", name: "飞飞" },
            published_at: "2026-12-03 00:21:00",
            like_count: 45,
            op_liked: false,
            text: "救命🪐，确实是2007年",
            media_refs: [],
            bucket: "popular",
          },
          {
            cid: "c_emoji",
            author: { id: "7771003", name: "🪐" },
            published_at: "2026-12-03 00:22:00",
            like_count: 40,
            op_liked: false,
            text: "同意楼上",
            quote: {
              ref_cid: "c_jm",
              author_id: "7771004",
              author_name: "救命",
              text: "救命啊",
            },
            media_refs: [],
            bucket: "popular",
          },
        ],
        op_replies: [],
        high_like: [],
      },
    });

    const rawPath = writeSnapshot(ws, "507464994", "20261203-100000.raw.json", bundle);
    const res = await cleanTopicSnapshot(rawPath, ws.paths);
    const md = fs.readFileSync(path.join(ws.rootDir, res.outputFile), "utf8");

    // Prose numbers, domain names, common words, and emojis are preserved intact
    expect(md).toContain("2007年卖了600万，2008年飞飞资源暴涨，救命🪐！");
    expect(md).toContain("2008年真的离谱，飞飞太能演了");
    // Explicit @mentions and all author/quote headers are still anonymized
    expect(md).toContain("同时提醒 评论者 #001 和 评论者 #002 别泄露隐私。");
    expect(md).toContain("**[#1] 评论者 #001**");
    expect(md).toContain("**[#2] 评论者 #002**");
    expect(md).toContain("**[#3] 评论者 #003**");
    expect(md).toContain("引用 **评论者 #004**");
    expect(scanBundlePrivacyLeaks(md, bundle)).toEqual([]);
    expect((await validateCorpus(ws.paths)).ok).toBe(true);
  });
});
