import fs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { RawDoubanTopicBundle } from "../shared/types.js";
import { buildDoubanTopicHtml } from "./helpers/dom-builder.js";
import { loadSharedMediaKey, loadSharedSchemas } from "./helpers/pipeline-api.js";
import {
  USERSCRIPT_README_PATH,
  loadUserscriptExports,
  mountUserscriptInJsdom,
  parseUserscriptMetadata,
  readUserscriptSource,
  type MountedUserscript,
} from "./helpers/userscript-runner.js";

const mountedInstances: MountedUserscript[] = [];

afterEach(() => {
  while (mountedInstances.length > 0) {
    mountedInstances.pop()?.close();
  }
});

async function collectBundleFromDom(
  html: string,
  url = "https://www.douban.com/group/topic/507464478/"
): Promise<RawDoubanTopicBundle> {
  const mounted = mountUserscriptInJsdom({
    html,
    url,
    gmHandler: (req) => {
      req.onload?.({
        status: 200,
        statusText: "OK",
        responseText: JSON.stringify({
          ok: true,
          doc_code: "DOC-DB-507464478",
          output_file: "data/corpus/douban/2026-12/db-507464478.md",
          media: { total: 0, downloaded: 0, deduplicated: 0, failed: 0 },
          comments: { popular: 0, op: 0, high_like: 0 },
        }),
      });
    },
  });
  mountedInstances.push(mounted);

  mounted.clickArchive();
  await mounted.waitFor(
    () => mounted.gmRequests.length === 1,
    4000,
    "GM_xmlhttpRequest POST"
  );

  const req = mounted.gmRequests[0];
  if (!req || !req.data) {
    throw new Error("Expected GM_xmlhttpRequest to include JSON payload");
  }
  return JSON.parse(req.data) as RawDoubanTopicBundle;
}

describe("E1 — Userscript Metadata, DOM Metadata & Body/Media Extraction", () => {
  // Tier 1: T1-E1-01..05
  it("T1-E1-01: validates Tampermonkey metadata, UMD/CJS export guard, and README presence", () => {
    const source = readUserscriptSource();
    const meta = parseUserscriptMetadata(source);

    expect(
      meta.matches.some((m) => m.includes("https://www.douban.com/group/topic/*"))
    ).toBe(true);
    expect(meta.grants).toContain("GM_xmlhttpRequest");
    expect(meta.connects).toContain("127.0.0.1");
    expect(meta.connects).toContain("localhost");

    expect(fs.existsSync(USERSCRIPT_README_PATH)).toBe(true);
    const readme = fs.readFileSync(USERSCRIPT_README_PATH, "utf8");
    expect(readme.trim().length).toBeGreaterThan(50);

    const exported = loadUserscriptExports();
    expect(typeof exported).toBe("object");
    expect(Object.keys(exported).length).toBeGreaterThan(0);
  });

  it("T1-E1-02: extracts group, canonical topic metadata, author, timestamps, IP, and metrics", async () => {
    const html = buildDoubanTopicHtml({
      group: { id: "766393", name: "一直下小雪" },
      topicId: "507464478",
      title: "   关于节目剪辑时间线的核查   ",
      author: { id: "1234567", name: "考据楼主" },
      publishedAt: "2026-12-02 15:10:22",
      updatedAt: "2026-12-02 16:05:00",
      ipLocation: "上海",
      metrics: {
        replyCount: 553,
        likeCount: 120,
        collectCount: 45,
        repostCount: 9,
      },
      bodyBlocks: [{ type: "paragraph", text: "正文测试段落。" }],
    });

    const bundle = await collectBundleFromDom(html);
    const { RawDoubanTopicBundleSchema } = await loadSharedSchemas();
    expect(RawDoubanTopicBundleSchema.safeParse(bundle).success).toBe(true);

    expect(bundle.schema_version).toBe("1.0");
    expect(bundle.platform).toBe("douban");
    expect(bundle.capture_mode).toBe("userscript");
    expect(bundle.group.id).toBe("766393");
    expect(bundle.group.name).toBe("一直下小雪");
    expect(bundle.topic.id).toBe("507464478");
    expect(bundle.topic.url).toBe("https://www.douban.com/group/topic/507464478/");
    expect(bundle.topic.title).toBe("关于节目剪辑时间线的核查");
    expect(bundle.topic.author.id).toBe("1234567");
    expect(bundle.topic.author.name).toBe("考据楼主");
    expect(bundle.topic.published_at).toContain("2026-12-02 15:10:22");
    expect(bundle.topic.updated_at).toContain("2026-12-02 16:05:00");
    expect(bundle.topic.ip_location).toContain("上海");
  });

  it("T1-E1-03: preserves interleaved paragraph, image, and link_card order in body_blocks[]", async () => {
    const html = buildDoubanTopicHtml({
      topicId: "507464478",
      title: "图文混排顺序测试",
      author: { id: "1001", name: "测试作者" },
      publishedAt: "2026-12-02 10:00:00",
      bodyBlocks: [
        { type: "paragraph", text: "第一段文字说明。" },
        {
          type: "image",
          dataOriginalUrl:
            "https://nenya1.doubanio.com/view/group_topic/l/public/p1001.jpg?sa_cv=a1&sa_ct=111",
          src: "https://img1.doubanio.com/view/group_topic/m/public/p1001.jpg",
          alt: "时间线截图",
        },
        {
          type: "link_card",
          title: "豆瓣广播引用卡片",
          url: "https://www.douban.com/people/999/status/123/",
          desc: "卡片摘要内容",
          source: "豆瓣",
        },
        { type: "paragraph", text: "第二段结论。" },
      ],
    });

    const bundle = await collectBundleFromDom(html);
    expect(bundle.topic.body_html).toContain("第一段文字说明");
    expect(bundle.topic.body_blocks.length).toBe(4);

    const b0 = bundle.topic.body_blocks[0];
    const b1 = bundle.topic.body_blocks[1];
    const b2 = bundle.topic.body_blocks[2];
    const b3 = bundle.topic.body_blocks[3];
    expect(b0).toEqual({ type: "paragraph", text: "第一段文字说明。" });
    expect(b1?.type).toBe("image");
    if (b1?.type === "image") {
      expect(b1.media_ref).toBeTruthy();
      expect(
        bundle.media_candidates.some(
          (m) => m.media_id === b1.media_ref && m.context === "topic_body"
        )
      ).toBe(true);
    }
    expect(b2).toMatchObject({
      type: "link_card",
      title: "豆瓣广播引用卡片",
      url: "https://www.douban.com/people/999/status/123/",
      desc: "卡片摘要内容",
      source: "豆瓣",
    });
    expect(b3).toEqual({ type: "paragraph", text: "第二段结论。" });
  });

  it("T1-E1-04: prioritizes data-original-url > data-photo-url > src and detects GIF overlay hint", async () => {
    const html = buildDoubanTopicHtml({
      topicId: "507464478",
      title: "图片优先级与动图提示测试",
      author: { id: "1001", name: "测试作者" },
      publishedAt: "2026-12-02 10:00:00",
      bodyBlocks: [
        {
          type: "image",
          dataOriginalUrl:
            "https://nenya1.doubanio.com/view/group_topic/l/public/p_orig.jpg?sa_cv=1",
          src: "https://img1.doubanio.com/thumb/p_orig.jpg",
          alt: "正文原图",
        },
      ],
      popularComments: [
        {
          cid: "c101",
          author: { id: "2001", name: "评论者A" },
          publishedAt: "2026-12-02 11:00:00",
          likeCount: 55,
          paragraphs: ["看这个动图"],
          photos: [
            {
              dataPhotoUrl:
                "https://nenya2.doubanio.com/view/group_topic/l/public/p_gif.gif?sa_cv=2",
              src: "https://img2.doubanio.com/thumb/p_gif.jpg",
              isGifHint: true,
            },
          ],
        },
      ],
    });

    const bundle = await collectBundleFromDom(html);
    const bodyCand = bundle.media_candidates.find(
      (m) => m.context === "topic_body"
    );
    const cmtCand = bundle.media_candidates.find((m) => m.context === "comment");

    expect(bodyCand).toBeDefined();
    expect(bodyCand?.url).toBe(
      "https://nenya1.doubanio.com/view/group_topic/l/public/p_orig.jpg?sa_cv=1"
    );
    expect(bodyCand?.fallback_url).toBe(
      "https://img1.doubanio.com/thumb/p_orig.jpg"
    );

    expect(cmtCand).toBeDefined();
    expect(cmtCand?.url).toBe(
      "https://nenya2.doubanio.com/view/group_topic/l/public/p_gif.gif?sa_cv=2"
    );
    expect(cmtCand?.fallback_url).toBe(
      "https://img2.doubanio.com/thumb/p_gif.jpg"
    );
    expect(cmtCand?.is_gif_hint).toBe(true);
  });

  it("T1-E1-05: produces source_key identical to shared normalizeMediaSourceKey", async () => {
    const { normalizeMediaSourceKey } = await loadSharedMediaKey();
    const signedUrl =
      "https://nenya1.doubanio.com/view/group_topic/l/public/p987654321.webp?sa_cv=sigABC&sa_ct=1733140000&_nc_ht=cdn";

    const html = buildDoubanTopicHtml({
      topicId: "507464478",
      title: "source_key 对齐测试",
      author: { id: "1001", name: "测试作者" },
      publishedAt: "2026-12-02 10:00:00",
      bodyBlocks: [
        {
          type: "image",
          dataOriginalUrl: signedUrl,
          src: "https://img1.doubanio.com/thumb/p987654321.jpg",
        },
      ],
    });

    const bundle = await collectBundleFromDom(html);
    const cand = bundle.media_candidates[0];
    expect(cand).toBeDefined();
    expect(cand?.source_key).toBeDefined();
    expect(cand?.source_key).toBe(normalizeMediaSourceKey(signedUrl));
  });

  // Tier 2: T2-E1-01..05
  it("T2-E1-01: strips tracking query params and hash from topic URL", async () => {
    const html = buildDoubanTopicHtml({
      topicId: "507464478",
      title: "追踪参数清洗",
      author: { id: "1001", name: "测试作者" },
      publishedAt: "2026-12-02 10:00:00",
      bodyBlocks: [{ type: "paragraph", text: "正文。" }],
    });

    const bundle = await collectBundleFromDom(
      html,
      "https://www.douban.com/group/topic/507464478/?_spm_id=xyz&from=push#last"
    );
    expect(bundle.topic.id).toBe("507464478");
    expect(bundle.topic.url).toBe("https://www.douban.com/group/topic/507464478/");
  });

  it("T2-E1-02: handles empty topic body and absent optional metadata fields cleanly", async () => {
    const html = buildDoubanTopicHtml({
      topicId: "507464478",
      title: "空正文无可选字段",
      author: { id: "1001", name: "测试作者" },
      publishedAt: "2026-12-02 10:00:00",
      bodyBlocks: [],
    });

    const bundle = await collectBundleFromDom(html);
    expect(bundle.topic.body_blocks).toEqual([]);
    expect(bundle.topic.updated_at).toBeUndefined();
    expect(bundle.topic.ip_location).toBeUndefined();
    expect(bundle.media_candidates).toEqual([]);
  });

  it("T2-E1-03: handles link_card missing optional desc and source without emitting 'undefined'", async () => {
    const html = buildDoubanTopicHtml({
      topicId: "507464478",
      title: "极简链接卡片",
      author: { id: "1001", name: "测试作者" },
      publishedAt: "2026-12-02 10:00:00",
      bodyBlocks: [
        {
          type: "link_card",
          title: "只有标题和链接的卡片",
          url: "https://example.com/article",
        },
      ],
    });

    const bundle = await collectBundleFromDom(html);
    const card = bundle.topic.body_blocks[0];
    expect(card?.type).toBe("link_card");
    if (card?.type === "link_card") {
      expect(card.title).toBe("只有标题和链接的卡片");
      expect(card.url).toBe("https://example.com/article");
      expect(card.desc).not.toBe("undefined");
      expect(card.source).not.toBe("undefined");
    }
  });

  it("T2-E1-04: falls back from missing data-original-url to data-photo-url/src and skips empty img safely", async () => {
    const html = buildDoubanTopicHtml({
      topicId: "507464478",
      title: "图片降级与空节点容错",
      author: { id: "1001", name: "测试作者" },
      publishedAt: "2026-12-02 10:00:00",
      bodyBlocks: [
        {
          type: "image",
          dataPhotoUrl: "https://nenya1.doubanio.com/photo/p2.jpg",
          src: "https://img1.doubanio.com/thumb/p2.jpg",
        },
        {
          type: "image",
          src: "https://img1.doubanio.com/view/group_topic/l/public/p3.jpg",
        },
        {
          type: "image",
          omitUrls: true,
        },
      ],
    });

    const bundle = await collectBundleFromDom(html);
    expect(bundle.media_candidates.length).toBe(2);
    expect(bundle.media_candidates[0]?.url).toBe(
      "https://nenya1.doubanio.com/photo/p2.jpg"
    );
    expect(bundle.media_candidates[1]?.url).toBe(
      "https://img1.doubanio.com/view/group_topic/l/public/p3.jpg"
    );
  });

  it("T2-E1-05: strips rotating sa_cv/sa_ct/_nc_* query params into identical source_key", async () => {
    const urlA =
      "https://nenya1.doubanio.com/view/group_topic/l/public/p555666.jpg?sa_cv=token1&sa_ct=1700000001&_nc_ht=scontent";
    const urlB =
      "https://nenya1.doubanio.com/view/group_topic/l/public/p555666.jpg?sa_cv=token2&sa_ct=1700099999&_nc_ohc=xyz";

    const bundleA = await collectBundleFromDom(
      buildDoubanTopicHtml({
        topicId: "507464478",
        title: "图A",
        author: { id: "1001", name: "测试" },
        publishedAt: "2026-12-02 10:00:00",
        bodyBlocks: [{ type: "image", dataOriginalUrl: urlA }],
      })
    );
    const bundleB = await collectBundleFromDom(
      buildDoubanTopicHtml({
        topicId: "507464478",
        title: "图B",
        author: { id: "1001", name: "测试" },
        publishedAt: "2026-12-02 10:00:00",
        bodyBlocks: [{ type: "image", dataOriginalUrl: urlB }],
      })
    );

    expect(bundleA.media_candidates[0]?.source_key).toBeTruthy();
    expect(bundleA.media_candidates[0]?.source_key).toBe(
      bundleB.media_candidates[0]?.source_key
    );
  });
});
