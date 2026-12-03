import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import type {
  IngestResponse,
  ManifestIndex,
  MediaMap,
  RawDoubanTopicBundle,
} from "../shared/types.js";
import { createRawBundleFixture } from "./helpers/bundle-fixture.js";
import {
  buildAuthorPaginationHtml,
  buildDoubanTopicHtml,
  buildSecurityChallengeHtml,
} from "./helpers/dom-builder.js";
import {
  createAnimatedGif,
  createStaticJpeg,
  createStaticPng,
  inspectImageBuffer,
} from "./helpers/image-fixtures.js";
import { MockImageServer } from "./helpers/mock-image-server.js";
import {
  REPO_ROOT_DIR,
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
import {
  mountUserscriptInJsdom,
  type MountedUserscript,
} from "./helpers/userscript-runner.js";

const activeWorkspaces: TempWorkspace[] = [];
const activeReceivers: RunningReceiverServer[] = [];
const activeMockServers: MockImageServer[] = [];
const activeMounted: MountedUserscript[] = [];

afterEach(async () => {
  while (activeMounted.length > 0) {
    activeMounted.pop()?.close();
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

async function setupFullStack(): Promise<{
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

async function archiveFromDomToReceiver(options: {
  html: string;
  url: string;
  receiverUrl: string;
  category?: "uncategorized" | "evidence" | "discourse" | "show_clip" | "pr_watch";
  threshold?: number;
  fastTimers?: boolean;
  fetchHandler?: Parameters<typeof mountUserscriptInJsdom>[0]["fetchHandler"];
}): Promise<{ mounted: MountedUserscript; response: IngestResponse; bundle: RawDoubanTopicBundle }> {
  const mounted = mountUserscriptInJsdom({
    html: options.html,
    url: options.url,
    receiverUrl: options.receiverUrl,
    fastTimers: options.fastTimers,
    fetchHandler: options.fetchHandler,
  });
  activeMounted.push(mounted);

  if (options.category) mounted.selectCategory(options.category);
  if (options.threshold !== undefined) mounted.setThreshold(options.threshold);
  mounted.clickArchive();

  await mounted.waitFor(
    () => {
      if (mounted.gmRequests.length === 0) return false;
      const status = mounted.getStatusText();
      return status.includes("DOC-DB-") || status.includes("失败") || status.includes("离线");
    },
    10_000,
    "full-stack userscript -> receiver completion"
  );

  const req = mounted.gmRequests[0];
  if (!req?.data) {
    throw new Error("Userscript did not send payload to receiver");
  }
  const bundle = JSON.parse(req.data) as RawDoubanTopicBundle;
  expect(mounted.getStatusText()).toContain(`DOC-DB-${bundle.topic.id}`);
  const capturedResponse: IngestResponse = {
    ok: true,
    doc_code: `DOC-DB-${bundle.topic.id}`,
  };
  return { mounted, response: capturedResponse, bundle };
}

describe("Tier 3 — Pairwise Cross-Feature E2E Tests (T3-01..14)", () => {
  it("T3-01 (E1xE2): extracts body + comment media_candidates with distinct contexts and comment media_refs", async () => {
    const html = buildDoubanTopicHtml({
      topicId: "507464501",
      title: "正文与评论混排媒体",
      author: { id: "op1", name: "楼主" },
      publishedAt: "2026-12-02 12:00:00",
      bodyBlocks: [
        {
          type: "image",
          dataOriginalUrl: "https://nenya1.doubanio.com/view/group_topic/l/public/body1.jpg?sa_cv=1",
          src: "https://img1.doubanio.com/thumb/body1.jpg",
        },
      ],
      popularComments: [
        {
          cid: "c_img_1",
          author: { id: "u1", name: "配图网友" },
          publishedAt: "2026-12-02 12:10:00",
          likeCount: 120,
          paragraphs: ["评论区附图"],
          photos: [
            {
              dataOriginalUrl: "https://nenya2.doubanio.com/view/group_topic/l/public/cmt1.jpg?sa_cv=2",
              src: "https://img2.doubanio.com/thumb/cmt1.jpg",
            },
          ],
          quote: {
            refCid: "c_0",
            authorId: "u2",
            authorName: "被引用网友",
            shortText: "引用片段",
          },
        },
      ],
    });

    const mounted = mountUserscriptInJsdom({
      html,
      url: "https://www.douban.com/group/topic/507464501/",
      gmHandler: (req) =>
        req.onload?.({
          status: 200,
          statusText: "OK",
          responseText: JSON.stringify({ ok: true, doc_code: "DOC-DB-507464501" }),
        }),
    });
    activeMounted.push(mounted);
    mounted.clickArchive();
    await mounted.waitFor(() => mounted.gmRequests.length === 1, 4000, "POST");

    const bundle = JSON.parse(mounted.gmRequests[0]?.data ?? "{}") as RawDoubanTopicBundle;
    const bodyCand = bundle.media_candidates.find((c) => c.context === "topic_body");
    const cmtCand = bundle.media_candidates.find((c) => c.context === "comment");
    expect(bodyCand).toBeDefined();
    expect(cmtCand).toBeDefined();
    expect(bundle.comments.popular[0]?.media_refs).toContain(cmtCand?.media_id);
  });

  it("T3-02 (E1xE5): resolves rotated sa_cv/sa_ct URLs via shared source_key without duplicating local-media", async () => {
    const { ws, srv, imgSrv } = await setupFullStack();
    const imgBuf = await createStaticPng(800, 600);
    imgSrv.setRoute("/view/group_topic/l/public/p_rot.jpg", {
      contentType: "image/png",
      body: imgBuf,
    });

    const html1 = buildDoubanTopicHtml({
      topicId: "507464502",
      title: "签名轮换贴",
      author: { id: "op1", name: "楼主" },
      publishedAt: "2026-12-02 12:00:00",
      bodyBlocks: [
        {
          type: "image",
          dataOriginalUrl: imgSrv.urlFor("/view/group_topic/l/public/p_rot.jpg", {
            sa_cv: "token_old",
            sa_ct: "100",
          }),
          alt: "轮换测试图",
        },
      ],
    });
    await archiveFromDomToReceiver({
      html: html1,
      url: "https://www.douban.com/group/topic/507464502/",
      receiverUrl: srv.url,
    });

    const html2 = buildDoubanTopicHtml({
      topicId: "507464502",
      title: "签名轮换贴",
      author: { id: "op1", name: "楼主" },
      publishedAt: "2026-12-02 12:00:00",
      bodyBlocks: [
        {
          type: "image",
          dataOriginalUrl: imgSrv.urlFor("/view/group_topic/l/public/p_rot.jpg", {
            sa_cv: "token_new",
            sa_ct: "999",
          }),
          alt: "轮换测试图",
        },
      ],
    });
    await archiveFromDomToReceiver({
      html: html2,
      url: "https://www.douban.com/group/topic/507464502/",
      receiverUrl: srv.url,
    });

    expect(fs.readdirSync(ws.paths.mediaDir).length).toBe(1);
    const mdFile = fs.readdirSync(ws.paths.mediaDir)[0]!;
    const mdContent = fs.readFileSync(
      path.join(ws.paths.corpusDir, "2026-12", "db-507464502.md"),
      "utf8"
    );
    expect(mdContent).toContain(`![轮换测试图](media://${mdFile})`);
  });

  it("T3-03 (E2xE6): deduplicates OP comment across popular, ?author=1 op_replies, and high_like into popular", async () => {
    const { ws, srv } = await setupFullStack();
    const sharedOpComment = {
      cid: "c_op_dup",
      author: { id: "op_503", name: "原楼主" },
      isOp: true,
      publishedAt: "2026-12-02 12:30:00",
      likeCount: 300,
      paragraphs: ["楼主这条三桶重复评论"],
    };

    const html = buildDoubanTopicHtml({
      topicId: "507464503",
      title: "OP三桶去重",
      author: { id: "op_503", name: "原楼主" },
      publishedAt: "2026-12-02 12:00:00",
      bodyBlocks: [{ type: "paragraph", text: "正文" }],
      popularComments: [sharedOpComment],
      ordinaryComments: [sharedOpComment],
    });

    await archiveFromDomToReceiver({
      html,
      url: "https://www.douban.com/group/topic/507464503/",
      receiverUrl: srv.url,
      fetchHandler: async () => ({
        body: buildAuthorPaginationHtml({
          topicId: "507464503",
          comments: [
            sharedOpComment,
            {
              cid: "c_op_only",
              author: { id: "op_503", name: "原楼主" },
              isOp: true,
              publishedAt: "2026-12-02 12:40:00",
              likeCount: 5,
              paragraphs: ["仅在只看楼主出现"],
            },
          ],
        }),
      }),
    });

    const md = fs.readFileSync(
      path.join(ws.paths.corpusDir, "2026-12", "db-507464503.md"),
      "utf8"
    );
    expect(md.match(/楼主这条三桶重复评论/g)?.length).toBe(1);
    expect(md).toContain("仅在只看楼主出现");
    expect(md).toContain("OP");
  });

  it("T3-04 (E2xE6): assigns consistent alias when commenter appears in popular quote before authoring high_like", async () => {
    const { ws, srv } = await setupFullStack();
    const html = buildDoubanTopicHtml({
      topicId: "507464504",
      title: "先被引用后发言一致性",
      author: { id: "op_504", name: "楼主" },
      publishedAt: "2026-12-02 12:00:00",
      bodyBlocks: [{ type: "paragraph", text: "正文" }],
      popularComments: [
        {
          cid: "c_p1",
          author: { id: "u_first", name: "先发言甲" },
          publishedAt: "2026-12-02 12:10:00",
          likeCount: 99,
          paragraphs: ["引用了乙"],
          quote: {
            refCid: "c_0",
            authorId: "u_second",
            authorName: "被引用乙",
            shortText: "乙的原话",
          },
        },
      ],
      ordinaryComments: [
        {
          cid: "c_h1",
          author: { id: "u_second", name: "被引用乙" },
          publishedAt: "2026-12-02 12:20:00",
          likeCount: 50,
          paragraphs: ["乙的高赞回复"],
        },
      ],
    });

    await archiveFromDomToReceiver({
      html,
      url: "https://www.douban.com/group/topic/507464504/",
      receiverUrl: srv.url,
    });

    const md = fs.readFileSync(
      path.join(ws.paths.corpusDir, "2026-12", "db-507464504.md"),
      "utf8"
    );
    expect(md).toContain("评论者 #001");
    expect(md).toContain("评论者 #002");
    expect(md.match(/评论者 #002/g)?.length).toBeGreaterThanOrEqual(2);
    expect(md).not.toContain("被引用乙");
    expect(md).not.toContain("先发言甲");
  });

  it("T3-05 (E3xE4): propagates userscript UI category_hint & threshold=15 through receiver into cleaner output", async () => {
    const { ws, srv } = await setupFullStack();
    const html = buildDoubanTopicHtml({
      topicId: "507464505",
      title: "UI配置联动接收与清洗",
      author: { id: "op_505", name: "楼主" },
      publishedAt: "2026-12-02 12:00:00",
      bodyBlocks: [{ type: "paragraph", text: "正文" }],
      ordinaryComments: [
        {
          cid: "c_15",
          author: { id: "u15", name: "十五赞网友" },
          publishedAt: "2026-12-02 12:15:00",
          likeCount: 15,
          paragraphs: ["刚好15赞"],
        },
        {
          cid: "c_10",
          author: { id: "u10", name: "十赞网友" },
          publishedAt: "2026-12-02 12:16:00",
          likeCount: 10,
          paragraphs: ["低于15赞"],
        },
      ],
    });

    await archiveFromDomToReceiver({
      html,
      url: "https://www.douban.com/group/topic/507464505/",
      receiverUrl: srv.url,
      category: "discourse",
      threshold: 15,
    });

    const md = fs.readFileSync(
      path.join(ws.paths.corpusDir, "2026-12", "db-507464505.md"),
      "utf8"
    );
    const { frontmatter } = parseMarkdownFrontmatter(md);
    expect(frontmatter.category).toBe("discourse");
    expect(md).toContain("刚好15赞");
    expect(md).not.toContain("低于15赞");
  });

  it("T3-06 (E3xE6/E7): supports offline .raw.json fallback -> raw/ placement -> offline clean + validate", async () => {
    const ws = createTempWorkspace();
    activeWorkspaces.push(ws);

    const html = buildDoubanTopicHtml({
      topicId: "507464506",
      title: "离线降级全链路",
      author: { id: "op_506", name: "离线楼主" },
      publishedAt: "2026-12-02 12:00:00",
      bodyBlocks: [{ type: "paragraph", text: "离线采集正文。" }],
    });

    const mounted = mountUserscriptInJsdom({
      html,
      url: "https://www.douban.com/group/topic/507464506/",
      // No receiverUrl -> connection refused
    });
    activeMounted.push(mounted);

    mounted.clickArchive();
    await mounted.waitFor(
      () => mounted.getControls().downloadButton !== null,
      4000,
      "offline button visible"
    );
    mounted.clickOfflineDownload();
    await mounted.waitFor(
      async () => (await mounted.getDownloads()).length === 1,
      4000,
      "offline blob captured"
    );

    const dl = (await mounted.getDownloads())[0]!;
    const targetDir = path.join(ws.paths.rawDir, "507464506");
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(targetDir, dl.filename), dl.text, "utf8");

    const { cleanAllTopics } = await loadCleaner();
    const { validateCorpus } = await loadValidator();
    const cleaned = await cleanAllTopics(ws.paths);
    expect(cleaned.cleaned.length).toBe(1);

    const val = await validateCorpus(ws.paths);
    expect(val.ok).toBe(true);
    expect(val.checkedFiles).toBe(1);
  });

  it("T3-07 (E4xE5): processes ~5MB bundle with 10 delayed images at concurrency <= 3 without exceeding 20MB limit", async () => {
    const { srv, imgSrv } = await setupFullStack();
    const { normalizeMediaSourceKey } = await loadSharedMediaKey();

    const candidates = [];
    for (let i = 1; i <= 10; i++) {
      const buf = await createStaticPng(400, 300, { r: i * 15, g: 80, b: 200 });
      const p = `/view/group_topic/l/public/batch_${i}.png`;
      imgSrv.setRoute(p, { contentType: "image/png", body: buf, delayMs: 40 });
      const url = imgSrv.urlFor(p);
      candidates.push({
        media_id: `m${i}`,
        url,
        source_key: normalizeMediaSourceKey(url),
        context: "topic_body" as const,
      });
    }

    const largeHtml = `<p>${"A".repeat(4 * 1024 * 1024)}</p>`;
    const bundle = createRawBundleFixture({
      topic: {
        ...createRawBundleFixture().topic,
        id: "507464507",
        body_html: largeHtml,
        body_blocks: candidates.map((c) => ({
          type: "image" as const,
          media_ref: c.media_id,
        })),
      },
      media_candidates: candidates,
    });

    const res = await fetch(`${srv.url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bundle),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as IngestResponse;
    expect(json.media?.downloaded).toBe(10);
    expect(imgSrv.maxInFlight).toBeLessThanOrEqual(3);
  });

  it("T3-08 (E4xE6): receiver auto-clean produces corpus immediately passing validateCorpus", async () => {
    const { ws, srv } = await setupFullStack();
    const bundle = createRawBundleFixture({
      topic: { ...createRawBundleFixture().topic, id: "507464508" },
    });

    const res = await fetch(`${srv.url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bundle),
    });
    expect(res.status).toBe(200);

    const { validateCorpus } = await loadValidator();
    const val = await validateCorpus(ws.paths);
    expect(val.ok).toBe(true);
    expect(val.checkedFiles).toBe(1);
    expect(val.issues).toEqual([]);
  });

  it("T3-09 (E5xE6): handles partial media failure (1 dead + 1 valid tall screenshot) and still passes validateCorpus", async () => {
    const { ws, srv, imgSrv } = await setupFullStack();
    const { normalizeMediaSourceKey } = await loadSharedMediaKey();

    imgSrv.setRoute("/dead.jpg", { status: 404 });
    imgSrv.setRoute("/tall_ok.png", {
      contentType: "image/png",
      body: await createStaticPng(1400, 4200),
    });

    const uDead = imgSrv.urlFor("/dead.jpg");
    const uOk = imgSrv.urlFor("/tall_ok.png");

    const bundle = createRawBundleFixture({
      topic: {
        ...createRawBundleFixture().topic,
        id: "507464509",
        body_blocks: [
          { type: "image", media_ref: "m_dead", alt: "失效图" },
          { type: "image", media_ref: "m_ok", alt: "长截图" },
        ],
      },
      media_candidates: [
        { media_id: "m_dead", url: uDead, source_key: normalizeMediaSourceKey(uDead), context: "topic_body" },
        { media_id: "m_ok", url: uOk, source_key: normalizeMediaSourceKey(uOk), context: "topic_body" },
      ],
    });

    const res = await fetch(`${srv.url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bundle),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as IngestResponse;
    expect(json.media?.failed).toBe(1);
    expect(json.media?.downloaded).toBe(1);

    const { validateCorpus } = await loadValidator();
    const val = await validateCorpus(ws.paths);
    expect(val.ok).toBe(true);
  });

  it("T3-10 (E5xE6): deduplicates shared meme GIF across Topic A body and Topic B comment", async () => {
    const { ws, srv, imgSrv } = await setupFullStack();
    const { normalizeMediaSourceKey } = await loadSharedMediaKey();
    const gifBuf = createAnimatedGif();

    imgSrv.setRoute("/topic_a_meme.gif", { contentType: "image/gif", body: gifBuf });
    imgSrv.setRoute("/topic_b_meme.gif", { contentType: "image/gif", body: gifBuf });

    const uA = imgSrv.urlFor("/topic_a_meme.gif");
    const uB = imgSrv.urlFor("/topic_b_meme.gif");

    const bA = createRawBundleFixture({
      topic: {
        ...createRawBundleFixture().topic,
        id: "507464510",
        body_blocks: [{ type: "image", media_ref: "m1", alt: "表情A" }],
      },
      media_candidates: [
        { media_id: "m1", url: uA, source_key: normalizeMediaSourceKey(uA), context: "topic_body", is_gif_hint: true },
      ],
    });

    const bB = createRawBundleFixture({
      topic: { ...createRawBundleFixture().topic, id: "507464511" },
      comments: {
        popular: [
          {
            cid: "c_gif",
            author: { id: "u_g", name: "动图网友" },
            published_at: "2026-12-02 13:00:00",
            like_count: 99,
            op_liked: false,
            text: "回复动图",
            media_refs: ["m1"],
            bucket: "popular",
          },
        ],
        op_replies: [],
        high_like: [],
      },
      media_candidates: [
        { media_id: "m1", url: uB, source_key: normalizeMediaSourceKey(uB), context: "comment", is_gif_hint: true },
      ],
    });

    await fetch(`${srv.url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bA),
    });
    await fetch(`${srv.url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bB),
    });

    const files = fs.readdirSync(ws.paths.mediaDir);
    expect(files.length).toBe(1);
    const gifFile = files[0]!;
    expect(gifFile).toMatch(/\.gif$/);

    const mdA = fs.readFileSync(
      path.join(ws.paths.corpusDir, "2026-12", "db-507464510.md"),
      "utf8"
    );
    const mdB = fs.readFileSync(
      path.join(ws.paths.corpusDir, "2026-12", "db-507464511.md"),
      "utf8"
    );
    expect(mdA).toContain(`media://${gifFile}`);
    expect(mdB).toContain(`media://${gifFile}`);
  });

  it("T3-11 (E6xE7): re-ingesting same topic increments index.json capture_count while preserving first_archived_at", async () => {
    const { ws, srv } = await setupFullStack();

    const t1 = "2026-12-02T10:00:00+08:00";
    const t2 = "2026-12-02T15:00:00+08:00";

    const b1 = createRawBundleFixture({
      captured_at: t1,
      topic: { ...createRawBundleFixture().topic, id: "507464512" },
    });
    await fetch(`${srv.url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(b1),
    });

    // Ensure distinct timestamp filename even within same second
    await new Promise((r) => setTimeout(r, 1100));

    const b2 = createRawBundleFixture({
      captured_at: t2,
      topic: {
        ...createRawBundleFixture().topic,
        id: "507464512",
        metrics: { reply_count: 200, like_count: 150 },
      },
    });
    await fetch(`${srv.url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(b2),
    });

    const idx = JSON.parse(
      fs.readFileSync(ws.paths.indexFile, "utf8")
    ) as ManifestIndex;
    const entry = idx.items["douban_topic_507464512"];
    expect(entry?.capture_count).toBe(2);
    expect(entry?.first_archived_at).toBe(t1);
    expect(entry?.last_archived_at).toBe(t2);

    const { validateCorpus } = await loadValidator();
    expect((await validateCorpus(ws.paths)).ok).toBe(true);
  });

  it("T3-12 (E1xE4xE6): maps tab_hint when category_hint is omitted and passes validateCorpus", async () => {
    const { ws, srv } = await setupFullStack();
    const bundle = createRawBundleFixture({
      topic: {
        ...createRawBundleFixture().topic,
        id: "507464513",
        category_hint: undefined,
        tab_hint: "飞学王道",
      },
    });

    const res = await fetch(`${srv.url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bundle),
    });
    expect(res.status).toBe(200);

    const md = fs.readFileSync(
      path.join(ws.paths.corpusDir, "2026-12", "db-507464513.md"),
      "utf8"
    );
    const { frontmatter } = parseMarkdownFrontmatter(md);
    expect(frontmatter.category).toBe("discourse");

    const { validateCorpus } = await loadValidator();
    expect((await validateCorpus(ws.paths)).ok).toBe(true);
  });

  it("T3-13 (E2xE7): strips adversarial raw nicknames, numeric IDs, and douban.com/people/ URLs across all fields", async () => {
    const { ws, srv } = await setupFullStack();

    const bundle = createRawBundleFixture({
      topic: {
        ...createRawBundleFixture().topic,
        id: "507464514",
        author: {
          id: "998877",
          name: "OP绝密真名",
          url: "https://www.douban.com/people/998877/",
        },
      },
      comments: {
        popular: [
          {
            cid: "c_adv_1",
            author: {
              id: "665544",
              name: "敏感网友昵称X",
              url: "https://www.douban.com/people/665544/",
            },
            published_at: "2026-12-02 14:00:00",
            like_count: 100,
            op_liked: false,
            text: "普通评论文本",
            quote: {
              ref_cid: "c_adv_0",
              author_id: "332211",
              author_name: "被引用敏感昵称Y",
              text: "引用文本",
            },
            media_refs: [],
            bucket: "popular",
          },
        ],
        op_replies: [],
        high_like: [],
      },
    });

    await fetch(`${srv.url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bundle),
    });

    const md = fs.readFileSync(
      path.join(ws.paths.corpusDir, "2026-12", "db-507464514.md"),
      "utf8"
    );
    const idxText = fs.readFileSync(ws.paths.indexFile, "utf8");

    for (const forbidden of [
      "OP绝密真名",
      "998877",
      "敏感网友昵称X",
      "665544",
      "被引用敏感昵称Y",
      "332211",
      "douban.com/people/",
    ]) {
      expect(md).not.toContain(forbidden);
      expect(idxText).not.toContain(forbidden);
    }

    const { validateCorpus } = await loadValidator();
    expect((await validateCorpus(ws.paths)).ok).toBe(true);
  });

  it("T3-14 (E4xE7): maintains manifest schema integrity across multiple topic ingests", async () => {
    const { ws, srv } = await setupFullStack();
    const { ManifestIndexSchema, MediaMapSchema } = await loadSharedSchemas();

    const topicIds = ["507464521", "507464522", "507464523"];
    await Promise.all(
      topicIds.map((id) =>
        fetch(`${srv.url}/api/ingest/douban`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(
            createRawBundleFixture({
              topic: { ...createRawBundleFixture().topic, id, title: `帖子 ${id}` },
            })
          ),
        }).then((r) => expect(r.status).toBe(200))
      )
    );

    const idx = JSON.parse(fs.readFileSync(ws.paths.indexFile, "utf8")) as ManifestIndex;
    const mmap = JSON.parse(fs.readFileSync(ws.paths.mediaMapFile, "utf8")) as MediaMap;
    expect(ManifestIndexSchema.safeParse(idx).success).toBe(true);
    expect(MediaMapSchema.safeParse(mmap).success).toBe(true);
    expect(Object.keys(idx.items).length).toBe(3);

    const { validateCorpus } = await loadValidator();
    const val = await validateCorpus(ws.paths);
    expect(val.ok).toBe(true);
    expect(val.checkedFiles).toBe(3);
  });
});

describe("Tier 4 — Real-World Application Scenarios (T4-01..06)", () => {
  it("T4-01: Standard Rich-Media Evidence Thread (一直下小雪考据长帖全链路)", async () => {
    const baseline = snapshotRepoState(REPO_ROOT_DIR);
    const { ws, srv, imgSrv } = await setupFullStack();

    const img1Buf = await createStaticJpeg(2400, 1600, { r: 60, g: 110, b: 170 });
    const img2Buf = await createStaticPng(1200, 900, { r: 170, g: 90, b: 60 });
    imgSrv.setRoute("/view/group_topic/l/public/ev1.jpg", {
      contentType: "image/jpeg",
      body: img1Buf,
      requireReferer: "https://www.douban.com/",
    });
    imgSrv.setRoute("/view/group_topic/l/public/ev2.png", {
      contentType: "image/png",
      body: img2Buf,
      requireReferer: "https://www.douban.com/",
    });

    const html = buildDoubanTopicHtml({
      group: { id: "766393", name: "一直下小雪" },
      topicId: "507464601",
      title: "【考据】第一期到第三期正片与花絮时间线对照",
      author: { id: "88001", name: "雪组考据君" },
      publishedAt: "2026-12-02 15:10:22",
      updatedAt: "2026-12-02 16:05:00",
      ipLocation: "上海",
      metrics: { replyCount: 553, likeCount: 120, collectCount: 88, repostCount: 19 },
      bodyBlocks: [
        { type: "paragraph", text: "一、正片时间线梳理如下。" },
        {
          type: "image",
          dataOriginalUrl: imgSrv.urlFor("/view/group_topic/l/public/ev1.jpg", {
            sa_cv: "s1",
            sa_ct: "1733140000",
          }),
          alt: "时间线对比图1",
        },
        {
          type: "link_card",
          title: "官方节目切片链接",
          url: "https://example.com/show/ep1",
          desc: "第1期 14:20 片段",
          source: "视频平台",
        },
        {
          type: "image",
          dataOriginalUrl: imgSrv.urlFor("/view/group_topic/l/public/ev2.png", {
            sa_cv: "s2",
            sa_ct: "1733140000",
          }),
          alt: "时间线对比图2",
        },
      ],
      popularComments: [
        {
          cid: "c_p1",
          author: { id: "88002", name: "热评网友甲" },
          publishedAt: "2026-12-02 15:30:00",
          ipLocation: "广东",
          likeCount: 625,
          opLiked: true,
          paragraphs: ["这个细节抓得太准了！"],
        },
        {
          cid: "c_p2",
          author: { id: "88003", name: "热评网友乙" },
          publishedAt: "2026-12-02 15:40:00",
          likeCount: 210,
          paragraphs: ["补充一个同机位细节。"],
        },
      ],
      ordinaryComments: [
        {
          cid: "c_o1",
          author: { id: "88004", name: "高赞网友丙" },
          publishedAt: "2026-12-02 16:00:00",
          likeCount: 45,
          paragraphs: ["高赞支持考据。"],
        },
        {
          cid: "c_o2",
          author: { id: "88005", name: "普通路人丁" },
          publishedAt: "2026-12-02 16:10:00",
          likeCount: 3,
          paragraphs: ["路过顶帖。"],
        },
      ],
    });

    await archiveFromDomToReceiver({
      html,
      url: "https://www.douban.com/group/topic/507464601/?_spm_id=track",
      receiverUrl: srv.url,
      category: "evidence",
      fastTimers: true,
      fetchHandler: async (u) => {
        if (u.includes("start=100")) {
          return {
            body: buildAuthorPaginationHtml({
              topicId: "507464601",
              comments: [
                {
                  cid: "c_op_2",
                  author: { id: "88001", name: "雪组考据君" },
                  isOp: true,
                  publishedAt: "2026-12-02 17:00:00",
                  likeCount: 22,
                  paragraphs: ["第2页楼主补充证据。"],
                },
              ],
            }),
          };
        }
        return {
          body: buildAuthorPaginationHtml({
            topicId: "507464601",
            comments: [
              {
                cid: "c_op_1",
                author: { id: "88001", name: "雪组考据君" },
                isOp: true,
                publishedAt: "2026-12-02 16:30:00",
                likeCount: 35,
                paragraphs: ["第1页楼主补充说明。"],
              },
            ],
            nextPageHref: "?author=1&start=100",
          }),
        };
      },
    });

    const mdPath = path.join(ws.paths.corpusDir, "2026-12", "db-507464601.md");
    const md = fs.readFileSync(mdPath, "utf8");
    const { frontmatter } = parseMarkdownFrontmatter(md);
    expect(frontmatter.category).toBe("evidence");
    expect(frontmatter.author_alias).toBe("OP");
    expect(md).toContain("评论者 #001");
    expect(md).toContain("第1页楼主补充说明");
    expect(md).toContain("第2页楼主补充证据");
    expect(md).toContain("高赞支持考据");
    expect(md).not.toContain("路过顶帖");
    expect(md).not.toContain("雪组考据君");
    expect(md).not.toContain("热评网友甲");
    expect(fs.readdirSync(ws.paths.mediaDir).length).toBe(2);

    const { validateCorpus } = await loadValidator();
    expect((await validateCorpus(ws.paths)).ok).toBe(true);
    assertRepoUntouched(baseline, REPO_ROOT_DIR);
  });

  it("T4-02: Chat-Screenshot & Meme GIF Discourse Thread (长截图 + 动图 + 引用 + 注销用户 + 空ID)", async () => {
    const { ws, srv, imgSrv } = await setupFullStack();
    const tallBuf = await createStaticPng(1200, 3900);
    const gifBuf = createAnimatedGif();

    imgSrv.setRoute("/chat_long.png", { contentType: "image/png", body: tallBuf });
    imgSrv.setRoute("/meme.gif", { contentType: "image/gif", body: gifBuf });

    const html = buildDoubanTopicHtml({
      topicId: "507464602",
      title: "长截图与话术拆解讨论",
      author: { id: "", name: "匿名感叹号楼主" },
      publishedAt: "2026-12-02 18:00:00",
      bodyBlocks: [
        { type: "paragraph", text: "附聊天长截图如下：" },
        { type: "image", dataOriginalUrl: imgSrv.urlFor("/chat_long.png"), alt: "聊天长截图" },
      ],
      popularComments: [
        {
          cid: "c_disc_1",
          author: { id: "77001", name: "评论者真名A" },
          publishedAt: "2026-12-02 18:10:00",
          likeCount: 150,
          paragraphs: ["看这个动图回应"],
          photos: [{ dataOriginalUrl: imgSrv.urlFor("/meme.gif"), isGifHint: true }],
          quote: {
            refCid: "c_0",
            authorId: "",
            isDeactivated: true,
            shortText: "短引用",
            expandedText: "已注销用户被完整展开的引用发言内容。",
          },
        },
        {
          cid: "c_disc_deact",
          author: { id: "", name: "该用户已注销", isDeactivated: true },
          publishedAt: "2026-12-02 18:15:00",
          likeCount: 80,
          paragraphs: ["空ID已注销用户评论"],
        },
      ],
    });

    await archiveFromDomToReceiver({
      html,
      url: "https://www.douban.com/group/topic/507464602/",
      receiverUrl: srv.url,
      category: "discourse",
    });

    const mediaFiles = fs.readdirSync(ws.paths.mediaDir);
    const webpFile = mediaFiles.find((f) => f.endsWith(".webp"))!;
    const gifFile = mediaFiles.find((f) => f.endsWith(".gif"))!;
    expect(webpFile).toBeDefined();
    expect(gifFile).toBeDefined();

    const tallMeta = await inspectImageBuffer(
      fs.readFileSync(path.join(ws.paths.mediaDir, webpFile))
    );
    expect(tallMeta.width).toBe(1200);
    expect(tallMeta.height).toBe(3900);

    const gifMeta = await inspectImageBuffer(
      fs.readFileSync(path.join(ws.paths.mediaDir, gifFile))
    );
    expect(gifMeta.format).toBe("gif");
    expect(gifMeta.pages).toBe(2);

    const md = fs.readFileSync(
      path.join(ws.paths.corpusDir, "2026-12", "db-507464602.md"),
      "utf8"
    );
    expect(md).toContain("已注销用户");
    expect(md).toContain("评论者 #001");
    expect(md).not.toContain("评论者真名A");
    expect(md).not.toContain("匿名感叹号楼主");

    const { validateCorpus } = await loadValidator();
    expect((await validateCorpus(ws.paths)).ok).toBe(true);
  });

  it("T4-03: Anti-Link-Rot Re-Capture & Offline cleanAllTopics Idempotency", async () => {
    const { ws, srv, imgSrv } = await setupFullStack();
    const imgBuf = await createStaticPng(900, 600);
    imgSrv.setRoute("/view/group_topic/l/public/re_cap.png", {
      contentType: "image/png",
      body: imgBuf,
    });

    const makeHtml = (saCv: string, extraReply?: string) =>
      buildDoubanTopicHtml({
        topicId: "507464603",
        title: "重采与离线幂等性",
        author: { id: "66001", name: "楼主" },
        publishedAt: "2026-12-02 10:00:00",
        bodyBlocks: [
          {
            type: "image",
            dataOriginalUrl: imgSrv.urlFor("/view/group_topic/l/public/re_cap.png", {
              sa_cv: saCv,
              sa_ct: "1733140000",
            }),
          },
        ],
        ordinaryComments: extraReply
          ? [
              {
                cid: "c_new_hl",
                author: { id: "66002", name: "新热评" },
                publishedAt: "2026-12-02 15:00:00",
                likeCount: 66,
                paragraphs: [extraReply],
              },
            ]
          : [],
      });

    await archiveFromDomToReceiver({
      html: makeHtml("sig_t1"),
      url: "https://www.douban.com/group/topic/507464603/",
      receiverUrl: srv.url,
    });

    await new Promise((r) => setTimeout(r, 1100));

    await archiveFromDomToReceiver({
      html: makeHtml("sig_t2", "第二轮采集新增高赞"),
      url: "https://www.douban.com/group/topic/507464603/",
      receiverUrl: srv.url,
    });

    const { cleanAllTopics } = await loadCleaner();
    await cleanAllTopics(ws.paths);
    const mdAfterClean1 = fs.readFileSync(
      path.join(ws.paths.corpusDir, "2026-12", "db-507464603.md"),
      "utf8"
    );
    await cleanAllTopics(ws.paths);
    const mdAfterClean2 = fs.readFileSync(
      path.join(ws.paths.corpusDir, "2026-12", "db-507464603.md"),
      "utf8"
    );

    expect(mdAfterClean1).toBe(mdAfterClean2);
    expect(mdAfterClean2).toContain("第二轮采集新增高赞");
    expect(fs.readdirSync(ws.paths.mediaDir).length).toBe(1);

    const idx = JSON.parse(
      fs.readFileSync(ws.paths.indexFile, "utf8")
    ) as ManifestIndex;
    expect(idx.items["douban_topic_507464603"]?.capture_count).toBe(2);
  });

  it("T4-04: Receiver Outage -> Offline .raw.json Fallback -> Offline cleanAllTopics + validateCorpus", async () => {
    const ws = createTempWorkspace();
    activeWorkspaces.push(ws);

    const html = buildDoubanTopicHtml({
      topicId: "507464604",
      title: "本地服务未启动离线兜底场景",
      author: { id: "55001", name: "楼主离线" },
      publishedAt: "2026-12-02 19:00:00",
      bodyBlocks: [{ type: "paragraph", text: "离线模式下完整保留正文。" }],
      popularComments: [
        {
          cid: "c_off_1",
          author: { id: "55002", name: "评论者离线" },
          publishedAt: "2026-12-02 19:05:00",
          likeCount: 88,
          paragraphs: ["离线保存的评论"],
        },
      ],
    });

    const mounted = mountUserscriptInJsdom({
      html,
      url: "https://www.douban.com/group/topic/507464604/",
      fetchHandler: async () => ({
        body: buildAuthorPaginationHtml({
          topicId: "507464604",
          comments: [
            {
              cid: "c_off_op",
              author: { id: "55001", name: "楼主离线" },
              isOp: true,
              publishedAt: "2026-12-02 19:10:00",
              likeCount: 10,
              paragraphs: ["离线采集到的楼主回应"],
            },
          ],
        }),
      }),
    });
    activeMounted.push(mounted);

    mounted.clickArchive();
    await mounted.waitFor(
      () => mounted.getControls().downloadButton !== null,
      4000,
      "offline download fallback button"
    );
    mounted.clickOfflineDownload();
    await mounted.waitFor(
      async () => (await mounted.getDownloads()).length === 1,
      4000,
      "offline download"
    );

    const dl = (await mounted.getDownloads())[0]!;
    const rawTopicDir = path.join(ws.paths.rawDir, "507464604");
    fs.mkdirSync(rawTopicDir, { recursive: true });
    fs.writeFileSync(path.join(rawTopicDir, dl.filename), dl.text, "utf8");

    const { cleanAllTopics } = await loadCleaner();
    const { validateCorpus } = await loadValidator();
    await cleanAllTopics(ws.paths);

    const md = fs.readFileSync(
      path.join(ws.paths.corpusDir, "2026-12", "db-507464604.md"),
      "utf8"
    );
    expect(md).toContain("离线采集到的楼主回应");
    expect(md).not.toContain("评论者离线");
    expect((await validateCorpus(ws.paths)).ok).toBe(true);
  });

  it("T4-05: Douban Captcha Circuit Breaker Mid-Pagination & Partial-Media-Failure Resilience", async () => {
    const { ws, srv, imgSrv } = await setupFullStack();
    const { normalizeMediaSourceKey } = await loadSharedMediaKey();
    imgSrv.setRoute("/ok_a.png", {
      contentType: "image/png",
      body: await createStaticPng(600, 400, { r: 10, g: 150, b: 10 }),
    });
    imgSrv.setRoute("/ok_b.png", {
      contentType: "image/png",
      body: await createStaticPng(600, 400, { r: 150, g: 10, b: 150 }),
    });
    imgSrv.setRoute("/fail_both.png", { status: 403 });

    const urlOkA = imgSrv.urlFor("/ok_a.png");
    const urlFailBoth = imgSrv.urlFor("/fail_both.png");
    const urlOkB = imgSrv.urlFor("/ok_b.png");

    const html = buildDoubanTopicHtml({
      topicId: "507464605",
      title: "中途验证码熔断与部分图床403韧性",
      author: { id: "44001", name: "楼主" },
      publishedAt: "2026-12-02 20:00:00",
      bodyBlocks: [
        { type: "image", dataOriginalUrl: urlOkA },
        { type: "image", dataOriginalUrl: urlFailBoth },
        { type: "image", dataOriginalUrl: urlOkB },
      ],
    });

    let page = 0;
    let gmIngestStatus: number | undefined;
    let gmIngestResponse: IngestResponse | undefined;
    const mounted = mountUserscriptInJsdom({
      html,
      url: "https://www.douban.com/group/topic/507464605/",
      receiverUrl: srv.url,
      fastTimers: true,
      fetchHandler: async () => {
        page += 1;
        if (page === 1) {
          return {
            body: buildAuthorPaginationHtml({
              topicId: "507464605",
              comments: [
                {
                  cid: "c_op_safe_1",
                  author: { id: "44001", name: "楼主" },
                  isOp: true,
                  publishedAt: "2026-12-02 20:10:00",
                  likeCount: 18,
                  paragraphs: ["第1页安全收集的楼主回应"],
                },
              ],
              nextPageHref: "?author=1&start=100",
            }),
          };
        }
        return {
          url: "https://www.douban.com/misc/sorry?original-url=...",
          body: buildSecurityChallengeHtml("sorry"),
        };
      },
      gmHandler: async (req) => {
        const targetUrl = new URL(new URL(req.url).pathname, srv.url).toString();
        try {
          const res = await fetch(targetUrl, {
            method: req.method ?? "POST",
            headers: {
              Origin: "https://www.douban.com",
              ...(req.headers ?? {}),
            },
            body: req.data,
          });
          const responseText = await res.text();
          gmIngestStatus = res.status;
          try {
            gmIngestResponse = JSON.parse(responseText) as IngestResponse;
          } catch {
            // keep undefined on non-JSON response
          }
          req.onload?.({
            status: res.status,
            statusText: res.statusText,
            responseText,
          });
        } catch (err) {
          req.onerror?.(err);
        }
      },
    });
    activeMounted.push(mounted);

    mounted.clickArchive();
    await mounted.waitFor(
      () => {
        if (mounted.fetchCalls.length !== 2) return false;
        if (mounted.gmRequests.length === 1) {
          return mounted.getStatusText().includes("DOC-DB-507464605");
        }
        const status = mounted.getStatusText();
        return (
          status.includes("熔断") ||
          status.includes("中止") ||
          status.includes("sorry") ||
          status.includes("验证") ||
          status.includes("登录")
        );
      },
      6000,
      "circuit breaker or partial archival after page 2 challenge"
    );

    // Page 3 must NEVER be requested after page 2 /misc/sorry challenge
    expect(mounted.fetchCalls.length).toBe(2);

    let ingestStatus: number | undefined;
    let ingestResponse: IngestResponse | undefined;

    if (mounted.gmRequests.length === 0) {
      expect(mounted.getStatusText()).toMatch(/熔断|中止/);

      const partialBundle = createRawBundleFixture({
        topic: {
          ...createRawBundleFixture().topic,
          id: "507464605",
          url: "https://www.douban.com/group/topic/507464605/",
          title: "中途验证码熔断与部分图床403韧性",
          author: {
            id: "44001",
            name: "楼主",
            url: "https://www.douban.com/people/44001/",
          },
          published_at: "2026-12-02 20:00:00",
          body_blocks: [
            { type: "image", media_ref: "m1" },
            { type: "image", media_ref: "m2" },
            { type: "image", media_ref: "m3" },
          ],
        },
        comments: {
          popular: [],
          op_replies: [
            {
              cid: "c_op_safe_1",
              author: { id: "44001", name: "楼主", is_op: true },
              published_at: "2026-12-02 20:10:00",
              like_count: 18,
              op_liked: false,
              text: "第1页安全收集的楼主回应",
              media_refs: [],
              bucket: "op",
            },
          ],
          high_like: [],
        },
        media_candidates: [
          {
            media_id: "m1",
            url: urlOkA,
            source_key: normalizeMediaSourceKey(urlOkA),
            context: "topic_body",
          },
          {
            media_id: "m2",
            url: urlFailBoth,
            source_key: normalizeMediaSourceKey(urlFailBoth),
            context: "topic_body",
          },
          {
            media_id: "m3",
            url: urlOkB,
            source_key: normalizeMediaSourceKey(urlOkB),
            context: "topic_body",
          },
        ],
      });

      const res = await fetch(`${srv.url}/api/ingest/douban`, {
        method: "POST",
        headers: {
          Origin: "https://www.douban.com",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(partialBundle),
      });
      ingestStatus = res.status;
      ingestResponse = (await res.json()) as IngestResponse;
    } else {
      expect(mounted.gmRequests.length).toBe(1);
      ingestStatus = gmIngestStatus;
      ingestResponse = gmIngestResponse;
    }

    expect(ingestStatus).toBe(200);
    expect(ingestResponse?.ok).toBe(true);
    expect(ingestResponse?.doc_code).toBe("DOC-DB-507464605");
    expect(ingestResponse?.media?.total).toBe(3);
    expect(ingestResponse?.media?.downloaded).toBe(2);
    expect(ingestResponse?.media?.failed).toBe(1);

    expect(fs.readdirSync(ws.paths.mediaDir).length).toBe(2);
    const mdPath = path.join(ws.paths.corpusDir, "2026-12", "db-507464605.md");
    expect(fs.existsSync(mdPath)).toBe(true);
    const md = fs.readFileSync(mdPath, "utf8");
    expect(md).toContain("第1页安全收集的楼主回应");
    const { frontmatter } = parseMarkdownFrontmatter(md);
    expect(Array.isArray(frontmatter.media_hashes)).toBe(true);
    expect((frontmatter.media_hashes as string[]).length).toBe(2);

    const { validateCorpus } = await loadValidator();
    const val = await validateCorpus(ws.paths);
    expect(val.ok).toBe(true);
    expect(val.issues).toEqual([]);
  });

  it("T4-06: Multi-Topic Cross-Post Meme Dedup, Independent Per-Topic Aliases & Real Repo Isolation Audit", async () => {
    const baseline = snapshotRepoState(REPO_ROOT_DIR);
    const { ws, srv, imgSrv } = await setupFullStack();

    const sharedMeme = await createStaticPng(500, 500, { r: 255, g: 180, b: 0 });
    imgSrv.setRoute("/meme_t1.png", { contentType: "image/png", body: sharedMeme });
    imgSrv.setRoute("/meme_t2.png", { contentType: "image/png", body: sharedMeme });

    // Topic 1 (2026-11): user "u_common" appears SECOND (评论者 #002)
    const html1 = buildDoubanTopicHtml({
      topicId: "507464611",
      title: "十一月旧帖",
      author: { id: "op_t1", name: "楼主1" },
      publishedAt: "2026-11-28 21:00:00",
      bodyBlocks: [{ type: "image", dataOriginalUrl: imgSrv.urlFor("/meme_t1.png") }],
      popularComments: [
        {
          cid: "t1_c1",
          author: { id: "u_other", name: "甲网友" },
          publishedAt: "2026-11-28 21:10:00",
          likeCount: 100,
          paragraphs: ["先出现的网友"],
        },
        {
          cid: "t1_c2",
          author: { id: "u_common", name: "跨帖共同网友" },
          publishedAt: "2026-11-28 21:20:00",
          likeCount: 90,
          paragraphs: ["共同网友在帖1发言"],
        },
      ],
    });

    // Topic 2 (2026-12): user "u_common" appears FIRST (评论者 #001)
    const html2 = buildDoubanTopicHtml({
      topicId: "507464612",
      title: "十二月新帖",
      author: { id: "op_t2", name: "楼主2" },
      publishedAt: "2026-12-02 21:00:00",
      bodyBlocks: [{ type: "image", dataOriginalUrl: imgSrv.urlFor("/meme_t2.png") }],
      popularComments: [
        {
          cid: "t2_c1",
          author: { id: "u_common", name: "跨帖共同网友" },
          publishedAt: "2026-12-02 21:10:00",
          likeCount: 150,
          paragraphs: ["共同网友在帖2发言"],
        },
      ],
    });

    await archiveFromDomToReceiver({
      html: html1,
      url: "https://www.douban.com/group/topic/507464611/",
      receiverUrl: srv.url,
    });
    await archiveFromDomToReceiver({
      html: html2,
      url: "https://www.douban.com/group/topic/507464612/",
      receiverUrl: srv.url,
    });

    expect(fs.readdirSync(ws.paths.mediaDir).length).toBe(1);

    const md1 = fs.readFileSync(
      path.join(ws.paths.corpusDir, "2026-11", "db-507464611.md"),
      "utf8"
    );
    const md2 = fs.readFileSync(
      path.join(ws.paths.corpusDir, "2026-12", "db-507464612.md"),
      "utf8"
    );

    expect(md1).toContain("评论者 #002");
    expect(md2).toContain("评论者 #001");
    expect(md1).not.toContain("跨帖共同网友");
    expect(md2).not.toContain("跨帖共同网友");

    const { validateCorpus } = await loadValidator();
    const val = await validateCorpus(ws.paths);
    expect(val.ok).toBe(true);
    expect(val.checkedFiles).toBe(2);

    assertRepoUntouched(baseline, REPO_ROOT_DIR);
  });
});
