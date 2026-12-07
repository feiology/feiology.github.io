import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeMediaSourceKey as sharedNormalizeMediaSourceKey } from "../shared/media-key.js";
import { RawDoubanTopicBundleSchema } from "../shared/schemas.js";
import type { RawDoubanTopicBundle } from "../shared/types.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const USERSCRIPT_PATH = path.join(__dirname, "douban-feiology.user.js");
const FIXTURES_DIR = path.join(__dirname, "fixtures");

function readFixture(name: string): string {
  return fs.readFileSync(path.join(FIXTURES_DIR, name), "utf-8");
}

interface PaginationTelemetry {
  pagesFetched: number;
  hitPageLimit: boolean;
  abortedReason: string | null;
}

interface UserscriptApi {
  DEFAULT_RECEIVER_URL: string;
  DEFAULT_ARCHIVED_IDS_URL: string;
  DEFAULT_HIGH_LIKE_THRESHOLD: number;
  DEFAULT_MAX_OP_PAGES: number;
  DEFAULT_OP_DELAY_RANGE: [number, number];
  DEFAULT_BATCH_DELAY_RANGE: [number, number];
  CircuitBreakerError: new (reason: string) => Error & { reason: string };
  normalizeMediaSourceKey: (rawUrl: string) => string;
  canonicalizeTopicUrl: (rawUrl: string, topicId?: string) => string;
  parseVoteCount: (rawText: string) => number;
  isTopicPath: (pathname: string) => boolean;
  isGroupListPath: (pathname: string) => boolean;
  isGroupSearchPath: (pathname: string) => boolean;
  matchesRowFilter: (
    row: { title: string; replyCount?: number },
    queryStr: string,
    minReplies?: number
  ) => boolean;
  isNonContentGroupRow: (title: string) => boolean;
  extractGroupListRows: (doc: Document) => Array<{
    topicId: string;
    url: string;
    title: string;
    replyCount: number;
    isNonContent: boolean;
    rowEl: HTMLElement;
    titleCellEl: HTMLElement;
    linkEl: HTMLAnchorElement;
  }>;
  fetchArchivedIds: (
    gmRequestFn?: (req: GmXhrRequest) => void,
    endpoint?: string
  ) => Promise<Set<string>>;
  archiveSingleTopicByUrl: (
    topicUrl: string,
    options?: Record<string, unknown>
  ) => Promise<{
    topicId: string;
    docCode: string;
    bundle: RawDoubanTopicBundle;
    pagination: PaginationTelemetry;
  }>;
  runBatchArchiveQueue: (
    items: Array<{ topicId: string; url: string; title: string }>,
    options?: Record<string, unknown>
  ) => Promise<{
    total: number;
    succeeded: Array<{ topicId: string; title: string; docCode: string }>;
    failed: Array<{ topicId: string; title: string; error: string }>;
    stoppedByUser: boolean;
    abortedByCircuitBreaker: string | null;
  }>;
  mountGroupBatchPanel: (
    doc: Document,
    win: Window,
    options?: Record<string, unknown>
  ) => HTMLElement | null;
  extractTopicBody: (
    doc: Document,
    mediaRegistry?: unknown
  ) => {
    body_html: string;
    body_blocks: RawDoubanTopicBundle["topic"]["body_blocks"];
    mediaRegistry: { candidates: RawDoubanTopicBundle["media_candidates"] };
  };
  parseCommentsFromDocument: (
    doc: Document,
    options?: Record<string, unknown>
  ) => {
    popular: RawDoubanTopicBundle["comments"]["popular"];
    high_like: RawDoubanTopicBundle["comments"]["high_like"];
    mediaRegistry: { candidates: RawDoubanTopicBundle["media_candidates"] };
  };
  detectCircuitBreaker: (
    status: number,
    responseUrl: string,
    htmlText: string,
    doc: Document | null
  ) => { triggered: boolean; reason: string };
  parseTopicPage: (
    doc: Document,
    inputUrl: string,
    options?: Record<string, unknown>
  ) => RawDoubanTopicBundle;
  fetchAllOpReplies: (options: {
    topicId: string;
    baseOrigin?: string;
    fetchFn?: (url: string, init?: RequestInit) => Promise<MockResponse>;
    DOMParserCtor?: typeof DOMParser;
    maxPages?: number;
    delayRange?: [number, number];
    sleepFn?: (ms: number) => Promise<void>;
    randomFn?: () => number;
  }) => Promise<{
    comments: RawDoubanTopicBundle["comments"]["op_replies"];
    pagination: PaginationTelemetry;
    mediaRegistry: { candidates: RawDoubanTopicBundle["media_candidates"] };
  }>;
  collectTopicBundle: (
    doc: Document,
    inputUrl: string,
    options?: Record<string, unknown>
  ) => Promise<{
    bundle: RawDoubanTopicBundle;
    pagination: PaginationTelemetry;
  }>;
  mountControlPanel: (
    doc: Document,
    win: Window,
    options?: Record<string, unknown>
  ) => HTMLElement;
  bootstrap: (options?: Record<string, unknown>) => HTMLElement | null;
}

interface MockResponse {
  ok: boolean;
  status: number;
  url: string;
  text: () => Promise<string>;
}

interface GmXhrRequest {
  method: string;
  url: string;
  headers?: Record<string, string>;
  data?: string;
  timeout?: number;
  onload?: (res: { status: number; responseText: string }) => void;
  onerror?: (err: { error?: string }) => void;
  ontimeout?: () => void;
}

function loadUserscriptInDom(
  html: string,
  url: string,
  overrides?: {
    fetchFn?: (reqUrl: string, init?: RequestInit) => Promise<MockResponse>;
    gmXhrFn?: (req: GmXhrRequest) => void;
    disableAutoInit?: boolean;
  }
): { dom: JSDOM; api: UserscriptApi } {
  const source = fs.readFileSync(USERSCRIPT_PATH, "utf-8");
  const dom = new JSDOM(html, { url });
  const mod: { exports: Partial<UserscriptApi> } = { exports: {} };

  const sandbox: Record<string, unknown> = {
    module: mod,
    exports: mod.exports,
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    DOMParser: dom.window.DOMParser,
    URL,
    URLSearchParams,
    Blob: dom.window.Blob,
    Set,
    Map,
    Promise,
    Error,
    Number,
    String,
    Array,
    Math,
    JSON,
    console,
    setTimeout,
    clearTimeout,
    __FEIOLOGY_DISABLE_AUTO_INIT__: overrides?.disableAutoInit ?? true,
    fetch: overrides?.fetchFn,
    GM_xmlhttpRequest: overrides?.gmXhrFn,
  };
  sandbox.globalThis = sandbox;

  vm.runInNewContext(source, sandbox, { filename: USERSCRIPT_PATH });
  return {
    dom,
    api: mod.exports as UserscriptApi,
  };
}

function makeResponse(
  html: string,
  options?: { status?: number; url?: string }
): MockResponse {
  const status = options?.status ?? 200;
  return {
    ok: status >= 200 && status < 300,
    status,
    url: options?.url ?? "https://www.douban.com/group/topic/507464478/?author=1",
    text: async () => html,
  };
}

describe("douban-feiology.user.js", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("contains complete Tampermonkey metadata block", () => {
    const source = fs.readFileSync(USERSCRIPT_PATH, "utf-8");
    expect(source).toContain("// ==UserScript==");
    expect(source).toContain("// @version      0.3.0");
    expect(source).toContain("// @match        https://www.douban.com/group/topic/*");
    expect(source).toContain("// @match        https://www.douban.com/group/*");
    expect(source).toContain("// @grant        GM_xmlhttpRequest");
    expect(source).toContain("// @connect      127.0.0.1");
    expect(source).toContain("// @connect      localhost");
    expect(source).toContain("// @run-at       document-end");
    expect(source).toContain("// @noframes");
  });

  it("matches pipeline/shared/media-key.ts normalizeMediaSourceKey across all edge cases", () => {
    const { api } = loadUserscriptInDom("<html><body></body></html>", "https://www.douban.com/group/topic/507464478/");
    const samples = [
      "",
      "   ",
      "https://nenya1.doubanio.com/view/group_topic/l/public/p100001.jpg?sa_cv=sig123&sa_ct=1733150000",
      "https://img9.doubanio.com/view/photo/l/public/p999.webp?_nc_ht=scontent&_nc_cat=1&TS=12345&Sign=xyz&TOKEN=t1&Expires=99&auth_key=k&cache=1&cb=2&rand=3&t=4&_=5&utm_source=douban&X-Oss-Signature=abc&x-cos-sign=def&x-amz-security-token=ghi",
      "//IMG3.DOUBANIO.COM/view/photo/l/public/p111.jpg?sa_cv=1#top",
      "http://IMG3.DOUBANIO.COM:80/view/photo/l/public/p111.jpg#section",
      "https://img3.doubanio.com:443/view/photo/l/public/p111.jpg",
      "https://img1.doubanio.com/img.jpg?z=2&sa_cv=x&a=1&m=3",
      "data:image/png;base64,iVBORw0KGgo=",
      "blob:https://www.douban.com/1234-5678",
      "/view/photo/l/public/p1.jpg?sa_cv=1&b=2&a=1#h",
      ":::not-a-valid-url#frag",
    ];

    for (const sample of samples) {
      expect(api.normalizeMediaSourceKey(sample)).toBe(
        sharedNormalizeMediaSourceKey(sample)
      );
    }
  });

  it("extracts valid RawDoubanTopicBundle from Page 1 + ?author=1 fixtures and satisfies Zod schema", async () => {
    const page1Html = readFixture("topic-page-1.html");
    const author1Html = readFixture("author-page-1.html");
    const author2Html = readFixture("author-page-2.html");

    const fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchMock = async (reqUrl: string, init?: RequestInit): Promise<MockResponse> => {
      fetchCalls.push({ url: reqUrl, init });
      if (reqUrl.includes("start=100")) {
        return makeResponse(author2Html, { url: reqUrl });
      }
      return makeResponse(author1Html, { url: reqUrl });
    };

    const { dom, api } = loadUserscriptInDom(
      page1Html,
      "https://www.douban.com/group/topic/507464478/?_spm_id=tracking123#comments"
    );

    const { bundle, pagination } = await api.collectTopicBundle(
      dom.window.document,
      dom.window.location.href,
      {
        categoryHint: "evidence",
        highLikeThreshold: 20,
        fetchFn: fetchMock,
        DOMParserCtor: dom.window.DOMParser,
        delayRange: [0, 0],
      }
    );

    // Schema validation + ensure pagination telemetry is NOT attached to RawDoubanTopicBundle
    const validated = RawDoubanTopicBundleSchema.parse(bundle);
    expect("pagination" in bundle).toBe(false);
    expect(pagination).toEqual({
      pagesFetched: 2,
      hitPageLimit: false,
      abortedReason: null,
    });

    // Metadata & canonical URL
    expect(validated.group).toEqual({
      id: "766393",
      name: "一直下小雪",
      url: "https://www.douban.com/group/766393/",
    });
    expect(validated.topic.id).toBe("507464478");
    expect(validated.topic.url).toBe("https://www.douban.com/group/topic/507464478/");
    expect(validated.topic.title).toBe("关于最近时间线的几处考据对比");
    expect(validated.topic.tab_hint).toBe("事件考据");
    expect(validated.topic.category_hint).toBe("evidence");
    expect(validated.topic.author).toEqual({
      id: "11223344",
      name: "考据楼主昵称",
      url: "https://www.douban.com/people/11223344/",
      is_op: true,
      is_deactivated: false,
    });
    expect(validated.topic.published_at).toBe("2026-12-02 15:10:22");
    expect(validated.topic.updated_at).toBe("2026-12-02 15:45:00");
    expect(validated.topic.ip_location).toBe("上海");
    expect(validated.topic.metrics).toEqual({
      reply_count: 553,
      like_count: 120,
      collect_count: 34,
      repost_count: 9,
    });

    // Ordered body blocks & .link-card-cover img exclusion
    expect(validated.topic.body_blocks).toEqual([
      { type: "paragraph", text: "第一段文字说明。\n换行后的补充内容。" },
      { type: "image", media_ref: "m1", alt: "时间线截图一" },
      {
        type: "link_card",
        title: "公开访谈文字实录",
        url: "https://example.com/archive/doc-1",
        desc: "2025 年秋季节目衍生访谈汇总",
        source: "example.com",
      },
      { type: "paragraph", text: "第二段文字总结，详见下方评论补充。" },
    ]);

    const candidateUrls = validated.media_candidates.map((m) => m.url);
    expect(
      candidateUrls.some((u) => u.includes("cover_should_not_be_image_block"))
    ).toBe(false);

    // Media candidates: topic body + popular GIF + OP reply image
    const m1 = validated.media_candidates.find((m) => m.media_id === "m1");
    expect(m1).toEqual({
      media_id: "m1",
      url: "https://nenya1.doubanio.com/view/group_topic/l/public/p100001.jpg?sa_cv=sig123&sa_ct=1733150000",
      fallback_url: "https://img1.doubanio.com/view/group_topic/m/public/p100001.jpg",
      source_key: "https://nenya1.doubanio.com/view/group_topic/l/public/p100001.jpg",
      context: "topic_body",
      is_gif_hint: false,
    });

    // Popular comments
    expect(validated.comments.popular).toHaveLength(2);
    const pop0 = validated.comments.popular[0];
    expect(pop0?.cid).toBe("10001");
    expect(pop0?.like_count).toBe(625);
    expect(pop0?.op_liked).toBe(true);
    expect(pop0?.ip_location).toBe("广东");
    expect(pop0?.quote).toEqual({
      ref_cid: "9998",
      author_id: "300001",
      author_name: "被引用用户B",
      is_deactivated: false,
      text: "完整的展开引用楼层内容：当时直播时间确实对不上。",
    });
    expect(pop0?.media_refs).toHaveLength(1);
    const gifCandidate = validated.media_candidates.find(
      (m) => m.media_id === pop0?.media_refs[0]
    );
    expect(gifCandidate?.context).toBe("comment");
    expect(gifCandidate?.is_gif_hint).toBe(true);
    expect(gifCandidate?.source_key).toBe(
      "https://nenya2.doubanio.com/view/richtext/l/public/p200001.gif"
    );

    const pop1 = validated.comments.popular[1];
    expect(pop1?.cid).toBe("10002");
    expect(pop1?.author.is_op).toBe(true);
    expect(pop1?.like_count).toBe(552);
    expect(pop1?.ip_location).toBe("上海");

    // High-like comments: >= 20 only, excludes decoy #comments li
    expect(validated.comments.high_like.map((c) => c.cid)).toEqual([
      "20001",
      "20003",
    ]);
    const hl0 = validated.comments.high_like[0];
    expect(hl0?.quote).toEqual({
      ref_cid: "9990",
      author_id: "",
      author_name: "该用户已注销",
      is_deactivated: true,
      text: "已注销用户的旧发言内容",
    });

    const hlDeactivated = validated.comments.high_like[1];
    expect(hlDeactivated?.author).toEqual({
      id: "",
      name: "该用户已注销",
      is_op: false,
      is_deactivated: true,
    });
    expect(hlDeactivated?.ip_location).toBe("四川");

    // ?author=1 pagination & dedup
    expect(fetchCalls).toHaveLength(2);
    expect(fetchCalls[0]?.url).toBe(
      "https://www.douban.com/group/topic/507464478/?author=1"
    );
    expect(fetchCalls[0]?.init).toEqual({ credentials: "include" });
    expect(fetchCalls[1]?.url).toBe(
      "https://www.douban.com/group/topic/507464478/?author=1&start=100"
    );
    expect(validated.comments.op_replies.map((c) => c.cid)).toEqual([
      "10002",
      "30001",
      "30002",
    ]);
    expect(validated.comments.op_replies.every((c) => c.bucket === "op")).toBe(
      true
    );
  });

  it("handles deactivated topic OP cleanly without leaking invalid IDs", () => {
    const html = `<!DOCTYPE html><html><body>
      <div id="content">
        <h1>已注销楼主的帖子</h1>
        <div class="topic-doc">
          <h3><span class="from">来自: 该用户已注销</span></h3>
          <div class="topic-meta"><span class="create-time">2026-12-01 10:00:00</span></div>
          <div id="link-report"><div class="rich-content topic-richtext"><p>正文</p></div></div>
        </div>
        <div class="group-item"><div class="title"><a href="https://www.douban.com/group/766393/">一直下小雪</a></div></div>
      </div>
    </body></html>`;
    const { dom, api } = loadUserscriptInDom(
      html,
      "https://www.douban.com/group/topic/507464479/"
    );
    const partial = api.parseTopicPage(
      dom.window.document,
      dom.window.location.href
    );
    expect(partial.topic.author).toEqual({
      id: "",
      name: "该用户已注销",
      is_op: true,
      is_deactivated: true,
    });
    expect(RawDoubanTopicBundleSchema.safeParse(partial).success).toBe(true);
  });

  it("enforces random delay between ?author=1 pages and stops at maxPages = 10 cap", async () => {
    const { dom, api } = loadUserscriptInDom(
      "<html><body></body></html>",
      "https://www.douban.com/group/topic/507464478/"
    );

    const sleptDurations: number[] = [];
    let pageCounter = 0;
    const fetchMock = async (reqUrl: string): Promise<MockResponse> => {
      pageCounter += 1;
      const nextStart = pageCounter * 100;
      const pageHtml = `<!DOCTYPE html><html><body>
        <ul class="topic-reply">
          <li class="comment-item reply-item" data-cid="op-${pageCounter}" data-author-id="11223344">
            <div class="bg-img-green"><h4><a href="https://www.douban.com/people/11223344/">楼主</a><span class="topic-author-icon">楼主</span><span class="pubtime">2026-12-02 18:00:00</span></h4></div>
            <div class="reply-content"><div class="markdown"><p>第 ${pageCounter} 页</p></div></div>
            <a class="comment-vote">赞 (1)</a>
          </li>
        </ul>
        <div class="paginator"><span class="next"><a href="/group/topic/507464478/?author=1&amp;start=${nextStart}">后页</a></span></div>
      </body></html>`;
      return makeResponse(pageHtml, { url: reqUrl });
    };

    const res = await api.fetchAllOpReplies({
      topicId: "507464478",
      fetchFn: fetchMock,
      DOMParserCtor: dom.window.DOMParser,
      delayRange: [2000, 4000],
      randomFn: () => 0.5,
      sleepFn: async (ms) => {
        sleptDurations.push(ms);
      },
    });

    expect(pageCounter).toBe(10);
    expect(res.pagination).toEqual({
      pagesFetched: 10,
      hitPageLimit: true,
      abortedReason: null,
    });
    expect(res.comments).toHaveLength(10);
    expect(sleptDurations).toHaveLength(9);
    for (const ms of sleptDurations) {
      expect(ms).toBeGreaterThanOrEqual(2000);
      expect(ms).toBeLessThanOrEqual(4000);
    }
  });

  it("aborts ?author=1 immediately without retrying on HTTP 403/429, login redirect, sec.douban.com, /misc/sorry, and captcha HTML", async () => {
    const { dom, api } = loadUserscriptInDom(
      "<html><body></body></html>",
      "https://www.douban.com/group/topic/507464478/"
    );

    const loginHtml = readFixture("circuit-breaker-login.html");
    const captchaHtml = readFixture("circuit-breaker-captcha.html");

    const cases: Array<{ name: string; res: MockResponse }> = [
      {
        name: "HTTP 401",
        res: makeResponse("<html><body>Unauthorized</body></html>", { status: 401 }),
      },
      {
        name: "HTTP 403",
        res: makeResponse("<html><body>Forbidden</body></html>", { status: 403 }),
      },
      {
        name: "HTTP 429",
        res: makeResponse("<html><body>Rate limited</body></html>", { status: 429 }),
      },
      {
        name: "accounts/login URL",
        res: makeResponse("<html><body>ok</body></html>", {
          url: "https://accounts.douban.com/accounts/login?redir=...",
        }),
      },
      {
        name: "sec.douban.com URL",
        res: makeResponse("<html><body>ok</body></html>", {
          url: "https://sec.douban.com/verify",
        }),
      },
      {
        name: "/misc/sorry URL",
        res: makeResponse("<html><body>ok</body></html>", {
          url: "https://www.douban.com/misc/sorry?original-url=...",
        }),
      },
      {
        name: "login DOM fixture",
        res: makeResponse(loginHtml),
      },
      {
        name: "captcha DOM fixture",
        res: makeResponse(captchaHtml),
      },
    ];

    for (const tc of cases) {
      let calls = 0;
      await expect(
        api.fetchAllOpReplies({
          topicId: "507464478",
          DOMParserCtor: dom.window.DOMParser,
          delayRange: [0, 0],
          fetchFn: async () => {
            calls += 1;
            return tc.res;
          },
        })
      ).rejects.toThrow(/Circuit breaker triggered/);
      expect(calls, `Expected zero retries for ${tc.name}`).toBe(1);
    }
  });

  it("mounts floating UI, locks duplicate clicks, posts via GM_xmlhttpRequest, and displays doc_code", async () => {
    const page1Html = readFixture("topic-page-1.html");
    const author1Html = readFixture("author-page-1.html");

    let resolveFetch: ((val: MockResponse) => void) | null = null;
    const fetchMock = vi.fn(
      () =>
        new Promise<MockResponse>((resolve) => {
          resolveFetch = resolve;
        })
    );

    const gmRequests: GmXhrRequest[] = [];
    const gmXhrMock = vi.fn((req: GmXhrRequest) => {
      gmRequests.push(req);
      req.onload?.({
        status: 200,
        responseText: JSON.stringify({
          ok: true,
          doc_code: "DOC-DB-507464478",
          output_file: "data/corpus/douban/2026-12/db-507464478.md",
          media: { total: 2, downloaded: 2, deduplicated: 0, failed: 0 },
          comments: { popular: 2, op: 1, high_like: 1 },
        }),
      });
    });

    const { dom, api } = loadUserscriptInDom(
      page1Html,
      "https://www.douban.com/group/topic/507464478/"
    );

    const panel = api.mountControlPanel(dom.window.document, dom.window as unknown as Window, {
      fetchFn: fetchMock,
      gmRequestFn: gmXhrMock,
      delayRange: [0, 0],
    });

    expect(panel.id).toBe("feiology-panel");
    const catSelect = dom.window.document.getElementById(
      "feiology-category"
    ) as HTMLSelectElement;
    const thresholdInput = dom.window.document.getElementById(
      "feiology-threshold"
    ) as HTMLInputElement;
    const archiveBtn = dom.window.document.getElementById(
      "feiology-archive-btn"
    ) as HTMLButtonElement;
    const statusEl = dom.window.document.getElementById(
      "feiology-status"
    ) as HTMLElement;

    expect(thresholdInput.value).toBe("20");
    catSelect.value = "show_clip";
    thresholdInput.value = "30";

    // Rapid double click: second click must be ignored while in-flight
    archiveBtn.click();
    archiveBtn.click();
    expect(archiveBtn.disabled).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Resolve single-page ?author=1 fixture (strip .paginator .next so 1 page finishes)
    const singlePageOpHtml = author1Html.replace(
      /<div class="paginator">[\s\S]*?<\/div>/,
      ""
    );
    resolveFetch!(makeResponse(singlePageOpHtml));

    await vi.waitFor(() => {
      expect(archiveBtn.disabled).toBe(false);
    });

    expect(gmXhrMock).toHaveBeenCalledTimes(1);
    const req = gmRequests[0];
    expect(req?.method).toBe("POST");
    expect(req?.url).toBe("http://127.0.0.1:43123/api/ingest/douban");
    expect(req?.headers?.["Content-Type"]).toBe("application/json");

    const sentPayload = JSON.parse(req?.data ?? "{}");
    const validatedSent = RawDoubanTopicBundleSchema.parse(sentPayload);
    expect(validatedSent.topic.category_hint).toBe("show_clip");
    // Threshold was changed to 30 -> 20001 (38 likes) kept, 20003 (25 likes) excluded
    expect(validatedSent.comments.high_like.map((c) => c.cid)).toEqual(["20001"]);
    expect(statusEl.textContent).toContain("DOC-DB-507464478");
  });

  it("exposes offline '下载原始 JSON 文件' fallback when receiver is unreachable", async () => {
    const page1Html = readFixture("topic-page-1.html");
    const singlePageOpHtml = readFixture("author-page-1.html").replace(
      /<div class="paginator">[\s\S]*?<\/div>/,
      ""
    );

    const { dom, api } = loadUserscriptInDom(
      page1Html,
      "https://www.douban.com/group/topic/507464478/"
    );

    let capturedBlob: Blob | null = null;
    const createObjectURLSpy = vi.fn((blob: Blob) => {
      capturedBlob = blob;
      return "blob:https://www.douban.com/mock-raw-json";
    });
    const revokeObjectURLSpy = vi.fn();
    dom.window.URL.createObjectURL = createObjectURLSpy;
    dom.window.URL.revokeObjectURL = revokeObjectURLSpy;

    const clickSpy = vi
      .spyOn(dom.window.HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});

    api.mountControlPanel(dom.window.document, dom.window as unknown as Window, {
      fetchFn: async () => makeResponse(singlePageOpHtml),
      gmRequestFn: (req: GmXhrRequest) => {
        req.onerror?.({ error: "Connection refused" });
      },
      delayRange: [0, 0],
    });

    const archiveBtn = dom.window.document.getElementById(
      "feiology-archive-btn"
    ) as HTMLButtonElement;
    const downloadBtn = dom.window.document.getElementById(
      "feiology-download-btn"
    ) as HTMLButtonElement;
    const statusEl = dom.window.document.getElementById(
      "feiology-status"
    ) as HTMLElement;

    expect(downloadBtn.style.display).toBe("none");
    archiveBtn.click();

    await vi.waitFor(() => {
      expect(downloadBtn.style.display).toBe("block");
    });
    expect(statusEl.textContent).toContain("下载原始 JSON 文件");

    downloadBtn.click();
    expect(createObjectURLSpy).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(capturedBlob).not.toBeNull();
    const downloadedText = await capturedBlob!.text();
    const parsedDownload = RawDoubanTopicBundleSchema.parse(
      JSON.parse(downloadedText)
    );
    expect(parsedDownload.topic.id).toBe("507464478");
    expect(statusEl.textContent).toMatch(/507464478-.*\.raw\.json/);
  });

  it("warns user in UI and aborts without calling GM_xmlhttpRequest when circuit breaker triggers", async () => {
    const page1Html = readFixture("topic-page-1.html");
    const captchaHtml = readFixture("circuit-breaker-captcha.html");
    const gmXhrMock = vi.fn();

    const { dom, api } = loadUserscriptInDom(
      page1Html,
      "https://www.douban.com/group/topic/507464478/"
    );

    api.mountControlPanel(dom.window.document, dom.window as unknown as Window, {
      fetchFn: async () => makeResponse(captchaHtml),
      gmRequestFn: gmXhrMock,
      delayRange: [0, 0],
    });

    const archiveBtn = dom.window.document.getElementById(
      "feiology-archive-btn"
    ) as HTMLButtonElement;
    const statusEl = dom.window.document.getElementById(
      "feiology-status"
    ) as HTMLElement;

    archiveBtn.click();

    await vi.waitFor(() => {
      expect(archiveBtn.disabled).toBe(false);
    });

    expect(gmXhrMock).not.toHaveBeenCalled();
    expect(statusEl.textContent).toContain("安全熔断");
  });

  it("exposes globalThis.__FEIOLOGY_USERSCRIPT__ and auto-bootstraps only on /group/topic/<id> URLs", () => {
    const source = fs.readFileSync(USERSCRIPT_PATH, "utf-8");

    // 1. Matching topic URL auto-mounts panel
    const topicDom = new JSDOM("<html><body></body></html>", {
      url: "https://www.douban.com/group/topic/507464478/",
    });
    const topicMod: { exports: Partial<UserscriptApi> } = { exports: {} };
    const topicSandbox: Record<string, unknown> = {
      module: topicMod,
      exports: topicMod.exports,
      window: topicDom.window,
      document: topicDom.window.document,
      location: topicDom.window.location,
      DOMParser: topicDom.window.DOMParser,
      URL,
      URLSearchParams,
      Blob: topicDom.window.Blob,
      Set,
      Map,
      Promise,
      Error,
      Number,
      String,
      Array,
      Math,
      JSON,
      console,
      setTimeout,
      clearTimeout,
    };
    topicSandbox.globalThis = topicSandbox;
    vm.runInNewContext(source, topicSandbox);
    expect(topicSandbox.__FEIOLOGY_USERSCRIPT__).toBe(topicMod.exports);
    expect(topicDom.window.document.getElementById("feiology-panel")).not.toBeNull();

    // 2. Non-topic URL does NOT auto-mount panel
    const groupDom = new JSDOM("<html><body></body></html>", {
      url: "https://www.douban.com/group/766393/",
    });
    const groupMod: { exports: Partial<UserscriptApi> } = { exports: {} };
    const groupSandbox: Record<string, unknown> = {
      module: groupMod,
      exports: groupMod.exports,
      window: groupDom.window,
      document: groupDom.window.document,
      location: groupDom.window.location,
      DOMParser: groupDom.window.DOMParser,
      URL,
      URLSearchParams,
      Blob: groupDom.window.Blob,
      Set,
      Map,
      Promise,
      Error,
      Number,
      String,
      Array,
      Math,
      JSON,
      console,
      setTimeout,
      clearTimeout,
    };
    groupSandbox.globalThis = groupSandbox;
    vm.runInNewContext(source, groupSandbox);
    expect(groupDom.window.document.getElementById("feiology-panel")).toBeNull();
  });

  it("stops ?author=1 pagination cleanly on visited URL cycles (ignoring #hash) without hitting maxPages", async () => {
    const { dom, api } = loadUserscriptInDom(
      "<html><body></body></html>",
      "https://www.douban.com/group/topic/507464478/"
    );

    const requestedUrls: string[] = [];
    const fetchMock = async (reqUrl: string): Promise<MockResponse> => {
      requestedUrls.push(reqUrl);
      if (reqUrl.includes("start=100")) {
        // Cycle back to initial ?author=1 URL with a #hash fragment
        return makeResponse(
          `<!DOCTYPE html><html><body>
            <ul class="topic-reply">
              <li class="comment-item reply-item" data-cid="op-2" data-author-id="11223344">
                <div class="bg-img-green"><h4><a href="https://www.douban.com/people/11223344/">楼主</a><span class="topic-author-icon">楼主</span><span class="pubtime">2026-12-02 18:05:00</span></h4></div>
                <div class="reply-content"><div class="markdown"><p>第 2 页</p></div></div>
                <a class="comment-vote">赞 (2)</a>
              </li>
            </ul>
            <div class="paginator"><span class="next"><a href="/group/topic/507464478/?author=1#comments">后页</a></span></div>
          </body></html>`,
          { url: reqUrl }
        );
      }

      return makeResponse(
        `<!DOCTYPE html><html><body>
          <ul class="topic-reply">
            <li class="comment-item reply-item" data-cid="op-1" data-author-id="11223344">
              <div class="bg-img-green"><h4><a href="https://www.douban.com/people/11223344/">楼主</a><span class="topic-author-icon">楼主</span><span class="pubtime">2026-12-02 18:00:00</span></h4></div>
              <div class="reply-content"><div class="markdown"><p>第 1 页</p></div></div>
              <a class="comment-vote">赞 (1)</a>
            </li>
          </ul>
          <div class="paginator"><span class="next"><a href="/group/topic/507464478/?author=1&amp;start=100">后页</a></span></div>
        </body></html>`,
        { url: reqUrl }
      );
    };

    const res = await api.fetchAllOpReplies({
      topicId: "507464478",
      fetchFn: fetchMock,
      DOMParserCtor: dom.window.DOMParser,
      delayRange: [0, 0],
    });

    expect(requestedUrls).toEqual([
      "https://www.douban.com/group/topic/507464478/?author=1",
      "https://www.douban.com/group/topic/507464478/?author=1&start=100",
    ]);
    expect(res.pagination).toEqual({
      pagesFetched: 2,
      hitPageLimit: false,
      abortedReason: null,
    });
    expect(res.comments.map((c) => c.cid)).toEqual(["op-1", "op-2"]);
  });

  it("deduplicates overlapping OP reply cids across ?author=1 pages before registering media_candidates", async () => {
    const { dom, api } = loadUserscriptInDom(
      "<html><body></body></html>",
      "https://www.douban.com/group/topic/507464478/"
    );

    const overlappingPage1 = `<!DOCTYPE html><html><body>
      <ul class="topic-reply">
        <li class="comment-item reply-item" data-cid="30001" data-author-id="11223344">
          <div class="bg-img-green"><h4><a href="https://www.douban.com/people/11223344/">楼主</a><span class="topic-author-icon">楼主</span><span class="pubtime">2026-12-02 18:10:00</span></h4></div>
          <div class="reply-content">
            <div class="markdown"><p>重复楼层带图</p></div>
            <div class="comment-photos">
              <img class="cmt-img" src="https://img4.doubanio.com/view/richtext/m/public/p300001.jpg" data-original-url="https://nenya3.doubanio.com/view/richtext/l/public/p300001.jpg?sa_cv=op1" />
            </div>
          </div>
          <a class="comment-vote">赞 (1)</a>
        </li>
      </ul>
      <div class="paginator"><span class="next"><a href="/group/topic/507464478/?author=1&amp;start=100">后页</a></span></div>
    </body></html>`;

    const overlappingPage2 = `<!DOCTYPE html><html><body>
      <ul class="topic-reply">
        <li class="comment-item reply-item" id="comment-30001" data-author-id="11223344">
          <div class="bg-img-green"><h4><a href="https://www.douban.com/people/11223344/">楼主</a><span class="topic-author-icon">楼主</span><span class="pubtime">2026-12-02 18:10:00</span></h4></div>
          <div class="reply-content">
            <div class="markdown"><p>重复楼层带图</p></div>
            <div class="comment-photos">
              <img class="cmt-img" src="https://img4.doubanio.com/view/richtext/m/public/p300001.jpg" data-original-url="https://nenya3.doubanio.com/view/richtext/l/public/p300001.jpg?sa_cv=op1" />
            </div>
          </div>
          <a class="comment-vote">赞 (1)</a>
        </li>
        <li class="comment-item reply-item" data-cid="30002" data-author-id="11223344">
          <div class="bg-img-green"><h4><a href="https://www.douban.com/people/11223344/">楼主</a><span class="topic-author-icon">楼主</span><span class="pubtime">2026-12-02 18:15:00</span></h4></div>
          <div class="reply-content">
            <div class="markdown"><p>第二页新楼层带图</p></div>
            <div class="comment-photos">
              <img class="cmt-img" src="https://img4.doubanio.com/view/richtext/m/public/p300002.jpg" data-original-url="https://nenya3.doubanio.com/view/richtext/l/public/p300002.jpg?sa_cv=op2" />
            </div>
          </div>
          <a class="comment-vote">赞 (2)</a>
        </li>
      </ul>
    </body></html>`;

    const res = await api.fetchAllOpReplies({
      topicId: "507464478",
      DOMParserCtor: dom.window.DOMParser,
      delayRange: [0, 0],
      fetchFn: async (reqUrl) =>
        reqUrl.includes("start=100")
          ? makeResponse(overlappingPage2, { url: reqUrl })
          : makeResponse(overlappingPage1, { url: reqUrl }),
    });

    expect(res.comments.map((c) => c.cid)).toEqual(["30001", "30002"]);
    expect(res.mediaRegistry.candidates).toHaveLength(2);
    expect(res.mediaRegistry.candidates.map((m) => m.source_key)).toEqual([
      "https://nenya3.doubanio.com/view/richtext/l/public/p300001.jpg",
      "https://nenya3.doubanio.com/view/richtext/l/public/p300002.jpg",
    ]);
  });

  it("does not falsely trip circuit breaker on valid HTTP 200 topic/reply DOM mentioning security keywords", async () => {
    const { dom, api } = loadUserscriptInDom(
      "<html><body></body></html>",
      "https://www.douban.com/group/topic/507464478/"
    );

    const normalCommentWithKeywordsHtml = `<!DOCTYPE html><html>
      <head><title>讨论豆瓣人机验证与登录豆瓣体验 (豆瓣)</title></head>
      <body>
        <ul class="topic-reply">
          <li class="comment-item reply-item" data-cid="40001" data-author-id="11223344">
            <div class="bg-img-green"><h4><a href="https://www.douban.com/people/11223344/">楼主</a><span class="topic-author-icon">楼主</span><span class="pubtime">2026-12-02 20:00:00</span></h4></div>
            <div class="reply-content"><div class="markdown"><p>刚才豆瓣老让我人机验证，还会跳到 sec.douban.com 和 /misc/sorry，提示检测到有异常请求、请输入验证码。</p></div></div>
            <a class="comment-vote">赞 (3)</a>
          </li>
        </ul>
      </body>
    </html>`;

    const res = await api.fetchAllOpReplies({
      topicId: "507464478",
      DOMParserCtor: dom.window.DOMParser,
      delayRange: [0, 0],
      fetchFn: async (reqUrl) => makeResponse(normalCommentWithKeywordsHtml, { url: reqUrl }),
    });

    expect(res.comments).toHaveLength(1);
    expect(res.comments[0]?.text).toContain("人机验证");

    // Meanwhile, a real text-only interstitial without #content .topic-doc / ul.topic-reply still aborts
    const textOnlyInterstitial = `<!DOCTYPE html><html><head><title>豆瓣 - 验证码</title></head><body><p>检测到有异常请求，请完成人机验证。</p></body></html>`;
    await expect(
      api.fetchAllOpReplies({
        topicId: "507464478",
        DOMParserCtor: dom.window.DOMParser,
        delayRange: [0, 0],
        fetchFn: async (reqUrl) => makeResponse(textOnlyInterstitial, { url: reqUrl }),
      })
    ).rejects.toThrow(/Circuit breaker triggered/);

    // And captcha DOM selectors still trigger unconditionally even if a page contains .topic-doc
    const mixedCaptchaDoc = new dom.window.DOMParser().parseFromString(
      `<html><body><div id="content"><div class="topic-doc"></div></div><img id="captcha_image" src="/captcha" /></body></html>`,
      "text/html"
    );
    expect(
      api.detectCircuitBreaker(
        200,
        "https://www.douban.com/group/topic/507464478/?author=1",
        "",
        mixedCaptchaDoc
      ).triggered
    ).toBe(true);
  });

  it("decodes HTML entities and preserves lists, blockquotes, pre, and <br> in extractCommentText", () => {
    const html = `<!DOCTYPE html><html><body>
      <ul class="topic-reply">
        <li class="comment-item reply-item" data-cid="50001" data-author-id="5001">
          <div class="bg-img-green"><h4><a href="https://www.douban.com/people/5001/">用户甲</a><span class="pubtime">2026-12-02 20:10:00</span></h4></div>
          <div class="reply-content">
            <div class="markdown">
              <p>A &amp; B &lt;3 &quot;引用&quot;<br />第二行 &gt; 第一行</p>
              <p>要点如下：</p>
              <ul>
                <li>第一点 &amp; 证据</li>
                <li>第二点 &lt;时间线&gt;</li>
              </ul>
              <blockquote>引用块：原文 &quot;细节&quot;</blockquote>
              <pre>line1 &lt; line2\nline3 &amp; line4</pre>
            </div>
          </div>
          <a class="comment-vote">赞 (25)</a>
        </li>
        <li class="comment-item reply-item" data-cid="50002" data-author-id="5002">
          <div class="bg-img-green"><h4><a href="https://www.douban.com/people/5002/">用户乙</a><span class="pubtime">2026-12-02 20:11:00</span></h4></div>
          <div class="reply-content">
            <div class="reply-quote"><div class="reply-quote-content"><span class="short ref-content">应被剥离的引用</span></div></div>
            纯文本 &amp; 换行<br />下一行 &lt;ok&gt;
            <span class="reaction-text">楼主赞过</span>
          </div>
          <a class="comment-vote">赞 (21)</a>
        </li>
      </ul>
    </body></html>`;

    const { dom, api } = loadUserscriptInDom(
      html,
      "https://www.douban.com/group/topic/507464478/"
    );
    const parsed = api.parseCommentsFromDocument(dom.window.document, {
      highLikeThreshold: 20,
    });

    expect(parsed.high_like).toHaveLength(2);
    expect(parsed.high_like[0]?.text).toBe(
      [
        'A & B <3 "引用"\n第二行 > 第一行',
        "要点如下：",
        "第一点 & 证据",
        "第二点 <时间线>",
        '引用块：原文 "细节"',
        "line1 < line2\nline3 & line4",
      ].join("\n\n")
    );
    expect(parsed.high_like[1]?.text).toBe("纯文本 & 换行\n下一行 <ok>");
  });

  it("parses comma-formatted vote counts and topic metrics accurately", () => {
    const html = `<!DOCTYPE html><html><body>
      <div id="content">
        <h1>高热度帖子</h1>
        <div class="topic-doc">
          <h3><span class="from">来自: <a href="https://www.douban.com/people/11223344/">楼主</a></span></h3>
          <div class="topic-meta"><span class="create-time">2026-12-02 15:10:22</span></div>
          <div id="link-report"><div class="rich-content topic-richtext"><p>正文</p></div></div>
          <div class="action-react"><span class="react-num">2,345</span></div>
          <div class="action-collect"><span class="react-num">1,089</span></div>
          <span class="rec-num">12,345</span>
        </div>
        <div id="comments">
          <h2 class="topic-reply-title">回应 <span class="reply-count">1,234</span></h2>
          <ul class="topic-reply">
            <li class="comment-item reply-item" data-cid="60001" data-author-id="6001">
              <div class="bg-img-green"><h4><a href="https://www.douban.com/people/6001/">千赞用户</a><span class="pubtime">2026-12-02 20:20:00</span></h4></div>
              <div class="reply-content"><div class="markdown"><p>千赞评论</p></div></div>
              <a class="comment-vote">已赞 (1,200)</a>
            </li>
          </ul>
        </div>
        <div class="group-item"><div class="title"><a href="https://www.douban.com/group/766393/">一直下小雪</a></div></div>
      </div>
    </body></html>`;

    const { dom, api } = loadUserscriptInDom(
      html,
      "https://www.douban.com/group/topic/507464478/"
    );
    expect(api.parseVoteCount("已赞 (1,200)")).toBe(1200);
    expect(api.parseVoteCount("赞 (1,234,567)")).toBe(1234567);
    expect(api.parseVoteCount(", ")).toBe(0);

    const partial = api.parseTopicPage(
      dom.window.document,
      dom.window.location.href,
      { highLikeThreshold: 20 }
    );
    expect(partial.topic.metrics).toEqual({
      reply_count: 1234,
      like_count: 2345,
      collect_count: 1089,
      repost_count: 12345,
    });
    expect(partial.comments.high_like.map((c) => c.cid)).toEqual(["60001"]);
    expect(partial.comments.high_like[0]?.like_count).toBe(1200);
  });

  it("ignores .image-container / .image-wrapper / .image-gif-container inside .link-card-cover even when outer wrapper misses isLinkCardElement", () => {
    const html = `<!DOCTYPE html><html><body>
      <div id="link-report">
        <div class="rich-content topic-richtext">
          <p>正文前段</p>
          <div class="custom-card-outer">
            <a href="https://example.com/article">
              <div class="link-card-cover">
                <div class="image-container">
                  <img src="https://img9.doubanio.com/cover-nested.jpg" alt="封面" />
                </div>
                <div class="image-wrapper">
                  <img src="https://img9.doubanio.com/cover-wrapper.jpg" />
                </div>
                <div class="image-gif-container" data-render-type="video">
                  <img src="https://img9.doubanio.com/cover-gif.gif" />
                </div>
              </div>
              <div class="nested-body">
                <div class="link-card-title">外链标题</div>
              </div>
            </a>
          </div>
          <div class="image-container">
            <img src="https://img9.doubanio.com/real-body-image.jpg" alt="正文真实图片" />
          </div>
        </div>
      </div>
    </body></html>`;

    const { dom, api } = loadUserscriptInDom(
      html,
      "https://www.douban.com/group/topic/507464478/"
    );
    const body = api.extractTopicBody(dom.window.document);

    expect(body.mediaRegistry.candidates).toHaveLength(1);
    expect(body.mediaRegistry.candidates[0]?.url).toBe(
      "https://img9.doubanio.com/real-body-image.jpg"
    );
    expect(body.body_blocks).toEqual([
      { type: "paragraph", text: "正文前段" },
      {
        type: "link_card",
        title: "外链标题",
        url: "https://example.com/article",
      },
      { type: "image", media_ref: "m1", alt: "正文真实图片" },
    ]);
  });

  it("prefers custom /people/<slug>/ over numeric data-author-id in extractCommentQuote", () => {
    const html = `<!doctype html>
    <html><body>
      <ul class="popular-bd">
        <li class="comment-item reply-item" data-cid="c2" data-author-id="99990000">
          <div class="bg-img-green">
            <h4><a href="https://www.douban.com/people/bob_slug/">Bob</a><span class="pubtime">2026-12-02 15:12:00</span></h4>
          </div>
          <div class="reply-quote">
            <div class="reply-quote-content" data-ref-cid="c1" data-author-id="12345678">
              <span class="short ref-content">原评论</span>
              <span class="pubdate"><a href="https://www.douban.com/people/alice_slug/">Alice</a></span>
            </div>
          </div>
          <div class="reply-content"><p>回复</p></div>
          <div class="operation_div"><a class="comment-vote">赞 (30)</a></div>
        </li>
      </ul>
    </body></html>`;

    const { dom, api } = loadUserscriptInDom(
      html,
      "https://www.douban.com/group/topic/507464478/"
    );
    const parsed = api.parseCommentsFromDocument(dom.window.document);
    expect(parsed.popular).toHaveLength(1);
    expect(parsed.popular[0]?.quote).toEqual({
      ref_cid: "c1",
      author_id: "alice_slug",
      author_name: "Alice",
      is_deactivated: false,
      text: "原评论",
    });
  });

  it("extracts Douban .topic-card-container embedded posts as canonical link_card blocks and ignores sqxs cover images & bare 已编辑", () => {
    const html = `<!doctype html>
    <html><body>
      <div class="group-item"><div class="title"><a href="https://www.douban.com/group/766393/">一直下小雪</a></div></div>
      <div id="content">
        <h1>不得不看｜如日中天合集贴</h1>
        <div class="topic-doc">
          <div class="from"><a href="https://www.douban.com/people/288279443/">淡淡的绿</a></div>
          <div class="topic-meta">
            <span class="create-time">2026-12-03 00:11:01</span>
            <span class="update-time">已编辑</span>
            <span class="ip-location">山东</span>
          </div>
        </div>
        <div id="link-report">
          <div class="rich-content topic-richtext">
            <p>评论区提名链接</p>
            <a class="topic-card-container" href="https://www.douban.com/group/topic/507511361/?_spm_id=MTU2OTU5MTg0">
              <div class="topic-card">
                <div class="topic-card-cover">
                  <img src="https://img3.doubanio.com/view/group_topic/sqxs/public/p111.webp" />
                </div>
                <div class="topic-card-info">
                  <div class="topic-card-title">如日中天和07年的爆料算对应上了吗</div>
                  <div class="topic-card-desc">所以07年飞飞快要被放弃了...</div>
                  <div class="topic-card-source">一直下小雪</div>
                </div>
              </div>
            </a>
            <a class="topic-card-container" href="https://www.douban.com/group/topic/507514075/?_spm_id=MjYzNDkxNzA2">
              <div class="topic-card">
                <div class="topic-card-cover"></div>
                <div class="topic-card-info">
                  <div class="topic-card-title">08年北京欢迎你大合唱舞台</div>
                  <div class="topic-card-source">一直下小雪</div>
                </div>
              </div>
            </a>
          </div>
        </div>
      </div>
    </body></html>`;

    const { dom, api } = loadUserscriptInDom(
      html,
      "https://www.douban.com/group/topic/507519715/?_spm_id=Mjg4Mjc5NDQz"
    );
    const bundle = api.parseTopicPage(
      dom.window.document,
      "https://www.douban.com/group/topic/507519715/?_spm_id=Mjg4Mjc5NDQz"
    );

    expect(RawDoubanTopicBundleSchema.safeParse(bundle).success).toBe(true);
    expect(bundle.topic.updated_at).toBeUndefined();
    expect(bundle.media_candidates).toHaveLength(0);
    expect(bundle.topic.body_blocks).toEqual([
      { type: "paragraph", text: "评论区提名链接" },
      {
        type: "link_card",
        title: "如日中天和07年的爆料算对应上了吗",
        url: "https://www.douban.com/group/topic/507511361/",
        desc: "所以07年飞飞快要被放弃了...",
        source: "一直下小雪",
      },
      {
        type: "link_card",
        title: "08年北京欢迎你大合唱舞台",
        url: "https://www.douban.com/group/topic/507514075/",
        source: "一直下小雪",
      },
    ]);
  });

  it("recognizes group list paths, extracts table.olt rows, and detects non-content rows", () => {
    const groupHtml = `<!doctype html>
    <html><body>
      <table class="olt">
        <tbody>
          <tr class="th"><td>讨论</td><td>作者</td><td>回应</td><td>最后回应</td></tr>
          <tr>
            <td class="title">
              <a href="https://www.douban.com/group/topic/507242292/?_spm_id=abc" title="完整标题：如日中天话术拆解实录">完整标题：如日中天话术...</a>
            </td>
          </tr>
          <tr>
            <td class="title">
              <span class="topic-tag">组务 | </span>
              <a href="https://www.douban.com/group/topic/507111000/" title="注意!!">注意!!</a>
            </td>
          </tr>
          <tr>
            <td class="title">
              <a href="https://www.douban.com/group/topic/507111001/">今晚节目直播楼（闲聊）</a>
            </td>
          </tr>
          <tr>
            <td class="title">
              <a href="https://www.douban.com/group/topic/507242292/">重复出现的帖子应去重</a>
            </td>
          </tr>
        </tbody>
      </table>
    </body></html>`;

    const { dom, api } = loadUserscriptInDom(
      groupHtml,
      "https://www.douban.com/group/766393/?type=elite"
    );

    expect(api.isGroupListPath("/group/766393/")).toBe(true);
    expect(api.isGroupListPath("/group/766393/discussion")).toBe(true);
    expect(api.isGroupListPath("/group/766393/discussion/")).toBe(true);
    expect(api.isGroupListPath("/group/topic/507242292/")).toBe(false);
    expect(api.isGroupListPath("/group/explore")).toBe(false);
    expect(api.isTopicPath("/group/topic/507242292/")).toBe(true);
    expect(api.isTopicPath("/group/766393/")).toBe(false);

    expect(api.isNonContentGroupRow("组务｜小组规范")).toBe(true);
    expect(api.isNonContentGroupRow("每日闲聊楼")).toBe(true);
    expect(api.isNonContentGroupRow("第四期直播楼")).toBe(true);
    expect(api.isNonContentGroupRow("关于时间线的考据贴")).toBe(false);

    const rows = api.extractGroupListRows(dom.window.document);
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => ({ id: r.topicId, url: r.url, title: r.title, nonContent: r.isNonContent }))).toEqual([
      {
        id: "507242292",
        url: "https://www.douban.com/group/topic/507242292/",
        title: "完整标题：如日中天话术拆解实录",
        nonContent: false,
      },
      {
        id: "507111000",
        url: "https://www.douban.com/group/topic/507111000/",
        title: "注意!!",
        nonContent: true,
      },
      {
        id: "507111001",
        url: "https://www.douban.com/group/topic/507111001/",
        title: "今晚节目直播楼（闲聊）",
        nonContent: true,
      },
    ]);
  });

  it("fetches archived topic IDs via GET /api/archived-ids and mounts group batch panel with smart selection", async () => {
    const groupHtml = `<!doctype html>
    <html><body>
      <table class="olt">
        <tbody>
          <tr class="th"><td>讨论</td></tr>
          <tr><td class="title"><a href="https://www.douban.com/group/topic/507464478/" title="已归档的帖子">已归档的帖子</a></td></tr>
          <tr><td class="title"><a href="https://www.douban.com/group/topic/507242292/" title="未归档精华一">未归档精华一</a></td></tr>
          <tr><td class="title"><a href="https://www.douban.com/group/topic/507111000/" title="组务｜公告贴">组务｜公告贴</a></td></tr>
          <tr><td class="title"><a href="https://www.douban.com/group/topic/507308324/" title="未归档精华二">未归档精华二</a></td></tr>
        </tbody>
      </table>
    </body></html>`;

    const { dom, api } = loadUserscriptInDom(
      groupHtml,
      "https://www.douban.com/group/766393/?type=elite"
    );

    const gmRequests: GmXhrRequest[] = [];
    const gmXhrMock = vi.fn((req: GmXhrRequest) => {
      gmRequests.push(req);
      if (req.method === "GET" && req.url.endsWith("/api/archived-ids")) {
        req.onload?.({
          status: 200,
          responseText: JSON.stringify({
            ok: true,
            count: 1,
            topic_ids: ["507464478"],
          }),
        });
        return;
      }
      const sent = JSON.parse(req.data || "{}");
      req.onload?.({
        status: 200,
        responseText: JSON.stringify({
          ok: true,
          doc_code: `DOC-DB-${sent.topic.id}`,
        }),
      });
    });

    const ids = await api.fetchArchivedIds(gmXhrMock);
    expect(Array.from(ids)).toEqual(["507464478"]);

    const page1Template = readFixture("topic-page-1.html");
    const singlePageOpHtml = readFixture("author-page-1.html").replace(
      /<div class="paginator">[\s\S]*?<\/div>/,
      ""
    );

    const slept: number[] = [];
    const fetchMock = vi.fn(async (reqUrl: string): Promise<MockResponse> => {
      if (reqUrl.includes("?author=1")) {
        return makeResponse(singlePageOpHtml, { url: reqUrl });
      }
      const idMatch = reqUrl.match(/\/group\/topic\/(\d+)/);
      const id = idMatch?.[1] || "507464478";
      const html = page1Template.replace(/507464478/g, id);
      return makeResponse(html, { url: reqUrl });
    });

    const panel = api.mountGroupBatchPanel(
      dom.window.document,
      dom.window as unknown as Window,
      {
        gmRequestFn: gmXhrMock,
        fetchFn: fetchMock,
        DOMParserCtor: dom.window.DOMParser,
        batchDelayRange: [6000, 12000],
        opDelayRange: [0, 0],
        randomFn: () => 0.5,
        sleepFn: async (ms: number) => {
          slept.push(ms);
        },
      }
    );

    expect(panel).not.toBeNull();
    expect(panel?.id).toBe("feiology-batch-panel");

    // Wait for initial sync to mark 507464478 as 已归档
    const archivedBadge = dom.window.document.querySelector(
      '.feiology-row-badge[data-topic-id="507464478"]'
    ) as HTMLElement;
    await vi.waitFor(() => {
      expect(archivedBadge.textContent).toBe("已归档");
    });

    // Click 全选未归档: selects ONLY 507242292 and 507308324 (skips archived 507464478 & 组务 507111000)
    const selectBtn = dom.window.document.getElementById(
      "feiology-select-unarchived-btn"
    ) as HTMLButtonElement;
    selectBtn.click();

    const checkedIds = Array.from(
      dom.window.document.querySelectorAll<HTMLInputElement>(
        ".feiology-row-checkbox:checked"
      )
    ).map((el) => el.getAttribute("data-topic-id"));
    expect(checkedIds).toEqual(["507242292", "507308324"]);

    // Start slow batch archiving
    const startBtn = dom.window.document.getElementById(
      "feiology-batch-start-btn"
    ) as HTMLButtonElement;
    const statusEl = dom.window.document.getElementById(
      "feiology-batch-status"
    ) as HTMLElement;
    startBtn.click();

    await vi.waitFor(() => {
      expect(statusEl.textContent).toContain("批量归档完成：成功 2，失败 0");
    });

    // Exactly 1 inter-topic delay in [6000, 12000]
    expect(slept).toHaveLength(1);
    expect(slept[0]).toBeGreaterThanOrEqual(6000);
    expect(slept[0]).toBeLessThanOrEqual(12000);

    // Completed rows are now marked 已归档 and unchecked
    const badge2 = dom.window.document.querySelector(
      '.feiology-row-badge[data-topic-id="507242292"]'
    ) as HTMLElement;
    const badge3 = dom.window.document.querySelector(
      '.feiology-row-badge[data-topic-id="507308324"]'
    ) as HTMLElement;
    expect(badge2.textContent).toBe("已归档");
    expect(badge3.textContent).toBe("已归档");
    expect(
      dom.window.document.querySelectorAll(".feiology-row-checkbox:checked")
    ).toHaveLength(0);
  });

  it("halts batch queue immediately on circuit breaker (403/captcha) and respects user stop signal", async () => {
    const { dom, api } = loadUserscriptInDom(
      "<html><body></body></html>",
      "https://www.douban.com/group/766393/?type=elite"
    );
    const page1Template = readFixture("topic-page-1.html");
    const singlePageOpHtml = readFixture("author-page-1.html").replace(
      /<div class="paginator">[\s\S]*?<\/div>/,
      ""
    );

    const items = [
      { topicId: "1001", url: "https://www.douban.com/group/topic/1001/", title: "帖子一" },
      { topicId: "1002", url: "https://www.douban.com/group/topic/1002/", title: "帖子二" },
      { topicId: "1003", url: "https://www.douban.com/group/topic/1003/", title: "帖子三" },
    ];

    // Case 1: Circuit breaker on item 2 must abort before touching item 3
    const fetchedUrlsCb: string[] = [];
    const cbRes = await api.runBatchArchiveQueue(items, {
      batchDelayRange: [0, 0],
      opDelayRange: [0, 0],
      DOMParserCtor: dom.window.DOMParser,
      fetchFn: async (reqUrl: string) => {
        fetchedUrlsCb.push(reqUrl);
        if (reqUrl.includes("/1002/")) {
          return makeResponse("<html><body>Forbidden</body></html>", {
            status: 403,
            url: reqUrl,
          });
        }
        if (reqUrl.includes("?author=1")) {
          return makeResponse(singlePageOpHtml, { url: reqUrl });
        }
        return makeResponse(page1Template.replace(/507464478/g, "1001"), {
          url: reqUrl,
        });
      },
      gmRequestFn: (req: GmXhrRequest) => {
        req.onload?.({
          status: 200,
          responseText: JSON.stringify({ ok: true, doc_code: "DOC-DB-1001" }),
        });
      },
    });

    expect(cbRes.succeeded).toHaveLength(1);
    expect(cbRes.failed).toHaveLength(0);
    expect(cbRes.abortedByCircuitBreaker).toBe("HTTP 403");
    expect(fetchedUrlsCb.some((u) => u.includes("/1003/"))).toBe(false);

    // Case 2: shouldStop() stops queue after item 1
    let stopFlag = false;
    const stopRes = await api.runBatchArchiveQueue(items, {
      batchDelayRange: [6000, 6000],
      opDelayRange: [0, 0],
      DOMParserCtor: dom.window.DOMParser,
      sleepFn: async () => {
        stopFlag = true;
      },
      shouldStop: () => stopFlag,
      fetchFn: async (reqUrl: string) => {
        if (reqUrl.includes("?author=1")) {
          return makeResponse(singlePageOpHtml, { url: reqUrl });
        }
        return makeResponse(page1Template.replace(/507464478/g, "1001"), {
          url: reqUrl,
        });
      },
      gmRequestFn: (req: GmXhrRequest) => {
        req.onload?.({
          status: 200,
          responseText: JSON.stringify({ ok: true, doc_code: "DOC-DB-1001" }),
        });
      },
    });

    expect(stopRes.succeeded).toHaveLength(1);
    expect(stopRes.stoppedByUser).toBe(true);
    expect(stopRes.abortedByCircuitBreaker).toBeNull();
  });

  it("supports Douban /group/search pages, reply counts, and slang preset filtering (v0.3.0)", () => {
    const searchHtml = `
      <!doctype html>
      <html>
        <body>
          <table class="olt">
            <tbody>
              <tr class="pl">
                <td class="td-subject">
                  <a href="https://www.douban.com/group/topic/507875114/" title="飞学王道｜浒飞热搜买的是不是太集中了">飞学王道｜浒飞热搜买的是不是太集中了</a>
                </td>
                <td class="td-time">12-07 07:34</td>
                <td class="td-reply"><span>129回应</span></td>
              </tr>
              <tr class="pl">
                <td class="td-subject">
                  <a href="https://www.douban.com/group/topic/507909904/" title="我好像被买水了💦">我好像被买水了💦</a>
                </td>
                <td class="td-time">12-06 18:43</td>
                <td class="td-reply"><span>49回应</span></td>
              </tr>
              <tr class="pl">
                <td class="td-subject">
                  <a href="https://www.douban.com/group/topic/507109462/" title="💦帖被下了重新发一个">💦帖被下了重新发一个</a>
                </td>
                <td class="td-time">11-28 23:39</td>
                <td class="td-reply"><span>70回应</span></td>
              </tr>
              <tr class="pl">
                <td class="td-subject">
                  <a href="https://www.douban.com/group/topic/507999001/" title="今天天气真好随便聊聊">今天天气真好随便聊聊</a>
                </td>
                <td class="td-time">12-07 08:00</td>
                <td class="td-reply"><span>5回应</span></td>
              </tr>
            </tbody>
          </table>
        </body>
      </html>
    `;

    const { dom, api } = loadUserscriptInDom(
      searchHtml,
      "https://www.douban.com/group/search?cat=1013&group=766393&q=%E6%B0%B4%E5%86%9B"
    );

    expect(api.isGroupSearchPath("/group/search")).toBe(true);
    expect(api.isGroupSearchPath("/group/search/")).toBe(true);
    expect(api.isGroupSearchPath("/group/766393/")).toBe(false);

    const rows = api.extractGroupListRows(dom.window.document);
    expect(rows).toHaveLength(4);
    expect(rows[0]?.replyCount).toBe(129);
    expect(rows[1]?.replyCount).toBe(49);
    expect(rows[3]?.replyCount).toBe(5);

    expect(api.matchesRowFilter({ title: "我好像被买水了💦", replyCount: 49 }, "水军|💦|浒", 20)).toBe(true);
    expect(api.matchesRowFilter({ title: "今天天气真好随便聊聊", replyCount: 5 }, "水军|💦|浒", 0)).toBe(false);
    expect(api.matchesRowFilter({ title: "我好像被买水了💦", replyCount: 49 }, "水军|💦|浒", 60)).toBe(false);

    const panel = api.bootstrap({
      document: dom.window.document,
      window: dom.window,
      initialArchivedIds: ["507109462"],
      skipInitialSync: true,
    }) as HTMLElement;
    expect(panel).not.toBeNull();
    expect(panel.textContent).toContain("v0.3.0 (搜索页)");

    // Click water_pr preset -> should select 507875114 & 507909904, skip already-archived 507109462 & unrelated 507999001
    const waterPresetBtn = panel.querySelector(
      '.feiology-preset-btn[data-preset-id="water_pr"]'
    ) as HTMLButtonElement;
    expect(waterPresetBtn).not.toBeNull();
    waterPresetBtn.click();

    const checkedIds = Array.from(
      dom.window.document.querySelectorAll(".feiology-row-checkbox:checked")
    ).map((el) => el.getAttribute("data-topic-id"));
    expect(checkedIds).toEqual(["507875114", "507909904"]);

    const catSelect = dom.window.document.getElementById(
      "feiology-batch-category"
    ) as HTMLSelectElement;
    expect(catSelect.value).toBe("pr_watch");

    // Apply min replies = 100 and re-click 勾选命中项 -> only 507875114 (129 replies) remains checked
    const minRepliesInput = dom.window.document.getElementById(
      "feiology-batch-min-replies"
    ) as HTMLInputElement;
    minRepliesInput.value = "100";
    const selectMatchedBtn = dom.window.document.getElementById(
      "feiology-select-matched-btn"
    ) as HTMLButtonElement;
    selectMatchedBtn.click();

    const highReplyChecked = Array.from(
      dom.window.document.querySelectorAll(".feiology-row-checkbox:checked")
    ).map((el) => el.getAttribute("data-topic-id"));
    expect(highReplyChecked).toEqual(["507875114"]);
  });
});
