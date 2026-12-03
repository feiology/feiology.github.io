import { afterEach, describe, expect, it } from "vitest";
import type { RawDoubanTopicBundle } from "../shared/types.js";
import {
  buildAuthorPaginationHtml,
  buildDoubanTopicHtml,
  buildSecurityChallengeHtml,
} from "./helpers/dom-builder.js";
import {
  mountUserscriptInJsdom,
  type MockFetchResponse,
  type MountedUserscript,
} from "./helpers/userscript-runner.js";

const mountedInstances: MountedUserscript[] = [];

afterEach(() => {
  while (mountedInstances.length > 0) {
    mountedInstances.pop()?.close();
  }
});

async function runArchive(options: {
  html: string;
  url?: string;
  fetchHandler?: (resolvedUrl: string) => Promise<MockFetchResponse>;
  fastTimers?: boolean;
}): Promise<{ bundle: RawDoubanTopicBundle; mounted: MountedUserscript }> {
  const mounted = mountUserscriptInJsdom({
    html: options.html,
    url: options.url,
    fetchHandler: options.fetchHandler,
    fastTimers: options.fastTimers,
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
    5000,
    "GM_xmlhttpRequest POST"
  );

  const req = mounted.gmRequests[0];
  if (!req?.data) {
    throw new Error("Expected GM_xmlhttpRequest payload");
  }
  return {
    bundle: JSON.parse(req.data) as RawDoubanTopicBundle,
    mounted,
  };
}

describe("E2 — Userscript Comments, Quotes, ?author=1 Pagination & Circuit Breaker", () => {
  // Tier 1: T1-E2-01..05
  it("T1-E2-01: parses ul.popular-bd > li with OP icon, vote count, and op_liked reaction", async () => {
    const html = buildDoubanTopicHtml({
      topicId: "507464478",
      title: "最赞回复解析测试",
      author: { id: "1001", name: "发帖楼主" },
      publishedAt: "2026-12-02 10:00:00",
      bodyBlocks: [{ type: "paragraph", text: "正文" }],
      popularComments: [
        {
          cid: "c_pop_1",
          author: { id: "2001", name: "热评网友" },
          publishedAt: "2026-12-02 11:15:00",
          ipLocation: "广东",
          likeCount: 625,
          opLiked: true,
          paragraphs: ["第一行热评", "第二行热评"],
        },
        {
          cid: "c_pop_2",
          author: { id: "1001", name: "发帖楼主" },
          isOp: true,
          publishedAt: "2026-12-02 11:20:00",
          likeCount: 88,
          paragraphs: ["楼主热评回复"],
        },
      ],
    });

    const { bundle } = await runArchive({ html });
    expect(bundle.comments.popular.length).toBe(2);

    const p0 = bundle.comments.popular[0];
    const p1 = bundle.comments.popular[1];
    expect(p0?.cid).toBe("c_pop_1");
    expect(p0?.bucket).toBe("popular");
    expect(p0?.like_count).toBe(625);
    expect(p0?.op_liked).toBe(true);
    expect(p0?.ip_location).toBe("广东");
    expect(p0?.text).toContain("第一行热评");
    expect(p0?.text).toContain("第二行热评");

    expect(p1?.cid).toBe("c_pop_2");
    expect(p1?.author.is_op).toBe(true);
    expect(p1?.like_count).toBe(88);
  });

  it("T1-E2-02: filters ul.topic-reply by threshold (>=20) without duplicating ul.popular-bd", async () => {
    const html = buildDoubanTopicHtml({
      topicId: "507464478",
      title: "普通评论阈值与选择器隔离",
      author: { id: "1001", name: "楼主" },
      publishedAt: "2026-12-02 10:00:00",
      bodyBlocks: [{ type: "paragraph", text: "正文" }],
      popularComments: [
        {
          cid: "c_pop_only",
          author: { id: "2001", name: "最赞网友" },
          publishedAt: "2026-12-02 10:05:00",
          likeCount: 300,
          paragraphs: ["最赞区评论"],
        },
      ],
      ordinaryComments: [
        {
          cid: "c_ord_high",
          author: { id: "2002", name: "高赞网友" },
          publishedAt: "2026-12-02 10:10:00",
          likeCount: 20,
          paragraphs: ["刚好达到 20 赞"],
        },
        {
          cid: "c_ord_low",
          author: { id: "2003", name: "低赞网友" },
          publishedAt: "2026-12-02 10:12:00",
          likeCount: 19,
          paragraphs: ["低于阈值 19 赞"],
        },
      ],
    });

    const { bundle } = await runArchive({ html });
    expect(bundle.comments.popular.map((c) => c.cid)).toEqual(["c_pop_only"]);
    expect(bundle.comments.high_like.map((c) => c.cid)).toEqual(["c_ord_high"]);
    expect(bundle.comments.high_like[0]?.bucket).toBe("high_like");
  });

  it("T1-E2-03: extracts quote floor metadata and detects deactivated authors", async () => {
    const html = buildDoubanTopicHtml({
      topicId: "507464478",
      title: "引用楼层与注销账号测试",
      author: { id: "1001", name: "楼主" },
      publishedAt: "2026-12-02 10:00:00",
      bodyBlocks: [{ type: "paragraph", text: "正文" }],
      ordinaryComments: [
        {
          cid: "c_301",
          author: { id: "", name: "该用户已注销", isDeactivated: true },
          publishedAt: "2026-12-02 12:00:00",
          likeCount: 42,
          paragraphs: ["这条由已注销用户发布"],
          quote: {
            refCid: "c_290",
            authorId: "3002",
            authorName: "被引用网友",
            shortText: "原引用内容简短版",
          },
        },
      ],
    });

    const { bundle } = await runArchive({ html });
    const c = bundle.comments.high_like[0];
    expect(c).toBeDefined();
    expect(c?.author.is_deactivated).toBe(true);
    expect(c?.quote).toBeDefined();
    expect(c?.quote?.ref_cid).toBe("c_290");
    expect(c?.quote?.author_id).toBe("3002");
    expect(c?.quote?.author_name).toBe("被引用网友");
    expect(c?.quote?.text).toContain("原引用内容简短版");
  });

  it("T1-E2-04: paginates ?author=1 across 3 pages with 2000-4000ms inter-page delay", async () => {
    const html = buildDoubanTopicHtml({
      topicId: "507464478",
      title: "只看楼主多页翻页",
      author: { id: "1001", name: "楼主" },
      publishedAt: "2026-12-02 10:00:00",
      bodyBlocks: [{ type: "paragraph", text: "正文" }],
    });

    const { bundle, mounted } = await runArchive({
      html,
      fastTimers: true,
      fetchHandler: async (resolvedUrl) => {
        if (resolvedUrl.includes("start=200")) {
          return {
            body: buildAuthorPaginationHtml({
              topicId: "507464478",
              comments: [
                {
                  cid: "op_p3",
                  author: { id: "1001", name: "楼主" },
                  isOp: true,
                  publishedAt: "2026-12-02 13:00:00",
                  likeCount: 10,
                  paragraphs: ["第3页楼主回复"],
                },
              ],
            }),
          };
        }
        if (resolvedUrl.includes("start=100")) {
          return {
            body: buildAuthorPaginationHtml({
              topicId: "507464478",
              comments: [
                {
                  cid: "op_p2",
                  author: { id: "1001", name: "楼主" },
                  isOp: true,
                  publishedAt: "2026-12-02 12:00:00",
                  likeCount: 15,
                  paragraphs: ["第2页楼主回复"],
                },
              ],
              nextPageHref: "?author=1&start=200",
            }),
          };
        }
        return {
          body: buildAuthorPaginationHtml({
            topicId: "507464478",
            comments: [
              {
                cid: "op_p1",
                author: { id: "1001", name: "楼主" },
                isOp: true,
                publishedAt: "2026-12-02 11:00:00",
                likeCount: 5,
                paragraphs: ["第1页楼主回复"],
              },
            ],
            nextPageHref: "?author=1&start=100",
          }),
        };
      },
    });

    expect(mounted.fetchCalls.length).toBe(3);
    expect(mounted.fetchCalls[0]?.url).toContain("?author=1");
    expect(mounted.fetchCalls[0]?.init?.credentials).toBe("include");

    const pageDelays = mounted.recordedDelays.filter((ms) => ms >= 1000);
    expect(pageDelays.length).toBeGreaterThanOrEqual(2);
    for (const ms of pageDelays) {
      expect(ms).toBeGreaterThanOrEqual(2000);
      expect(ms).toBeLessThanOrEqual(4000);
    }

    expect(bundle.comments.op_replies.map((c) => c.cid)).toEqual([
      "op_p1",
      "op_p2",
      "op_p3",
    ]);
    expect(bundle.comments.op_replies.every((c) => c.bucket === "op")).toBe(true);
  });

  it("T1-E2-05: circuit breaker aborts immediately on /accounts/login or captcha without retrying", async () => {
    const html = buildDoubanTopicHtml({
      topicId: "507464478",
      title: "登录跳转熔断测试",
      author: { id: "1001", name: "楼主" },
      publishedAt: "2026-12-02 10:00:00",
      bodyBlocks: [{ type: "paragraph", text: "正文" }],
    });

    const mounted = mountUserscriptInJsdom({
      html,
      fetchHandler: async () => ({
        status: 200,
        url: "https://www.douban.com/accounts/login?redir=...",
        body: buildSecurityChallengeHtml("login"),
      }),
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
      () =>
        mounted.fetchCalls.length === 1 &&
        (mounted.gmRequests.length === 1 ||
          mounted.getStatusText().includes("登录") ||
          mounted.getStatusText().includes("验证") ||
          mounted.getStatusText().includes("中止") ||
          mounted.getStatusText().includes("熔断")),
      4000,
      "circuit breaker reaction"
    );

    // Must not retry the login/captcha request
    expect(mounted.fetchCalls.length).toBe(1);
    if (mounted.gmRequests[0]?.data) {
      const parsed = JSON.parse(mounted.gmRequests[0].data) as RawDoubanTopicBundle;
      expect(parsed.comments.op_replies).toEqual([]);
    }
  });

  // Tier 2: T2-E2-01..05
  it("T2-E2-01: returns popular: [] when ul.popular-bd is absent and parses unvoted '赞' as 0", async () => {
    const html = buildDoubanTopicHtml({
      topicId: "507464478",
      title: "无最赞区且零赞评论",
      author: { id: "1001", name: "楼主" },
      publishedAt: "2026-12-02 10:00:00",
      bodyBlocks: [{ type: "paragraph", text: "正文" }],
      popularComments: undefined,
      ordinaryComments: [
        {
          cid: "c_zero",
          author: { id: "2001", name: "零赞路人" },
          publishedAt: "2026-12-02 10:30:00",
          likeCount: 0,
          omitZeroCount: true,
          paragraphs: ["无人点赞"],
        },
      ],
    });

    const { bundle } = await runArchive({ html });
    expect(bundle.comments.popular).toEqual([]);
    expect(bundle.comments.high_like).toEqual([]);
  });

  it("T2-E2-02: parses span.pubtime with/without IP and '已赞 (552)' vote format", async () => {
    const html = buildDoubanTopicHtml({
      topicId: "507464478",
      title: "pubtime 与已赞格式",
      author: { id: "1001", name: "楼主" },
      publishedAt: "2026-12-02 10:00:00",
      bodyBlocks: [{ type: "paragraph", text: "正文" }],
      ordinaryComments: [
        {
          cid: "c_with_ip",
          author: { id: "2001", name: "网友1" },
          publishedAt: "2026-12-02 16:51:03",
          ipLocation: "广东",
          likeCount: 552,
          voted: true,
          paragraphs: ["带IP和已赞"],
        },
        {
          cid: "c_no_ip",
          author: { id: "2002", name: "网友2" },
          publishedAt: "2026-12-02 17:01:09",
          likeCount: 31,
          paragraphs: ["无IP"],
        },
      ],
    });

    const { bundle } = await runArchive({ html });
    const c1 = bundle.comments.high_like.find((c) => c.cid === "c_with_ip");
    const c2 = bundle.comments.high_like.find((c) => c.cid === "c_no_ip");
    expect(c1?.published_at).toBe("2026-12-02 16:51:03");
    expect(c1?.ip_location).toBe("广东");
    expect(c1?.like_count).toBe(552);

    expect(c2?.published_at).toBe("2026-12-02 17:01:09");
    expect(c2?.ip_location).toBeUndefined();
    expect(c2?.like_count).toBe(31);
  });

  it("T2-E2-03: prefers expanded quote text over truncated short text and marks deactivated quote author", async () => {
    const html = buildDoubanTopicHtml({
      topicId: "507464478",
      title: "展开引用与注销被引用者",
      author: { id: "1001", name: "楼主" },
      publishedAt: "2026-12-02 10:00:00",
      bodyBlocks: [{ type: "paragraph", text: "正文" }],
      ordinaryComments: [
        {
          cid: "c_quote_exp",
          author: { id: "2001", name: "评论者" },
          publishedAt: "2026-12-02 12:00:00",
          likeCount: 35,
          paragraphs: ["回复展开引用"],
          quote: {
            refCid: "c_old",
            authorId: "",
            isDeactivated: true,
            shortText: "截断短文本...",
            expandedText: "这里是完整的展开后引用全文内容，包含完整上下文。",
          },
        },
      ],
    });

    const { bundle } = await runArchive({ html });
    const q = bundle.comments.high_like[0]?.quote;
    expect(q).toBeDefined();
    expect(q?.is_deactivated).toBe(true);
    expect(q?.text).toContain("这里是完整的展开后引用全文内容");
  });

  it("T2-E2-04: caps ?author=1 pagination strictly at 10 pages even when .paginator .next a persists", async () => {
    const html = buildDoubanTopicHtml({
      topicId: "507464478",
      title: "10页熔断上限测试",
      author: { id: "1001", name: "楼主" },
      publishedAt: "2026-12-02 10:00:00",
      bodyBlocks: [{ type: "paragraph", text: "正文" }],
    });

    let pageNum = 0;
    const { bundle, mounted } = await runArchive({
      html,
      fastTimers: true,
      fetchHandler: async () => {
        pageNum += 1;
        return {
          body: buildAuthorPaginationHtml({
            topicId: "507464478",
            comments: [
              {
                cid: `op_page_${pageNum}`,
                author: { id: "1001", name: "楼主" },
                isOp: true,
                publishedAt: "2026-12-02 12:00:00",
                likeCount: 5,
                paragraphs: [`第 ${pageNum} 页内容`],
              },
            ],
            nextPageHref: `?author=1&start=${pageNum * 100}`,
          }),
        };
      },
    });

    expect(mounted.fetchCalls.length).toBe(10);
    expect(bundle.comments.op_replies.length).toBe(10);
  });

  it("T2-E2-05: aborts immediately on page 2 sec.douban.com / /misc/sorry without requesting page 3", async () => {
    const html = buildDoubanTopicHtml({
      topicId: "507464478",
      title: "第2页触发风控熔断",
      author: { id: "1001", name: "楼主" },
      publishedAt: "2026-12-02 10:00:00",
      bodyBlocks: [{ type: "paragraph", text: "正文" }],
    });

    let callCount = 0;
    const mounted = mountUserscriptInJsdom({
      html,
      fastTimers: true,
      fetchHandler: async () => {
        callCount += 1;
        if (callCount === 1) {
          return {
            body: buildAuthorPaginationHtml({
              topicId: "507464478",
              comments: [
                {
                  cid: "op_page_1",
                  author: { id: "1001", name: "楼主" },
                  isOp: true,
                  publishedAt: "2026-12-02 12:00:00",
                  likeCount: 5,
                  paragraphs: ["第1页正常楼主回应"],
                },
              ],
              nextPageHref: "?author=1&start=100",
            }),
          };
        }
        return {
          url: "https://sec.douban.com/b?r=...",
          body: buildSecurityChallengeHtml("sec"),
        };
      },
      gmHandler: (req) => {
        req.onload?.({
          status: 200,
          statusText: "OK",
          responseText: JSON.stringify({
            ok: true,
            doc_code: "DOC-DB-507464478",
            output_file: "data/corpus/douban/2026-12/db-507464478.md",
            media: { total: 0, downloaded: 0, deduplicated: 0, failed: 0 },
            comments: { popular: 0, op: 1, high_like: 0 },
          }),
        });
      },
    });
    mountedInstances.push(mounted);

    mounted.clickArchive();
    await mounted.waitFor(
      () =>
        mounted.fetchCalls.length === 2 &&
        (mounted.gmRequests.length === 1 ||
          mounted.getStatusText().includes("验证") ||
          mounted.getStatusText().includes("中止") ||
          mounted.getStatusText().includes("熔断")),
      5000,
      "page 2 circuit breaker"
    );

    expect(mounted.fetchCalls.length).toBe(2);
    if (mounted.gmRequests[0]?.data) {
      const bundle = JSON.parse(mounted.gmRequests[0].data) as RawDoubanTopicBundle;
      expect(bundle.comments.op_replies.map((c) => c.cid)).toEqual(["op_page_1"]);
    }
  });
});
