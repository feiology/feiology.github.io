import { afterEach, describe, expect, it } from "vitest";
import type { RawDoubanTopicBundle } from "../shared/types.js";
import { buildAuthorPaginationHtml, buildDoubanTopicHtml } from "./helpers/dom-builder.js";
import { loadSharedSchemas } from "./helpers/pipeline-api.js";
import {
  mountUserscriptInJsdom,
  type MountedUserscript,
} from "./helpers/userscript-runner.js";

const mountedInstances: MountedUserscript[] = [];

afterEach(() => {
  while (mountedInstances.length > 0) {
    mountedInstances.pop()?.close();
  }
});

function buildStandardPageHtml(opts?: { tabHint?: string }): string {
  return buildDoubanTopicHtml({
    topicId: "507464478",
    title: "UI 控制面板与离线降级测试帖",
    tabHint: opts?.tabHint,
    author: { id: "1001", name: "发帖楼主" },
    publishedAt: "2026-12-02 10:00:00",
    bodyBlocks: [{ type: "paragraph", text: "正文测试。" }],
    ordinaryComments: [
      {
        cid: "c_5",
        author: { id: "2001", name: "5赞网友" },
        publishedAt: "2026-12-02 10:10:00",
        likeCount: 5,
        paragraphs: ["5赞评论"],
      },
      {
        cid: "c_25",
        author: { id: "2002", name: "25赞网友" },
        publishedAt: "2026-12-02 10:20:00",
        likeCount: 25,
        paragraphs: ["25赞评论"],
      },
      {
        cid: "c_60",
        author: { id: "2003", name: "60赞网友" },
        publishedAt: "2026-12-02 10:30:00",
        likeCount: 60,
        paragraphs: ["60赞评论"],
      },
    ],
  });
}

describe("E3 — Userscript Control Panel UI, Receiver POST & Offline .raw.json Fallback", () => {
  // Tier 1: T1-E3-01..05
  it("T1-E3-01: renders floating control panel with 5 categories, threshold default 20, archive button, and status", () => {
    const mounted = mountUserscriptInJsdom({
      html: buildStandardPageHtml(),
    });
    mountedInstances.push(mounted);

    const controls = mounted.getControls();
    expect(controls.archiveButton.textContent).toContain("归档到 feiology");
    expect(controls.categorySelect).not.toBeNull();
    expect(controls.thresholdInput).not.toBeNull();
    expect(controls.thresholdInput?.value).toBe("20");

    const optionValues = Array.from(controls.categorySelect?.options ?? []).map(
      (o) => o.value
    );
    expect(optionValues).toEqual(
      expect.arrayContaining([
        "uncategorized",
        "evidence",
        "discourse",
        "show_clip",
        "pr_watch",
      ])
    );
  });

  it("T1-E3-02: updates category_hint and high_like filtering when user changes UI dropdown & threshold", async () => {
    const mounted = mountUserscriptInJsdom({
      html: buildStandardPageHtml(),
      gmHandler: (req) => {
        req.onload?.({
          status: 200,
          statusText: "OK",
          responseText: JSON.stringify({
            ok: true,
            doc_code: "DOC-DB-507464478",
            output_file: "data/corpus/douban/2026-12/db-507464478.md",
            media: { total: 0, downloaded: 0, deduplicated: 0, failed: 0 },
            comments: { popular: 0, op: 0, high_like: 1 },
          }),
        });
      },
    });
    mountedInstances.push(mounted);

    mounted.selectCategory("discourse");
    mounted.setThreshold(50);
    mounted.clickArchive();

    await mounted.waitFor(() => mounted.gmRequests.length === 1, 4000, "POST");
    const bundle = JSON.parse(
      mounted.gmRequests[0]?.data ?? "{}"
    ) as RawDoubanTopicBundle;

    expect(bundle.topic.category_hint).toBe("discourse");
    expect(bundle.comments.high_like.map((c) => c.cid)).toEqual(["c_60"]);
  });

  it("T1-E3-03: POSTs RawDoubanTopicBundle to http://127.0.0.1:43123/api/ingest/douban and displays DOC-DB status", async () => {
    const mounted = mountUserscriptInJsdom({
      html: buildStandardPageHtml(),
      gmHandler: (req) => {
        req.onload?.({
          status: 200,
          statusText: "OK",
          responseText: JSON.stringify({
            ok: true,
            doc_code: "DOC-DB-507464478",
            output_file: "data/corpus/douban/2026-12/db-507464478.md",
            media: { total: 0, downloaded: 0, deduplicated: 0, failed: 0 },
            comments: { popular: 0, op: 0, high_like: 2 },
          }),
        });
      },
    });
    mountedInstances.push(mounted);

    mounted.clickArchive();
    await mounted.waitFor(
      () => mounted.getStatusText().includes("DOC-DB-507464478"),
      4000,
      "DOC-DB status text"
    );

    const req = mounted.gmRequests[0];
    expect(req?.method?.toUpperCase()).toBe("POST");
    expect(req?.url).toBe("http://127.0.0.1:43123/api/ingest/douban");
    const { RawDoubanTopicBundleSchema } = await loadSharedSchemas();
    const parsed = JSON.parse(req?.data ?? "{}") as unknown;
    expect(RawDoubanTopicBundleSchema.safeParse(parsed).success).toBe(true);
  });

  it("T1-E3-04: shows offline download button on connection refusal and exports valid .raw.json", async () => {
    const mounted = mountUserscriptInJsdom({
      html: buildStandardPageHtml(),
      gmHandler: (req) => {
        req.onerror?.(new Error("ECONNREFUSED"));
      },
    });
    mountedInstances.push(mounted);

    mounted.clickArchive();
    await mounted.waitFor(
      () => mounted.getControls().downloadButton !== null,
      4000,
      "offline download fallback button"
    );

    mounted.clickOfflineDownload();
    await mounted.waitFor(
      async () => (await mounted.getDownloads()).length >= 1,
      4000,
      "offline .raw.json download"
    );

    const downloads = await mounted.getDownloads();
    const dl = downloads[0];
    expect(dl).toBeDefined();
    expect(dl?.filename).toMatch(/507464478.*\.raw\.json$/);

    const { RawDoubanTopicBundleSchema } = await loadSharedSchemas();
    expect(RawDoubanTopicBundleSchema.safeParse(dl?.json).success).toBe(true);
  });

  it("T1-E3-05: guards against duplicate clicks while archival is in progress", async () => {
    let resolveFetch!: (val: { body: string }) => void;
    const pendingFetch = new Promise<{ body: string }>((res) => {
      resolveFetch = res;
    });

    const mounted = mountUserscriptInJsdom({
      html: buildStandardPageHtml(),
      fetchHandler: () => pendingFetch,
      gmHandler: (req) => {
        req.onload?.({
          status: 200,
          statusText: "OK",
          responseText: JSON.stringify({
            ok: true,
            doc_code: "DOC-DB-507464478",
            output_file: "data/corpus/douban/2026-12/db-507464478.md",
            media: { total: 0, downloaded: 0, deduplicated: 0, failed: 0 },
            comments: { popular: 0, op: 0, high_like: 2 },
          }),
        });
      },
    });
    mountedInstances.push(mounted);

    mounted.clickArchive();
    mounted.clickArchive();
    mounted.clickArchive();

    resolveFetch({
      body: buildAuthorPaginationHtml({ topicId: "507464478", comments: [] }),
    });

    await mounted.waitFor(
      () => mounted.getStatusText().includes("DOC-DB-507464478"),
      4000,
      "single run completion"
    );
    expect(mounted.fetchCalls.length).toBe(1);
    expect(mounted.gmRequests.length).toBe(1);
  });

  // Tier 2: T2-E3-01..05
  it("T2-E3-01: supports threshold=0 (all ordinary comments) and threshold=999999 (empty high_like)", async () => {
    const mounted0 = mountUserscriptInJsdom({
      html: buildStandardPageHtml(),
      gmHandler: (req) =>
        req.onload?.({
          status: 200,
          statusText: "OK",
          responseText: JSON.stringify({ ok: true, doc_code: "DOC-DB-507464478" }),
        }),
    });
    mountedInstances.push(mounted0);
    mounted0.setThreshold(0);
    mounted0.clickArchive();
    await mounted0.waitFor(() => mounted0.gmRequests.length === 1, 4000, "POST 0");
    const b0 = JSON.parse(mounted0.gmRequests[0]?.data ?? "{}") as RawDoubanTopicBundle;
    expect(b0.comments.high_like.length).toBe(3);

    const mountedHigh = mountUserscriptInJsdom({
      html: buildStandardPageHtml(),
      gmHandler: (req) =>
        req.onload?.({
          status: 200,
          statusText: "OK",
          responseText: JSON.stringify({ ok: true, doc_code: "DOC-DB-507464478" }),
        }),
    });
    mountedInstances.push(mountedHigh);
    mountedHigh.setThreshold(999999);
    mountedHigh.clickArchive();
    await mountedHigh.waitFor(
      () => mountedHigh.gmRequests.length === 1,
      4000,
      "POST 999999"
    );
    const bHigh = JSON.parse(
      mountedHigh.gmRequests[0]?.data ?? "{}"
    ) as RawDoubanTopicBundle;
    expect(bHigh.comments.high_like).toEqual([]);
  });

  it("T2-E3-02: activates offline fallback on GM_xmlhttpRequest timeout and HTTP 500", async () => {
    const mountedTimeout = mountUserscriptInJsdom({
      html: buildStandardPageHtml(),
      gmHandler: (req) => {
        req.ontimeout?.();
      },
    });
    mountedInstances.push(mountedTimeout);
    mountedTimeout.clickArchive();
    await mountedTimeout.waitFor(
      () => mountedTimeout.getControls().downloadButton !== null,
      4000,
      "fallback on timeout"
    );

    const mounted500 = mountUserscriptInJsdom({
      html: buildStandardPageHtml(),
      gmHandler: (req) => {
        req.onload?.({
          status: 500,
          statusText: "Internal Server Error",
          responseText: JSON.stringify({ ok: false, error: "Server exploded" }),
        });
      },
    });
    mountedInstances.push(mounted500);
    mounted500.clickArchive();
    await mounted500.waitFor(
      () => mounted500.getControls().downloadButton !== null,
      4000,
      "fallback on HTTP 500"
    );
  });

  it("T2-E3-03: falls back safely to threshold=20 on non-numeric or empty input", async () => {
    const mounted = mountUserscriptInJsdom({
      html: buildStandardPageHtml(),
      gmHandler: (req) =>
        req.onload?.({
          status: 200,
          statusText: "OK",
          responseText: JSON.stringify({ ok: true, doc_code: "DOC-DB-507464478" }),
        }),
    });
    mountedInstances.push(mounted);

    mounted.setThreshold("not-a-number");
    mounted.clickArchive();
    await mounted.waitFor(() => mounted.gmRequests.length === 1, 4000, "POST");
    const bundle = JSON.parse(
      mounted.gmRequests[0]?.data ?? "{}"
    ) as RawDoubanTopicBundle;
    // With default threshold 20, c_25 and c_60 are included, c_5 excluded
    expect(bundle.comments.high_like.map((c) => c.cid)).toEqual(["c_25", "c_60"]);
  });

  it("T2-E3-04: defaults category_hint to uncategorized while preserving tab_hint if present", async () => {
    const mounted = mountUserscriptInJsdom({
      html: buildStandardPageHtml({ tabHint: "飞学王道" }),
      gmHandler: (req) =>
        req.onload?.({
          status: 200,
          statusText: "OK",
          responseText: JSON.stringify({ ok: true, doc_code: "DOC-DB-507464478" }),
        }),
    });
    mountedInstances.push(mounted);

    mounted.clickArchive();
    await mounted.waitFor(() => mounted.gmRequests.length === 1, 4000, "POST");
    const bundle = JSON.parse(
      mounted.gmRequests[0]?.data ?? "{}"
    ) as RawDoubanTopicBundle;

    expect(bundle.topic.category_hint).toBe("uncategorized");
    if (bundle.topic.tab_hint !== undefined) {
      expect(bundle.topic.tab_hint).toBe("飞学王道");
    }
  });

  it("T2-E3-05: re-enables archive button after failure so user can retry successfully", async () => {
    let attempt = 0;
    const mounted = mountUserscriptInJsdom({
      html: buildStandardPageHtml(),
      gmHandler: (req) => {
        attempt += 1;
        if (attempt === 1) {
          req.onerror?.(new Error("Temporary offline"));
          return;
        }
        req.onload?.({
          status: 200,
          statusText: "OK",
          responseText: JSON.stringify({
            ok: true,
            doc_code: "DOC-DB-507464478",
            output_file: "data/corpus/douban/2026-12/db-507464478.md",
            media: { total: 0, downloaded: 0, deduplicated: 0, failed: 0 },
            comments: { popular: 0, op: 0, high_like: 2 },
          }),
        });
      },
    });
    mountedInstances.push(mounted);

    mounted.clickArchive();
    await mounted.waitFor(
      () =>
        mounted.getControls().downloadButton !== null &&
        !mounted.getControls().archiveButton.disabled,
      4000,
      "failure recovery and re-enabled button"
    );

    mounted.clickArchive();
    await mounted.waitFor(
      () => mounted.getStatusText().includes("DOC-DB-507464478"),
      4000,
      "retry success"
    );
    expect(mounted.gmRequests.length).toBe(2);
  });
});
