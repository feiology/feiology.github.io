import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import type {
  IngestResponse,
  MediaMap,
  RawDoubanTopicBundle,
  RawMediaCandidate,
} from "../shared/types.js";
import { createRawBundleFixture } from "./helpers/bundle-fixture.js";
import { buildAuthorPaginationHtml, buildDoubanTopicHtml } from "./helpers/dom-builder.js";
import { createStaticPng, inspectImageBuffer } from "./helpers/image-fixtures.js";
import { MockImageServer } from "./helpers/mock-image-server.js";
import {
  loadCleaner,
  loadSharedMediaKey,
  loadSharedSchemas,
  loadValidator,
  startTestReceiverServer,
  type RunningReceiverServer,
} from "./helpers/pipeline-api.js";
import {
  assertRepoUntouched,
  createTempWorkspace,
  snapshotRepoState,
  type TempWorkspace,
} from "./helpers/temp-workspace.js";
import { mountUserscriptInJsdom } from "./helpers/userscript-runner.js";
import {
  assertNoPrivacyLeaks,
  scanBundlePrivacyLeaks,
  scanIndexPrivacyLeaks,
  scanMarkdownPrivacyLeaks,
} from "../cleaner/anonymizer.js";
import { normalizeDoubanTimestampToIso08 } from "../cleaner/cleaner.js";
import { processMediaCandidates, transcodeImageBuffer } from "../receiver/media.js";

const activeWorkspaces: TempWorkspace[] = [];
const activeReceivers: RunningReceiverServer[] = [];
const activeMockServers: MockImageServer[] = [];
const activeCleanupFns: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (activeCleanupFns.length > 0) {
    const fn = activeCleanupFns.pop();
    if (fn) await fn();
  }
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

describe("Tier 5 — White-Box Adversarial Remediation & Stress Suite (T5-01..10)", () => {
  it("T5-01: aligns custom /people/<slug>/ ID priority across topic OP, comments, and quotes", async () => {
    const baseline = snapshotRepoState();
    const ws = createTempWorkspace("feiology-t5-01-");
    activeWorkspaces.push(ws);

    const srv = await startTestReceiverServer({ paths: ws.paths });
    activeReceivers.push(srv);

    // Custom /people/<slug>/ in links paired with mismatched numeric data-author-id attributes
    const baseHtml = buildDoubanTopicHtml({
      topicId: "507464601",
      title: "Custom Slug 帖子",
      author: { id: "op_custom_slug", name: "楼主定制名" },
      publishedAt: "2026-12-02 15:00:00",
      ipLocation: "上海",
      bodyBlocks: [{ type: "paragraph", text: "正文内容" }],
      popularComments: [
        {
          cid: "c1",
          author: { id: "alice_slug", name: "Alice定制名" },
          publishedAt: "2026-12-02 15:10:00",
          ipLocation: "广东",
          likeCount: 80,
          paragraphs: ["我是Alice的发言"],
        },
        {
          cid: "c2",
          author: { id: "bob_slug", name: "Bob定制名" },
          publishedAt: "2026-12-02 15:12:00",
          ipLocation: "北京",
          likeCount: 55,
          paragraphs: ["回复Alice"],
          quote: {
            refCid: "c1",
            authorId: "alice_slug",
            authorName: "Alice定制名",
            shortText: "我是Alice的发言",
          },
        },
        {
          cid: "c3",
          author: { id: "carol_slug", name: "Carol定制名" },
          publishedAt: "2026-12-02 15:15:00",
          ipLocation: "四川",
          likeCount: 40,
          paragraphs: ["引用OP"],
          quote: {
            authorId: "op_custom_slug",
            authorName: "楼主定制名",
            shortText: "楼主原帖观点",
          },
        },
      ],
      ordinaryComments: [],
    });

    // Inject numeric data-author-id attributes alongside custom /people/<slug>/ links
    const html = baseHtml
      .replace(
        '<div class="reply-quote-content" data-author-id="alice_slug" data-ref-cid="c1">',
        '<div class="reply-quote-content" data-author-id="12345678" data-ref-cid="c1">'
      )
      .replace(
        '<div class="reply-quote-content" data-author-id="op_custom_slug">',
        '<div class="reply-quote-content" data-author-id="55556666">'
      );

    const mounted = mountUserscriptInJsdom({
      html,
      url: "https://www.douban.com/group/topic/507464601/",
      receiverUrl: srv.url,
      fastTimers: true,
      fetchHandler: async () => ({
        status: 200,
        body: buildAuthorPaginationHtml({ topicId: "507464601", comments: [] }),
      }),
    });

    try {
      mounted.clickArchive();
      await mounted.waitFor(
        () => mounted.getStatusText().includes("已归档 DOC-DB-507464601"),
        4000,
        "custom-slug userscript ingest"
      );

      expect(mounted.gmRequests).toHaveLength(1);
      const sentBundle = JSON.parse(
        mounted.gmRequests[0]?.data ?? "{}"
      ) as RawDoubanTopicBundle;

      expect(sentBundle.topic.author.id).toBe("op_custom_slug");
      const c1 = sentBundle.comments.popular.find((c) => c.cid === "c1");
      const c2 = sentBundle.comments.popular.find((c) => c.cid === "c2");
      const c3 = sentBundle.comments.popular.find((c) => c.cid === "c3");

      expect(c1?.author.id).toBe("alice_slug");
      expect(c2?.quote?.author_id).toBe("alice_slug");
      expect(c3?.quote?.author_id).toBe("op_custom_slug");

      const mdPath = path.join(
        ws.paths.corpusDir,
        "2026-12",
        "db-507464601.md"
      );
      const md = fs.readFileSync(mdPath, "utf8");
      expect(md).toContain("> > 引用 **评论者 #001**：我是Alice的发言");
      expect(md).toContain("> > 引用 **OP**：楼主原帖观点");
      expect(md).not.toContain("Alice定制名");
      expect(md).not.toContain("楼主定制名");
      expect(md).not.toContain("alice_slug");
      expect(md).not.toContain("op_custom_slug");

      const { validateCorpus } = await loadValidator();
      const val = await validateCorpus(ws.paths);
      expect(val.ok).toBe(true);
    } finally {
      mounted.close();
    }

    assertRepoUntouched(baseline);
  });

  it("T5-02: redacts percent-encoded Douban profile/avatar URLs and flags encoded leaks in validator", async () => {
    const baseline = snapshotRepoState();
    const ws = createTempWorkspace("feiology-t5-02-");
    activeWorkspaces.push(ws);
    const { cleanTopicSnapshot } = await loadCleaner();
    const { validateCorpus } = await loadValidator();

    const bundle = createRawBundleFixture({
      topic: {
        ...createRawBundleFixture().topic,
        id: "507464602",
        title:
          "编码测试 https://www.douban.com/%70eople/999/ 与 https://img1.doubanio.com/%69con/u999-1.jpg",
        body_blocks: [
          {
            type: "paragraph",
            text: [
              "单次编码 https://www.douban.com/%70eople/999/",
              "斜杠编码 https://www.douban.com/people%2f999/",
              "双重编码 https://www.douban.com/%2570eople/999/",
              "三重编码 https://www.douban.com/%252570eople/999/",
              "域名后斜杠编码 https://www.douban.com%2f%70eople%2f999/",
              "头像编码 https://img1.doubanio.com/%69con/u999-1.jpg",
              "头像斜杠编码 https://img1.doubanio.com/icon%2fu999-1.jpg",
              "正常帖子带UID https://www.douban.com/group/topic/507464602/?uid=99887766",
              "仿冒域名 https://notdouban.com/%70eople/123/ https://not-douban.com/people%2f123/",
            ].join("\n"),
          },
        ],
      },
      comments: {
        popular: [
          {
            cid: "c_enc_1",
            author: { id: "99887766", name: "测试评论者" },
            published_at: "2026-12-02 15:20:00",
            like_count: 30,
            op_liked: false,
            text: "评论含 https://www.douban.com/people%2f999/ 和 https://img1.doubanio.com/icon%2fu999-1.jpg",
            quote: {
              author_id: "11223344",
              author_name: "被引用者",
              text: "引用含 https://www.douban.com/%2570eople/999/ 和 https://img1.doubanio.com/%69con/u999-1.jpg",
            },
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
      "507464602",
      "20261202-223000.raw.json",
      bundle
    );
    const res = await cleanTopicSnapshot(rawPath, ws.paths);
    const mdPath = path.join(ws.rootDir, res.outputFile);
    const md = fs.readFileSync(mdPath, "utf8");

    const [doubanSection] = md.split("仿冒域名");
    expect(doubanSection).not.toContain("%70eople");
    expect(doubanSection).not.toContain("people%2f");
    expect(doubanSection).not.toContain("%2570eople");
    expect(doubanSection).not.toContain("%252570eople");
    expect(md).not.toContain("%69con");
    expect(md).not.toContain("icon%2f");
    expect(md).not.toContain("99887766");
    expect(md).toContain("[已脱敏主页链接]");
    expect(md).toContain("[已脱敏头像]");
    expect(md).toContain("https://www.douban.com/group/topic/507464602/?uid=评论者 #001");
    expect(md).toContain("https://notdouban.com/%70eople/123/");
    expect(md).toContain("https://not-douban.com/people%2f123/");

    const val = await validateCorpus(ws.paths);
    expect(val.ok).toBe(true);

    // Injecting encoded leaks into markdown or index.json MUST be flagged
    for (const encodedLeak of [
      "https://www.douban.com/%70eople/999/",
      "https://www.douban.com/people%2f999/",
      "https://www.douban.com/%2570eople/999/",
    ]) {
      const leaks = scanMarkdownPrivacyLeaks(encodedLeak);
      expect(leaks.some((l) => l.kind === "douban_people_url")).toBe(true);
      const idxLeaks = scanIndexPrivacyLeaks(JSON.stringify({ title: encodedLeak }));
      expect(idxLeaks.some((l) => l.kind === "douban_people_url")).toBe(true);
    }

    for (const encodedAvatar of [
      "https://img1.doubanio.com/%69con/u999-1.jpg",
      "https://img1.doubanio.com/icon%2fu999-1.jpg",
    ]) {
      const leaks = scanMarkdownPrivacyLeaks(encodedAvatar);
      expect(leaks.some((l) => l.kind === "douban_avatar_url")).toBe(true);
      const idxLeaks = scanIndexPrivacyLeaks(JSON.stringify({ title: encodedAvatar }));
      expect(idxLeaks.some((l) => l.kind === "douban_avatar_url")).toBe(true);
    }

    // Tampered corpus file with encoded leak fails validateCorpus
    fs.appendFileSync(mdPath, "\nhttps://www.douban.com/%70eople/999/\n", "utf8");
    const tamperedVal = await validateCorpus(ws.paths);
    expect(tamperedVal.ok).toBe(false);
    expect(tamperedVal.issues.some((i) => i.rule === "privacy_leak")).toBe(true);

    // Linear-time safety check on 100KB repeated dot/slash/percent payload
    const start = performance.now();
    const evilText = `${"a.".repeat(30_000)} ${"//".repeat(10_000)} ${"%25".repeat(10_000)}`;
    expect(scanMarkdownPrivacyLeaks(evilText)).toEqual([]);
    expect(performance.now() - start).toBeLessThan(500);

    assertRepoUntouched(baseline);
  });

  it("T5-03: sanitizes comment.published_at & ip_location and rejects backtick-slot identity leaks", async () => {
    const baseline = snapshotRepoState();
    const ws = createTempWorkspace("feiology-t5-03-");
    activeWorkspaces.push(ws);
    const { cleanTopicSnapshot } = await loadCleaner();
    const { validateCorpus } = await loadValidator();

    const bundle = createRawBundleFixture({
      topic: {
        ...createRawBundleFixture().topic,
        id: "507464603",
      },
      comments: {
        popular: [
          {
            cid: "c_pub_leak",
            author: { id: "99887766", name: "秘密昵称Alice" },
            published_at: "秘密昵称Alice 99887766`恶意\n换行",
            ip_location: "广东\n秘密昵称Alice 99887766 `bad`",
            like_count: 66,
            op_liked: false,
            text: "正常评论",
            media_refs: [],
            bucket: "popular",
          },
          {
            cid: "c_region_user",
            author: { id: "33445566", name: "四川" },
            published_at: "2026-12-02 15:30:00",
            ip_location: "四川",
            like_count: 25,
            op_liked: false,
            text: "我是四川网友",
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
      "507464603",
      "20261202-223000.raw.json",
      bundle
    );
    const res = await cleanTopicSnapshot(rawPath, ws.paths);
    const md = fs.readFileSync(path.join(ws.rootDir, res.outputFile), "utf8");

    // Raw nickname/ID scrubbed from published_at & ip_location, single-line header without broken backticks
    expect(md).not.toContain("秘密昵称Alice");
    expect(md).not.toContain("99887766");
    expect(md).not.toContain("`bad`");
    expect(md).toContain(
      "> **[#1] 评论者 #001** · `评论者 #001 评论者 #001 恶意 换行` · 广东 评论者 #001 评论者 #001  bad · 👍 66"
    );
    // Legitimate region ip_location matching a commenter's nickname stays intact
    expect(md).toContain("> **[#2] 评论者 #002** · `2026-12-02 15:30:00` · 四川 · 👍 25");

    const val = await validateCorpus(ws.paths);
    expect(val.ok).toBe(true);

    // Manually injected raw nickname/ID inside backtick slot or non-region ip_location slot MUST be caught
    const injectedBacktickLeak = md.replace(
      "`评论者 #001 评论者 #001 恶意 换行`",
      "`秘密昵称Alice 99887766`"
    );
    const backtickLeaks = scanBundlePrivacyLeaks(injectedBacktickLeak, bundle);
    expect(backtickLeaks.some((l) => l.kind === "raw_nickname")).toBe(true);
    expect(backtickLeaks.some((l) => l.kind === "raw_user_id")).toBe(true);
    expect(() => assertNoPrivacyLeaks(injectedBacktickLeak, bundle)).toThrow(
      /Privacy leak detected/
    );

    const injectedIpLeak = md.replace("· 四川 · 👍 25", "· 秘密昵称Alice · 👍 25");
    expect(injectedIpLeak).not.toBe(md);
    const ipLeaks = scanBundlePrivacyLeaks(injectedIpLeak, bundle);
    expect(ipLeaks.some((l) => l.kind === "raw_nickname")).toBe(true);

    assertRepoUntouched(baseline);
  });

  it("T5-04: rejects calendar-invalid TZ and slash timestamps without silent month rollover", async () => {
    const baseline = snapshotRepoState();
    const ws = createTempWorkspace("feiology-t5-04-");
    activeWorkspaces.push(ws);
    const { cleanTopicSnapshot } = await loadCleaner();
    const { validateCorpus } = await loadValidator();

    const fallback = "2026-12-02T22:30:00+08:00";
    for (const invalidDate of [
      "2026-02-30T00:00:00Z",
      "2026-02-29T12:00:00+08:00",
      "2026-04-31T00:00:00Z",
      "2026/02/30 12:00:00",
      "2026/02/29",
      "2026-02-30 12:00:00 GMT",
    ]) {
      expect(normalizeDoubanTimestampToIso08(invalidDate, fallback)).toBe(
        fallback
      );
    }

    expect(normalizeDoubanTimestampToIso08("2026/12/02 09:30:00")).toBe(
      "2026-12-02T09:30:00+08:00"
    );
    expect(normalizeDoubanTimestampToIso08("2024/02/29")).toBe(
      "2024-02-29T00:00:00+08:00"
    );

    const bundle = createRawBundleFixture({
      captured_at: fallback,
      topic: {
        ...createRawBundleFixture().topic,
        id: "507464604",
        published_at: "2026-02-30T00:00:00Z",
        updated_at: "2026/02/29",
      },
    });
    const rawPath = writeRawSnapshot(
      ws,
      "507464604",
      "20261202-223000.raw.json",
      bundle
    );

    const res = await cleanTopicSnapshot(rawPath, ws.paths);
    expect(res.outputFile).toBe("data/corpus/douban/2026-12/db-507464604.md");
    const md = fs.readFileSync(path.join(ws.rootDir, res.outputFile), "utf8");
    expect(md).toContain(`published_at: "${fallback}"`);
    expect(md).not.toContain("2026-03-");
    expect(md).not.toContain("updated_at:");

    expect((await validateCorpus(ws.paths)).ok).toBe(true);
    assertRepoUntouched(baseline);
  });

  it("T5-05: scrubs non-deactivated author.name on deactivated OP and deactivated commenters across unquoted mentions", async () => {
    const baseline = snapshotRepoState();
    const ws = createTempWorkspace("feiology-t5-05-");
    activeWorkspaces.push(ws);
    const { cleanTopicSnapshot } = await loadCleaner();
    const { validateCorpus } = await loadValidator();

    const bundle = createRawBundleFixture({
      topic: {
        ...createRawBundleFixture().topic,
        id: "507464605",
        author: {
          id: "888001",
          name: "前楼主已注销真名",
          url: "https://www.douban.com/people/888001/",
          is_op: true,
          is_deactivated: true,
        },
        body_blocks: [
          {
            type: "paragraph",
            text: "正文提及 前楼主已注销真名 和 前评论者真名 的发言",
          },
        ],
      },
      comments: {
        popular: [
          {
            cid: "c_deact_user",
            author: {
              id: "",
              name: "前评论者真名",
              is_deactivated: true,
            },
            published_at: "2026-12-02 15:20:00",
            like_count: 45,
            op_liked: false,
            text: "我是已注销评论者",
            media_refs: [],
            bucket: "popular",
          },
          {
            cid: "c_mention",
            author: { id: "112233", name: "正常回复者" },
            published_at: "2026-12-02 15:25:00",
            like_count: 20,
            op_liked: false,
            text: "回复 @前评论者真名 和 前评论者真名 以及 @前楼主已注销真名 / 前楼主已注销真名 (ID 888001)",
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
      "507464605",
      "20261202-223000.raw.json",
      bundle
    );
    const res = await cleanTopicSnapshot(rawPath, ws.paths);
    const md = fs.readFileSync(path.join(ws.rootDir, res.outputFile), "utf8");

    expect(md).toContain("**[#1] 已注销用户**");
    expect(md).not.toContain("前楼主已注销真名");
    expect(md).not.toContain("前评论者真名");
    expect(md).not.toContain("888001");
    expect((await validateCorpus(ws.paths)).ok).toBe(true);

    // Manually leaking either deactivated author's raw name MUST fail scanBundlePrivacyLeaks
    for (const leakedName of ["前楼主已注销真名", "前评论者真名"]) {
      const leaks = scanBundlePrivacyLeaks(
        md.replace("我是已注销评论者", `泄露 ${leakedName}`),
        bundle
      );
      expect(
        leaks.some(
          (l) => l.kind === "raw_nickname" && l.detail.includes(leakedName)
        )
      ).toBe(true);
    }

    assertRepoUntouched(baseline);
  });

  it("T5-06: stresses chunked >20MB 413, media limits/timeouts, same-bundle dedup, >16383px tall WebP, whitespace title, and corrupt snapshot resilience", async () => {
    const baseline = snapshotRepoState();
    const ws = createTempWorkspace("feiology-t5-06-");
    activeWorkspaces.push(ws);
    const srv = await startTestReceiverServer({ paths: ws.paths });
    activeReceivers.push(srv);
    const { normalizeMediaSourceKey } = await loadSharedMediaKey();
    const { RawDoubanTopicBundleSchema, MediaMapSchema } =
      await loadSharedSchemas();
    const { cleanAllTopics } = await loadCleaner();
    const { validateCorpus } = await loadValidator();

    // 1. Chunked POST > 20MB without Content-Length -> HTTP 413, zero raw files written
    const chunkedStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        `${srv.url}/api/ingest/douban`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Transfer-Encoding": "chunked",
          },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        }
      );
      req.on("error", () => {
        // Receiver may close socket immediately after sending 413
      });
      const bigChunk = Buffer.alloc(1024 * 1024, "a");
      for (let i = 0; i < 21; i++) {
        if (!req.destroyed) {
          req.write(bigChunk);
        }
      }
      if (!req.destroyed) {
        req.end();
      }
      setTimeout(() => reject(new Error("Chunked 413 test timed out")), 5000);
    }).catch((err) => {
      throw err;
    });
    expect(chunkedStatus).toBe(413);
    expect(fs.readdirSync(ws.paths.rawDir)).toEqual([]);

    // 2. Whitespace-only topic.title rejected by RawDoubanTopicBundleSchema & HTTP 400 (not 500)
    const wsTitleBundle = createRawBundleFixture({
      topic: { ...createRawBundleFixture().topic, id: "507464606", title: "   \t\n  " },
    });
    expect(RawDoubanTopicBundleSchema.safeParse(wsTitleBundle).success).toBe(false);
    const badTitleRes = await fetch(`${srv.url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(wsTitleBundle),
    });
    expect(badTitleRes.status).toBe(400);

    // 3. processMediaCandidates failure isolation: hang timeout, big Content-Length, big stream, empty body, file://
    const stressServer = http.createServer((req, res) => {
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (pathname === "/hang.png") {
        // Intentionally never respond
        return;
      }
      if (pathname === "/big-header.png") {
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Content-Length": String(10_000_000),
        });
        res.end(Buffer.from("small"));
        return;
      }
      if (pathname === "/big-stream.png") {
        res.writeHead(200, { "Content-Type": "image/png" });
        res.write(Buffer.alloc(4096, 1));
        res.end(Buffer.alloc(4096, 2));
        return;
      }
      if (pathname === "/empty.png") {
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(Buffer.alloc(0));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) =>
      stressServer.listen(0, "127.0.0.1", () => resolve())
    );
    activeCleanupFns.push(
      () =>
        new Promise<void>((resolve, reject) =>
          stressServer.close((err) => (err ? reject(err) : resolve()))
        )
    );
    const stressAddr = stressServer.address() as { port: number };
    const stressBase = `http://127.0.0.1:${stressAddr.port}`;

    const badCandidates: RawMediaCandidate[] = [
      { media_id: "m_hang", url: `${stressBase}/hang.png`, context: "topic_body" },
      { media_id: "m_hdr", url: `${stressBase}/big-header.png`, context: "topic_body" },
      { media_id: "m_stm", url: `${stressBase}/big-stream.png`, context: "topic_body" },
      { media_id: "m_emp", url: `${stressBase}/empty.png`, context: "topic_body" },
      { media_id: "m_file", url: "file:///etc/passwd", context: "topic_body" },
    ];
    const failResult = await processMediaCandidates(badCandidates, ws.paths, {
      timeoutMs: 80,
      maxBytes: 1024,
    });
    expect(failResult.stats).toEqual({
      total: 5,
      downloaded: 0,
      deduplicated: 0,
      failed: 5,
    });

    // 4. Extreme tall screenshot (1000x17000 > WebP 16383px limit) + same-bundle duplicate bytes
    const tallPng = await sharp({
      create: {
        width: 1000,
        height: 17000,
        channels: 3,
        background: { r: 240, g: 240, b: 240 },
      },
    })
      .png()
      .toBuffer();
    const tallWebp = await transcodeImageBuffer(tallPng);
    expect(tallWebp.ext).toBe("webp");
    expect(tallWebp.height).toBeLessThanOrEqual(16383);
    const tallMeta = await inspectImageBuffer(tallWebp.buffer);
    expect(tallMeta.format).toBe("webp");
    expect(tallMeta.height).toBeLessThanOrEqual(16383);

    const dupPng = await createStaticPng(600, 400, { r: 30, g: 90, b: 150 });
    const imgSrv = new MockImageServer();
    await imgSrv.start();
    activeMockServers.push(imgSrv);
    imgSrv.setRoute("/view/group_topic/l/public/dup1.png", {
      contentType: "image/png",
      body: dupPng,
    });
    imgSrv.setRoute("/view/group_topic/l/public/dup2.png", {
      contentType: "image/png",
      body: dupPng,
    });
    imgSrv.setRoute("/view/group_topic/l/public/tall17k.png", {
      contentType: "image/png",
      body: tallPng,
    });

    const u1 = imgSrv.urlFor("/view/group_topic/l/public/dup1.png", { sa_cv: "1" });
    const u2 = imgSrv.urlFor("/view/group_topic/l/public/dup2.png", { sa_cv: "2" });
    const uTall = imgSrv.urlFor("/view/group_topic/l/public/tall17k.png");

    const ingestBundle = createRawBundleFixture({
      topic: {
        ...createRawBundleFixture().topic,
        id: "507464607",
        title: "极端长图与同帖去重",
        body_blocks: [
          { type: "image", media_ref: "m1", alt: "同帖图1" },
          { type: "image", media_ref: "m3", alt: "超长截图" },
        ],
      },
      comments: {
        popular: [
          {
            cid: "c_dup",
            author: { id: "12345", name: "评论者" },
            published_at: "2026-12-02 15:20:00",
            like_count: 50,
            op_liked: false,
            text: "附图",
            media_refs: ["m2"],
            bucket: "popular",
          },
        ],
        op_replies: [],
        high_like: [],
      },
      media_candidates: [
        {
          media_id: "m1",
          url: u1,
          source_key: normalizeMediaSourceKey(u1),
          context: "topic_body",
        },
        {
          media_id: "m2",
          url: u2,
          source_key: normalizeMediaSourceKey(u2),
          context: "comment",
        },
        {
          media_id: "m3",
          url: uTall,
          source_key: normalizeMediaSourceKey(uTall),
          context: "topic_body",
        },
      ],
    });

    // Run ingestBundle with concurrency=1 inside a fresh workspace to assert deterministic same-bundle dedup counts
    const wsDedup = createTempWorkspace("feiology-t5-06-dedup-");
    activeWorkspaces.push(wsDedup);
    const dedupMediaRes = await processMediaCandidates(
      [ingestBundle.media_candidates[0]!, ingestBundle.media_candidates[1]!],
      wsDedup.paths,
      { concurrency: 1 }
    );
    expect(dedupMediaRes.stats).toEqual({
      total: 2,
      downloaded: 1,
      deduplicated: 1,
      failed: 0,
    });
    const dedupAssets = Object.values(dedupMediaRes.mediaMap.assets);
    expect(dedupAssets).toHaveLength(1);
    expect(dedupAssets[0]?.source_keys).toEqual(
      expect.arrayContaining([
        normalizeMediaSourceKey(u1),
        normalizeMediaSourceKey(u2),
      ])
    );

    const ingestRes = await fetch(`${srv.url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(ingestBundle),
    });
    expect(ingestRes.status).toBe(200);
    const ingestJson = (await ingestRes.json()) as IngestResponse;
    expect(ingestJson.ok).toBe(true);
    expect(ingestJson.media?.failed).toBe(0);
    expect(
      (ingestJson.media?.downloaded ?? 0) + (ingestJson.media?.deduplicated ?? 0)
    ).toBe(3);

    const mediaMap = JSON.parse(
      fs.readFileSync(ws.paths.mediaMapFile, "utf8")
    ) as MediaMap;
    expect(MediaMapSchema.safeParse(mediaMap).success).toBe(true);
    expect(Object.keys(mediaMap.assets)).toHaveLength(2);

    // 5. Corrupt .raw.json alongside valid .raw.json -> cleanAllTopics skips corrupt and cleans valid
    const topicRawDir = path.join(ws.paths.rawDir, "507464607");
    fs.writeFileSync(
      path.join(topicRawDir, "20991231-235959.raw.json"),
      "{NOT_VALID_JSON",
      "utf8"
    );
    const cleanAllRes = await cleanAllTopics(ws.paths);
    expect(cleanAllRes.cleaned.some((c) => c.topicId === "507464607")).toBe(true);
    expect((await validateCorpus(ws.paths)).ok).toBe(true);

    assertRepoUntouched(baseline);
  });

  it("T5-07a: redacts query-param-wrapped percent-encoded Douban URLs via live ingest without HTTP 500 or broken fragments", async () => {
    const baseline = snapshotRepoState();
    const ws = createTempWorkspace("feiology-t5-07a-");
    activeWorkspaces.push(ws);
    const srv = await startTestReceiverServer({ paths: ws.paths });
    activeReceivers.push(srv);
    const { validateCorpus } = await loadValidator();

    const bundle = createRawBundleFixture({
      topic: {
        ...createRawBundleFixture().topic,
        id: "507464701",
        title:
          "跳转 https://example.com/go?next=https%3A%2F%2Fdouban.com%2Fpeople%2F999%2F",
        body_blocks: [
          {
            type: "paragraph",
            text: [
              "p1 https://example.com/go?next=https%3A%2F%2Fdouban.com%2Fpeople%2F999%2F",
              "p2 https://example.com/go?next=%2F%2Fdouban.com%2Fpeople%2F999%2F",
              "p3 https://example.com/go?next=https%253A%252F%252Fdouban.com%252Fpeople%252F999%252F",
              "p4 https://example.com/go?next=https%3A%2F%2Fdoubanio.com%2Ficon%2Fu999-1.jpg",
              "p5 https://example.com/go?next=https%3A%2F%2Fwww.douban.com%2Fpeople%2F999%2F",
              "p6 ?next=https%3A%2F%2Fdouban.com%2Fpeople%2F999%2F",
              "safe https://example.com/go?next=https%3A%2F%2Fnotdouban.com%2Fpeople%2F999%2F",
              "safe2 https://example.com/go?next=https%3A%2F%2Fnot-douban.com%2Fpeople%2F999%2F",
            ].join("\n"),
          },
        ],
      },
      comments: {
        popular: [
          {
            cid: "c_07a",
            author: { id: "6677889", name: "跳转评论者" },
            published_at: "2026-12-02 15:20:00",
            like_count: 18,
            op_liked: false,
            text: "评论跳转 https://example.com/go?next=https%3A%2F%2Fwww.douban.com%2Fpeople%2F999%2F",
            media_refs: [],
            bucket: "popular",
          },
        ],
        op_replies: [],
        high_like: [],
      },
    });

    const ingestRes = await fetch(`${srv.url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bundle),
    });
    expect(ingestRes.status).toBe(200);
    const ingestJson = (await ingestRes.json()) as IngestResponse;
    expect(ingestJson.ok).toBe(true);

    const mdPath = path.join(ws.rootDir, ingestJson.output_file!);
    const md = fs.readFileSync(mdPath, "utf8");
    const [redactedPart, safePart = ""] = md.split("safe https://");
    expect(redactedPart).not.toContain("douban.com%2F");
    expect(redactedPart).not.toContain("douban.com%252F");
    expect(redactedPart).not.toContain("doubanio.com%2F");
    expect(redactedPart).not.toContain("https%3A%2F%");
    expect(redactedPart).toContain("[已脱敏主页链接]");
    expect(redactedPart).toContain("[已脱敏头像]");
    expect(safePart).toContain(
      "example.com/go?next=https%3A%2F%2Fnotdouban.com%2Fpeople%2F999%2F"
    );
    expect(safePart).toContain(
      "https://example.com/go?next=https%3A%2F%2Fnot-douban.com%2Fpeople%2F999%2F"
    );

    const val = await validateCorpus(ws.paths);
    expect(val.ok).toBe(true);
    expect(scanMarkdownPrivacyLeaks(md)).toEqual([]);

    // O(N) safety with long percent/dot/slash runs
    const start = performance.now();
    const evil = `${"https://example.com/go?next=".repeat(1000)}${"%25".repeat(10_000)}`;
    expect(scanMarkdownPrivacyLeaks(evil)).toEqual([]);
    expect(performance.now() - start).toBeLessThan(500);

    assertRepoUntouched(baseline);
  });

  it("T5-07b: redacts explicit-port Douban profile/avatar URLs on ingest and detects explicit-port leaks in validator", async () => {
    const baseline = snapshotRepoState();
    const ws = createTempWorkspace("feiology-t5-07b-");
    activeWorkspaces.push(ws);
    const srv = await startTestReceiverServer({ paths: ws.paths });
    activeReceivers.push(srv);
    const { validateCorpus } = await loadValidator();

    const bundle = createRawBundleFixture({
      topic: {
        ...createRawBundleFixture().topic,
        id: "507464702",
        title: "端口链接测试 https://www.douban.com:443/people/999/",
        body_blocks: [
          {
            type: "paragraph",
            text: "端口 https://www.douban.com:443/people/999/ 与 http://douban.com:80/people/888/ 与 https://img1.doubanio.com:443/icon/u999-1.jpg 与仿冒 https://notdouban.com:443/people/999/",
          },
          {
            type: "link_card",
            title: "端口卡片",
            url: "https://img1.doubanio.com:443/icon/u999-1.jpg",
          },
        ],
      },
      comments: {
        popular: [],
        op_replies: [],
        high_like: [],
      },
    });

    const ingestRes = await fetch(`${srv.url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bundle),
    });
    expect(ingestRes.status).toBe(200);
    const ingestJson = (await ingestRes.json()) as IngestResponse;
    expect(ingestJson.ok).toBe(true);

    const mdPath = path.join(ws.rootDir, ingestJson.output_file!);
    const md = fs.readFileSync(mdPath, "utf8");
    expect(md).not.toContain("www.douban.com:443/people/");
    expect(md).not.toContain("douban.com:80/people/");
    expect(md).not.toContain("doubanio.com:443/icon/");
    expect(md).toContain("[已脱敏主页链接]");
    expect(md).toContain("[已脱敏头像]");
    expect(md).toContain("([已脱敏链接])");
    expect(md).toContain("https://notdouban.com:443/people/999/");
    expect((await validateCorpus(ws.paths)).ok).toBe(true);

    // Tampered explicit-port URLs MUST fail scanMarkdownPrivacyLeaks & validateCorpus
    for (const [portUrl, expectedKind] of [
      ["https://www.douban.com:443/people/999/", "douban_people_url"],
      ["https://img1.doubanio.com:443/icon/u999-1.jpg", "douban_avatar_url"],
    ] as const) {
      const leaks = scanMarkdownPrivacyLeaks(portUrl);
      expect(leaks.some((l) => l.kind === expectedKind)).toBe(true);
      const idxLeaks = scanIndexPrivacyLeaks(JSON.stringify({ title: portUrl }));
      expect(idxLeaks.some((l) => l.kind === expectedKind)).toBe(true);
    }

    fs.appendFileSync(mdPath, "\nhttps://www.douban.com:443/people/999/\n", "utf8");
    const tampered = await validateCorpus(ws.paths);
    expect(tampered.ok).toBe(false);
    expect(tampered.issues.some((i) => i.rule === "privacy_leak")).toBe(true);

    assertRepoUntouched(baseline);
  });

  it("T5-08: handles user-authored Markdown comment/quote syntax via live ingest without false-positive crashes while preserving leak checks", async () => {
    const baseline = snapshotRepoState();
    const ws = createTempWorkspace("feiology-t5-08-");
    activeWorkspaces.push(ws);
    const srv = await startTestReceiverServer({ paths: ws.paths });
    activeReceivers.push(srv);
    const { validateCorpus } = await loadValidator();

    const bundle = createRawBundleFixture({
      topic: {
        ...createRawBundleFixture().topic,
        id: "507464703",
        body_blocks: [
          {
            type: "paragraph",
            text: "> **[#1] 某路人**\n> > 引用 **某路人**：原文",
          },
        ],
      },
      comments: {
        popular: [
          {
            cid: "c_08",
            author: { id: "554433", name: "正常网友" },
            published_at: "2026-12-02 15:20:00",
            like_count: 15,
            op_liked: false,
            text: "**[OP] 张三** 你好\n> 引用 **王五**：哈哈",
            media_refs: [],
            bucket: "popular",
          },
        ],
        op_replies: [],
        high_like: [],
      },
    });

    const ingestRes = await fetch(`${srv.url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bundle),
    });
    expect(ingestRes.status).toBe(200);
    const ingestJson = (await ingestRes.json()) as IngestResponse;
    expect(ingestJson.ok).toBe(true);

    const mdPath = path.join(ws.rootDir, ingestJson.output_file!);
    const md = fs.readFileSync(mdPath, "utf8");
    expect((await validateCorpus(ws.paths)).ok).toBe(true);
    expect(scanMarkdownPrivacyLeaks(md)).toEqual([]);
    expect(scanBundlePrivacyLeaks(md, bundle)).toEqual([]);

    // Real unmasked comment/quote header leaks MUST still fail scanMarkdownPrivacyLeaks & validateCorpus
    const syntheticLeaks = scanMarkdownPrivacyLeaks(
      "> **[#1] 张三**\n> > 引用 **李四**：原文"
    );
    expect(
      syntheticLeaks.some((l) => l.kind === "unmasked_header_alias")
    ).toBe(true);
    expect(
      syntheticLeaks.some((l) => l.kind === "unmasked_quote_alias")
    ).toBe(true);

    fs.appendFileSync(
      mdPath,
      "\n> **[#2] 真实泄漏昵称** · `2026-12-02 16:00` · 👍 1\n",
      "utf8"
    );
    const tampered = await validateCorpus(ws.paths);
    expect(tampered.ok).toBe(false);
    expect(tampered.issues.some((i) => i.rule === "privacy_leak")).toBe(true);

    assertRepoUntouched(baseline);
  });

  it("T5-08b: normalizes \\r, \\u2028, \\u2029 line terminators and link_card.url newlines via live ingest while rejecting tampered headers across all terminators", async () => {
    const baseline = snapshotRepoState();
    const ws = createTempWorkspace("feiology-t5-08b-");
    activeWorkspaces.push(ws);
    const srv = await startTestReceiverServer({ paths: ws.paths });
    activeReceivers.push(srv);
    const { validateCorpus } = await loadValidator();

    const bundle = createRawBundleFixture({
      topic: {
        ...createRawBundleFixture().topic,
        id: "507464704",
        title: "标题分隔符\r\u2028\u2029> **[#1] 张三**",
        body_blocks: [
          {
            type: "paragraph",
            text: "第一行\r> **[#1] 张三**\u2028> **[#2] 李四**\u2029> > 引用 **王五**：原文",
          },
          {
            type: "link_card",
            title: "卡片\u2028> **[#1] 张三**",
            url: "https://example.com/a\n> **[#1] 张三**\u2029x",
            desc: "描述\u2028> **[#1] 张三**",
            source: "来源\r> **[#1] 张三**",
          },
        ],
      },
      comments: {
        popular: [
          {
            cid: "c_08b",
            author: { id: "554433", name: "正常网友" },
            published_at: "2026-12-02 15:20:00\u2028> **[#1] 张三**",
            ip_location: "上海\u2029> **[#1] 张三**",
            like_count: 15,
            op_liked: false,
            text: "第一行\u2028> **[#1] 张三**\r**[OP] 李四**\u2029> 引用 **王五**：原文",
            quote: {
              author_id: "778899",
              author_name: "被引用网友",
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

    const ingestRes = await fetch(`${srv.url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bundle),
    });
    expect(ingestRes.status).toBe(200);
    const ingestJson = (await ingestRes.json()) as IngestResponse;
    expect(ingestJson.ok).toBe(true);

    const mdPath = path.join(ws.rootDir, ingestJson.output_file!);
    const md = fs.readFileSync(mdPath, "utf8");
    expect(md).not.toMatch(/[\r\u2028\u2029]/);
    expect((await validateCorpus(ws.paths)).ok).toBe(true);
    expect(scanMarkdownPrivacyLeaks(md)).toEqual([]);

    for (const sep of ["\r", "\n", "\u2028", "\u2029"]) {
      const headerLeaks = scanMarkdownPrivacyLeaks(`line1${sep}> **[#1] 张三**`);
      expect(headerLeaks.some((l) => l.kind === "unmasked_header_alias")).toBe(true);
      const quoteLeaks = scanMarkdownPrivacyLeaks(`line1${sep}> > 引用 **李四**：原文`);
      expect(quoteLeaks.some((l) => l.kind === "unmasked_quote_alias")).toBe(true);
    }

    fs.appendFileSync(mdPath, "\u2028> **[#1] 张三**\n", "utf8");
    expect((await validateCorpus(ws.paths)).ok).toBe(false);

    assertRepoUntouched(baseline);
  });

  it("T5-09: accepts author_id:/author_name:/author_url: and <li data-cid=...> in user text via live ingest while rejecting frontmatter author keys and raw body DOM attrs", async () => {
    const baseline = snapshotRepoState();
    const ws = createTempWorkspace("feiology-t5-09-");
    activeWorkspaces.push(ws);
    const srv = await startTestReceiverServer({ paths: ws.paths });
    activeReceivers.push(srv);
    const { validateCorpus } = await loadValidator();

    const bundle = createRawBundleFixture({
      topic: {
        ...createRawBundleFixture().topic,
        id: "507464705",
        title: "帖内讨论 author_id: 123 与 <li data-cid='999'>",
        body_blocks: [
          {
            type: "paragraph",
            text: 'author_id: 123\nauthor_name: 路人甲\nauthor_url: https://example.com\n<li data-cid="999" data-author-id="888">',
          },
        ],
      },
      comments: {
        popular: [
          {
            cid: "c_09",
            author: { id: "554433", name: "正常网友" },
            published_at: "2026-12-02 15:20:00",
            like_count: 15,
            op_liked: false,
            text: '<li data-cid="999" data-author-id="888">\nauthor_id: 456',
            media_refs: [],
            bucket: "popular",
          },
        ],
        op_replies: [],
        high_like: [],
      },
    });

    const ingestRes = await fetch(`${srv.url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bundle),
    });
    expect(ingestRes.status).toBe(200);
    const ingestJson = (await ingestRes.json()) as IngestResponse;
    expect(ingestJson.ok).toBe(true);

    const mdPath = path.join(ws.rootDir, ingestJson.output_file!);
    const orig = fs.readFileSync(mdPath, "utf8");
    expect(orig).toContain("author_id: 123");
    expect((await validateCorpus(ws.paths)).ok).toBe(true);

    // Tampered YAML frontmatter author_id MUST fail validateCorpus
    fs.writeFileSync(
      mdPath,
      orig.replace('author_alias: "OP"', 'author_alias: "OP"\nauthor_id: "123"'),
      "utf8"
    );
    const fmRes = await validateCorpus(ws.paths);
    expect(fmRes.ok).toBe(false);
    expect(fmRes.issues.some((i) => i.rule === "privacy_leak")).toBe(true);

    // Tampered raw data-cid in body MUST fail validateCorpus
    fs.writeFileSync(mdPath, `${orig}\n<li data-cid="999">\n`, "utf8");
    const rawDomRes = await validateCorpus(ws.paths);
    expect(rawDomRes.ok).toBe(false);
    expect(rawDomRes.issues.some((i) => i.rule === "privacy_leak")).toBe(true);

    assertRepoUntouched(baseline);
  });

  it("T5-10: redacts bare %2e-dot and triple-encoded single-slash Douban URLs via live ingest while preserving lookalikes in O(N) time", async () => {
    const baseline = snapshotRepoState();
    const ws = createTempWorkspace("feiology-t5-10-");
    activeWorkspaces.push(ws);
    const srv = await startTestReceiverServer({ paths: ws.paths });
    activeReceivers.push(srv);
    const { validateCorpus } = await loadValidator();

    const bundle = createRawBundleFixture({
      topic: {
        ...createRawBundleFixture().topic,
        id: "507464706",
        title:
          "裸点 www.douban%2ecom/people/999/ 与三重斜杠 foo%25252Fdouban.com%25252Fpeople%25252F999%25252F",
        body_blocks: [
          {
            type: "paragraph",
            text: [
              "b1 www.douban%2ecom/people/999/",
              "b2 douban%2ecom/people/999/",
              "b3 doubanio%2ecom/icon/u999-1.jpg",
              "b4 foo%25252Fdouban.com%25252Fpeople%25252F999%25252F",
              "b5 foo%25252Fdouban%25252ecom%25252Fpeople%25252F999%25252F",
              "safe notdouban%2ecom/people/999/ not-douban%2ecom/people/999/",
            ].join("\n"),
          },
        ],
      },
      comments: {
        popular: [
          {
            cid: "c_10",
            author: { id: "554433", name: "正常网友" },
            published_at: "2026-12-02 15:20:00",
            like_count: 15,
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

    const ingestRes = await fetch(`${srv.url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bundle),
    });
    expect(ingestRes.status).toBe(200);
    const ingestJson = (await ingestRes.json()) as IngestResponse;
    expect(ingestJson.ok).toBe(true);

    const mdPath = path.join(ws.rootDir, ingestJson.output_file!);
    const md = fs.readFileSync(mdPath, "utf8");
    const [redactedPart = "", safePart = ""] = md.split("safe ");
    expect(redactedPart).not.toContain("douban%2ecom");
    expect(redactedPart).not.toContain("douban%25252ecom");
    expect(redactedPart).not.toContain("doubanio%2ecom");
    expect(redactedPart).not.toContain("douban.com%25252F");
    expect(redactedPart).toContain("[已脱敏主页链接]");
    expect(redactedPart).toContain("[已脱敏头像]");
    expect(safePart).toContain("notdouban%2ecom/people/999/");
    expect(safePart).toContain("not-douban%2ecom/people/999/");
    expect((await validateCorpus(ws.paths)).ok).toBe(true);
    expect(scanMarkdownPrivacyLeaks(md)).toEqual([]);

    // O(N) safety check on 60KB %2e / %25252F adversarial run
    const start = performance.now();
    const evil = `${"a%2e".repeat(10_000)}${"%25252F".repeat(5000)}`;
    expect(scanMarkdownPrivacyLeaks(evil)).toEqual([]);
    expect(performance.now() - start).toBeLessThan(500);

    assertRepoUntouched(baseline);
  });
});
