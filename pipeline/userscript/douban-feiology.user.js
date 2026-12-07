// ==UserScript==
// @name         feiology 豆瓣小组一键归档
// @namespace    https://feiology.org/
// @version      0.3.0
// @description  采集豆瓣小组帖子正文、签名原图、最赞/高赞评论及 ?author=1 楼主回应，支持小组/精华/搜索结果页低速批量归档与暗语过滤至 feiology
// @match        https://www.douban.com/group/topic/*
// @match        https://www.douban.com/group/*
// @grant        GM_xmlhttpRequest
// @connect      127.0.0.1
// @connect      localhost
// @run-at       document-end
// @noframes
// ==/UserScript==

(function () {
  "use strict";

  const DEFAULT_RECEIVER_URL = "http://127.0.0.1:43123/api/ingest/douban";
  const DEFAULT_ARCHIVED_IDS_URL = "http://127.0.0.1:43123/api/archived-ids";
  const DEFAULT_HIGH_LIKE_THRESHOLD = 20;
  const DEFAULT_MAX_OP_PAGES = 10;
  const DEFAULT_OP_DELAY_RANGE = [2000, 4000];
  const DEFAULT_BATCH_DELAY_RANGE = [6000, 12000];
  const RESERVED_GROUP_SLUGS = new Set([
    "topic",
    "explore",
    "search",
    "mine",
    "people",
    "new_topic",
    "all",
  ]);
  const NON_CONTENT_ROW_PATTERNS = [
    /组务\s*[｜|]/,
    /闲聊楼/,
    /直播楼/,
    /集中楼/,
    /举报楼/,
    /水楼/,
    /组规/,
  ];
  const CATEGORY_OPTIONS = [
    { value: "uncategorized", label: "未分类 (uncategorized)" },
    { value: "evidence", label: "事件考据 (evidence)" },
    { value: "discourse", label: "飞学话术 (discourse)" },
    { value: "show_clip", label: "节目切片 (show_clip)" },
    { value: "pr_watch", label: "场外舆情 (pr_watch)" },
  ];
  const SLANG_FILTER_PRESETS = [
    {
      id: "water_pr",
      label: "💧水军/公关",
      category: "pr_watch",
      query:
        "水军|💦|💧|氵|买水|黑水|商剪|商稿|通稿|空瓶|控评|热搜|rs|脂粉|yxh|🍊|浒|偷跑|串错门|走错|捂嘴|炸tag|充人头|话题主持",
    },
    {
      id: "law_docs",
      label: "⚖️文书/法学",
      category: "evidence",
      query: "文书|判决|裁定|败诉|起诉|官司|法王|禁止反言|拖欠|水军费|尾款",
    },
  ];
  const VALID_CATEGORY_SET = new Set(CATEGORY_OPTIONS.map((item) => item.value));

  // ============================================================================
  // Canonical Media Source Key (verbatim match with pipeline/shared/media-key.ts)
  // ============================================================================

  const EPHEMERAL_EXACT_PARAMS = new Set([
    "sa_cv",
    "sa_ct",
    "token",
    "sign",
    "sig",
    "signature",
    "expires",
    "expire",
    "exp",
    "ts",
    "timestamp",
    "auth",
    "auth_key",
    "cache",
    "cb",
    "rand",
    "t",
    "_",
  ]);

  const EPHEMERAL_PARAM_PREFIXES = [
    "sa_",
    "_nc_",
    "utm_",
    "x-oss-",
    "x-cos-",
    "x-amz-",
  ];

  function isEphemeralParam(key) {
    const lower = key.toLowerCase();
    if (EPHEMERAL_EXACT_PARAMS.has(lower)) {
      return true;
    }
    for (const prefix of EPHEMERAL_PARAM_PREFIXES) {
      if (lower.startsWith(prefix)) {
        return true;
      }
    }
    return false;
  }

  function sortAndFormatParams(params) {
    const kept = [];
    params.forEach((value, key) => {
      if (!isEphemeralParam(key)) {
        kept.push([key, value]);
      }
    });
    kept.sort((a, b) => {
      if (a[0] < b[0]) return -1;
      if (a[0] > b[0]) return 1;
      if (a[1] < b[1]) return -1;
      if (a[1] > b[1]) return 1;
      return 0;
    });
    if (kept.length === 0) {
      return "";
    }
    const clean = new URLSearchParams();
    for (const [k, v] of kept) {
      clean.append(k, v);
    }
    return clean.toString();
  }

  function normalizeMediaSourceKey(rawUrl) {
    const trimmed = String(rawUrl || "").trim();
    if (!trimmed) {
      return "";
    }

    const candidate = trimmed.startsWith("//") ? `https:${trimmed}` : trimmed;

    try {
      const parsed = new URL(candidate);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        return trimmed;
      }

      if (parsed.protocol === "http:") {
        parsed.protocol = "https:";
        if (parsed.port === "443" || parsed.port === "80") {
          parsed.port = "";
        }
      }

      parsed.hash = "";
      const sortedQuery = sortAndFormatParams(parsed.searchParams);
      parsed.search = sortedQuery ? `?${sortedQuery}` : "";
      return parsed.toString();
    } catch {
      const hashIdx = trimmed.indexOf("#");
      const withoutHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
      const qIdx = withoutHash.indexOf("?");
      if (qIdx < 0) {
        return withoutHash;
      }
      const base = withoutHash.slice(0, qIdx);
      const rawQuery = withoutHash.slice(qIdx + 1);
      try {
        const sortedQuery = sortAndFormatParams(new URLSearchParams(rawQuery));
        return sortedQuery ? `${base}?${sortedQuery}` : base;
      } catch {
        return withoutHash;
      }
    }
  }

  // ============================================================================
  // Helpers & Error Types
  // ============================================================================

  class CircuitBreakerError extends Error {
    constructor(reason, detail) {
      super(`Circuit breaker triggered: ${reason}`);
      this.name = "CircuitBreakerError";
      this.reason = reason;
      this.detail = detail || {};
    }
  }

  function cleanText(value) {
    return String(value || "")
      .replace(/\u00a0/g, " ")
      .replace(/[ \t\r\f\v\u2028\u2029]+/g, " ")
      .trim();
  }

  function formatIsoWithLocalOffset(date) {
    const d = date instanceof Date ? date : new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const year = d.getFullYear();
    const month = pad(d.getMonth() + 1);
    const day = pad(d.getDate());
    const hour = pad(d.getHours());
    const minute = pad(d.getMinutes());
    const second = pad(d.getSeconds());
    const offsetMinutes = -d.getTimezoneOffset();
    if (offsetMinutes === 0) {
      return `${year}-${month}-${day}T${hour}:${minute}:${second}Z`;
    }
    const sign = offsetMinutes >= 0 ? "+" : "-";
    const absOffset = Math.abs(offsetMinutes);
    const offH = pad(Math.floor(absOffset / 60));
    const offM = pad(absOffset % 60);
    return `${year}-${month}-${day}T${hour}:${minute}:${second}${sign}${offH}:${offM}`;
  }

  function extractPeopleId(href) {
    const match = String(href || "").match(/\/people\/([^/?#]+)/);
    return match && match[1] ? match[1].trim() : "";
  }

  function createMediaRegistry() {
    const candidates = [];
    let counter = 0;

    function registerImage(imgEl, context, options) {
      if (!imgEl) {
        return null;
      }
      const origUrl = cleanText(imgEl.getAttribute("data-original-url"));
      const photoUrl = cleanText(imgEl.getAttribute("data-photo-url"));
      const srcUrl = cleanText(imgEl.getAttribute("src"));
      const primaryUrl = origUrl || photoUrl || srcUrl;
      if (!primaryUrl) {
        return null;
      }

      counter += 1;
      const mediaId = `m${counter}`;
      const fallbackUrl =
        srcUrl && srcUrl !== primaryUrl ? srcUrl : undefined;
      const hasGifContainer = Boolean(
        typeof imgEl.closest === "function" &&
          imgEl.closest('.image-gif-container[data-render-type="video"]')
      );
      const isGifUrl = /\.gif(?:$|[?#])/i.test(primaryUrl);
      const isGifHint = Boolean(
        hasGifContainer || isGifUrl || (options && options.isGifHint)
      );

      const candidate = {
        media_id: mediaId,
        url: primaryUrl,
        ...(fallbackUrl ? { fallback_url: fallbackUrl } : {}),
        source_key: normalizeMediaSourceKey(primaryUrl),
        context,
        is_gif_hint: isGifHint,
      };
      candidates.push(candidate);
      return candidate;
    }

    return {
      candidates,
      registerImage,
    };
  }

  // ============================================================================
  // Metadata & Group Extraction
  // ============================================================================

  function extractTopicId(doc, inputUrl) {
    const candidates = [
      inputUrl,
      doc && doc.querySelector
        ? doc.querySelector('link[rel="canonical"]')?.getAttribute("href")
        : "",
      doc && doc.querySelector
        ? doc.querySelector('meta[property="og:url"]')?.getAttribute("content")
        : "",
      doc && doc.location ? doc.location.href : "",
      typeof window !== "undefined" && window.location
        ? window.location.href
        : "",
    ];

    for (const candidate of candidates) {
      const match = String(candidate || "").match(/\/group\/topic\/(\d+)/);
      if (match && match[1]) {
        return match[1];
      }
    }
    return "";
  }

  function canonicalizeTopicUrl(rawUrl, topicId) {
    const resolvedId =
      topicId ||
      (String(rawUrl || "").match(/\/group\/topic\/(\d+)/)?.[1] || "");
    if (resolvedId) {
      return `https://www.douban.com/group/topic/${resolvedId}/`;
    }
    return String(rawUrl || "").split("?")[0].split("#")[0];
  }

  function extractGroupInfo(doc) {
    const selectors = [
      ".group-item .title a",
      ".group-card .title a",
      "#g-side-info .title a",
      '.crumb a[href*="/group/"]:not([href*="/group/topic/"])',
      'a[href*="/group/"]:not([href*="/group/topic/"])',
    ];

    let matchedLink = null;
    let groupId = "";
    let groupName = "";

    for (const selector of selectors) {
      const nodes = doc.querySelectorAll(selector);
      for (const node of nodes) {
        const href = node.getAttribute("href") || "";
        const m = href.match(/\/group\/([a-zA-Z0-9_-]+)(?:\/|$|\?)/);
        if (m && m[1] && m[1] !== "topic") {
          matchedLink = node;
          groupId = m[1];
          groupName = cleanText(node.textContent);
          break;
        }
      }
      if (groupId) {
        break;
      }
    }

    if (!groupId) {
      groupId = "unknown";
    }
    if (!groupName) {
      groupName = matchedLink ? cleanText(matchedLink.textContent) : "";
    }
    if (!groupName) {
      groupName = `小组 ${groupId}`;
    }

    return {
      id: groupId,
      name: groupName,
      url: `https://www.douban.com/group/${groupId}/`,
    };
  }

  function extractTopicAuthor(doc) {
    const authorLink =
      doc.querySelector(".topic-doc .from a") ||
      doc.querySelector('.topic-doc h3 a[href*="/people/"]');

    if (!authorLink) {
      const fromEl = doc.querySelector(".topic-doc .from");
      const rawText = cleanText(fromEl ? fromEl.textContent : "");
      return {
        id: "",
        name: rawText.includes("该用户已注销")
          ? "该用户已注销"
          : rawText || "该用户已注销",
        is_op: true,
        is_deactivated: true,
      };
    }

    const name = cleanText(authorLink.textContent);
    const href = authorLink.getAttribute("href") || "";
    const peopleId = extractPeopleId(href);

    if (!peopleId || name === "该用户已注销") {
      return {
        id: "",
        name: name || "该用户已注销",
        is_op: true,
        is_deactivated: true,
      };
    }

    return {
      id: peopleId,
      name,
      url: `https://www.douban.com/people/${peopleId}/`,
      is_op: true,
      is_deactivated: false,
    };
  }

  function parseOptionalInt(text) {
    const match = String(text || "").match(/(\d[\d,]*)/);
    if (!match || !match[1]) {
      return undefined;
    }
    const parsed = Number.parseInt(match[1].replace(/,/g, ""), 10);
    return Number.isFinite(parsed) ? parsed : undefined;
  }

  function extractTopicMetadata(doc, inputUrl, options) {
    const opts = options || {};
    const topicId = extractTopicId(doc, inputUrl);
    if (!topicId) {
      throw new Error("Unable to extract Douban topic ID from URL or DOM");
    }

    const url = canonicalizeTopicUrl(inputUrl, topicId);
    const group = extractGroupInfo(doc);
    const author = extractTopicAuthor(doc);

    const h1El = doc.querySelector("#content h1");
    const ogTitle = doc
      .querySelector('meta[property="og:title"]')
      ?.getAttribute("content");
    const docTitle = doc.title
      ? doc.title.replace(/\s*\(豆瓣\)\s*$/, "")
      : "";
    const title =
      cleanText(h1El ? h1El.textContent : "") ||
      cleanText(ogTitle) ||
      cleanText(docTitle) ||
      `豆瓣帖子 ${topicId}`;

    const tabEl =
      doc.querySelector(".topic-doc .topic-tab") ||
      doc.querySelector(".topic-tags a") ||
      doc.querySelector("#content .topic-tag");
    const tabHint = cleanText(tabEl ? tabEl.textContent : "") || undefined;

    const categoryHint =
      opts.categoryHint && VALID_CATEGORY_SET.has(opts.categoryHint)
        ? opts.categoryHint
        : undefined;

    const metaEl = doc.querySelector(".topic-doc .topic-meta");
    const createTimeEl = metaEl
      ? metaEl.querySelector("span.create-time")
      : doc.querySelector("span.create-time");
    let publishedAt = cleanText(createTimeEl ? createTimeEl.textContent : "");
    if (!publishedAt && metaEl) {
      const m = cleanText(metaEl.textContent).match(
        /\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?/
      );
      if (m) {
        publishedAt = m[0];
      }
    }
    if (!publishedAt) {
      publishedAt = opts.fallbackTimestamp || formatIsoWithLocalOffset(new Date());
    }

    const updateTimeEl = metaEl
      ? metaEl.querySelector("span.update-time")
      : doc.querySelector("span.update-time");
    const rawUpdated = cleanText(updateTimeEl ? updateTimeEl.textContent : "");
    const strippedUpdated = rawUpdated
      ? rawUpdated
          .replace(/^(?:已编辑|编辑于|修改于|更新于)\s*[:：]?\s*/, "")
          .trim()
      : "";
    const updatedAt = strippedUpdated || undefined;

    const ipEl = metaEl
      ? metaEl.querySelector("span.ip-location")
      : doc.querySelector("span.ip-location");
    const rawIp = cleanText(ipEl ? ipEl.textContent : "");
    const ipLocation = rawIp
      ? rawIp.replace(/^(?:IP属地[:：]?\s*|来自\s*)/, "").trim() || undefined
      : undefined;

    const metrics = {};
    const replyCount = parseOptionalInt(
      doc.querySelector(
        ".topic-reply-count, #comments h2 .reply-count, .tabs-bar a[href*='#comments']"
      )?.textContent
    );
    if (replyCount !== undefined) {
      metrics.reply_count = replyCount;
    }
    const likeCount = parseOptionalInt(
      doc.querySelector(".action-react .react-num, .like-btn .react-num")
        ?.textContent
    );
    if (likeCount !== undefined) {
      metrics.like_count = likeCount;
    }
    const collectCount = parseOptionalInt(
      doc.querySelector(".action-collect .react-num, .fav-num")?.textContent
    );
    if (collectCount !== undefined) {
      metrics.collect_count = collectCount;
    }
    const repostCount = parseOptionalInt(
      doc.querySelector(".rec-num, .reshare-btn .react-num")?.textContent
    );
    if (repostCount !== undefined) {
      metrics.repost_count = repostCount;
    }

    return {
      group,
      topic: {
        id: topicId,
        url,
        title,
        ...(tabHint ? { tab_hint: tabHint } : {}),
        ...(categoryHint ? { category_hint: categoryHint } : {}),
        author,
        published_at: publishedAt,
        ...(updatedAt ? { updated_at: updatedAt } : {}),
        ...(ipLocation ? { ip_location: ipLocation } : {}),
        metrics,
      },
    };
  }

  // ============================================================================
  // Ordered Topic Body & Media Extraction
  // ============================================================================

  const BLOCK_TAGS = new Set([
    "P",
    "DIV",
    "SECTION",
    "ARTICLE",
    "BLOCKQUOTE",
    "UL",
    "OL",
    "LI",
    "H1",
    "H2",
    "H3",
    "H4",
    "H5",
    "H6",
    "PRE",
    "FIGURE",
    "FIGCAPTION",
    "HR",
    "TABLE",
    "TR",
  ]);

  function isLinkCardElement(el) {
    if (!el || el.nodeType !== 1) {
      return false;
    }
    if (
      el.classList &&
      (el.classList.contains("link-card") ||
        el.classList.contains("dou-link-card") ||
        el.classList.contains("topic-card-container") ||
        el.classList.contains("topic-card"))
    ) {
      return true;
    }
    if (el.getAttribute && el.getAttribute("data-type") === "link_card") {
      return true;
    }
    const hasTitle = Boolean(
      el.querySelector(
        ":scope > .link-card-title, :scope > a > .link-card-title, :scope > .link-card-info > .link-card-title, :scope > .link-card-content > .link-card-title, :scope > .topic-card > .topic-card-title, :scope > .topic-card-title"
      )
    );
    return hasTitle;
  }

  function extractLinkCard(el) {
    const titleEl = el.querySelector(".link-card-title, .topic-card-title");
    const descEl = el.querySelector(".link-card-desc, .topic-card-desc");
    const sourceEl = el.querySelector(".link-card-source, .topic-card-source");

    const anchor =
      el.tagName === "A"
        ? el
        : el.querySelector("a[href]") ||
          (typeof el.closest === "function" ? el.closest("a[href]") : null);

    const rawUrl = cleanText(
      (anchor && anchor.getAttribute("href")) ||
        el.getAttribute("data-url") ||
        el.getAttribute("href")
    );
    if (!rawUrl) {
      return null;
    }

    const url = /\/group\/topic\/\d+/.test(rawUrl)
      ? canonicalizeTopicUrl(rawUrl)
      : rawUrl;

    const title =
      cleanText(titleEl ? titleEl.textContent : "") ||
      cleanText(el.getAttribute("title")) ||
      url;
    const desc = cleanText(descEl ? descEl.textContent : "") || undefined;
    const source = cleanText(sourceEl ? sourceEl.textContent : "") || undefined;

    return {
      type: "link_card",
      title,
      url,
      ...(desc ? { desc } : {}),
      ...(source ? { source } : {}),
    };
  }

  function extractTopicBody(doc, mediaRegistry) {
    const registry = mediaRegistry || createMediaRegistry();
    const container =
      doc.querySelector("#link-report .rich-content.topic-richtext") ||
      doc.querySelector("#link-report .topic-content") ||
      doc.querySelector("#link-report");

    if (!container) {
      return {
        body_html: "",
        body_blocks: [],
        mediaRegistry: registry,
      };
    }

    const bodyHtml = container.innerHTML;
    const blocks = [];
    let textBuffer = "";

    function flushText() {
      if (!textBuffer) {
        return;
      }
      const lines = textBuffer
        .split("\n")
        .map((line) => cleanText(line))
        .filter((line, idx, arr) => {
          if (line.length > 0) return true;
          return idx > 0 && idx < arr.length - 1 && arr[idx - 1] !== "";
        });
      const normalized = lines.join("\n").trim();
      textBuffer = "";
      if (normalized) {
        blocks.push({
          type: "paragraph",
          text: normalized,
        });
      }
    }

    function emitImage(imgEl, captionText) {
      const candidate = registry.registerImage(imgEl, "topic_body");
      if (!candidate) {
        return;
      }
      const alt =
        cleanText(captionText) ||
        cleanText(imgEl.getAttribute("alt")) ||
        undefined;
      blocks.push({
        type: "image",
        media_ref: candidate.media_id,
        ...(alt ? { alt } : {}),
      });
    }

    function walk(node) {
      if (!node) {
        return;
      }
      if (node.nodeType === 3) {
        textBuffer += String(node.nodeValue || "").replace(
          /[\r\n\u2028\u2029]+/g,
          " "
        );
        return;
      }
      if (node.nodeType !== 1) {
        return;
      }

      const tag = node.tagName ? node.tagName.toUpperCase() : "";
      if (tag === "SCRIPT" || tag === "STYLE") {
        return;
      }

      if (isLinkCardElement(node)) {
        flushText();
        const card = extractLinkCard(node);
        if (card) {
          blocks.push(card);
        }
        return;
      }

      if (
        node.classList &&
        (node.classList.contains("image-container") ||
          node.classList.contains("image-wrapper") ||
          node.classList.contains("image-gif-container"))
      ) {
        if (
          typeof node.closest === "function" &&
          node.closest(".link-card-cover, .topic-card-cover")
        ) {
          return;
        }
        flushText();
        const img = node.querySelector("img");
        if (img) {
          const caption = node.querySelector(".image-caption")?.textContent;
          emitImage(img, caption);
        }
        return;
      }

      if (tag === "IMG") {
        if (
          typeof node.closest === "function" &&
          node.closest(".link-card-cover, .topic-card-cover")
        ) {
          return;
        }
        flushText();
        emitImage(node, "");
        return;
      }

      if (tag === "BR") {
        textBuffer += "\n";
        return;
      }

      const isBlock = BLOCK_TAGS.has(tag);
      if (isBlock) {
        flushText();
      }
      for (const child of node.childNodes) {
        walk(child);
      }
      if (isBlock) {
        flushText();
      }
    }

    for (const child of container.childNodes) {
      walk(child);
    }
    flushText();

    return {
      body_html: bodyHtml,
      body_blocks: blocks,
      mediaRegistry: registry,
    };
  }

  // ============================================================================
  // Comments Extraction
  // ============================================================================

  function splitPubtimeAndIp(rawText) {
    const normalized = cleanText(rawText);
    if (!normalized) {
      return { published_at: "", ip_location: undefined };
    }
    const match = normalized.match(
      /^(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?)(?:\s+(?:IP属地[:：]?\s*|来自\s*)?(.+?))?$/
    );
    if (!match) {
      return { published_at: normalized, ip_location: undefined };
    }
    const publishedAt = match[1] ? match[1].trim() : "";
    const ipLocation = match[2]
      ? match[2].replace(/^(?:IP属地[:：]?\s*|来自\s*)/, "").trim() || undefined
      : undefined;
    return { published_at: publishedAt, ip_location: ipLocation };
  }

  function parseVoteCount(rawText) {
    const match = String(rawText || "").match(/(\d[\d,]*)/);
    if (!match || !match[1]) {
      return 0;
    }
    const parsed = Number.parseInt(match[1].replace(/,/g, ""), 10);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function extractCommentAuthor(li) {
    const h4 = li.querySelector(".bg-img-green > h4") || li.querySelector("h4");
    const isOpBadge = Boolean(li.querySelector("span.topic-author-icon"));

    if (!h4) {
      return {
        id: "",
        name: "该用户已注销",
        is_op: false,
        is_deactivated: true,
      };
    }

    const authorLink =
      h4.querySelector('a[href*="/people/"]') || h4.querySelector("a");

    let extractedName = authorLink ? cleanText(authorLink.textContent) : "";
    if (!authorLink) {
      const h4Clone = h4.cloneNode(true);
      const noiseNodes = h4Clone.querySelectorAll(
        ".pubtime, .topic-author-icon"
      );
      for (const n of noiseNodes) {
        n.remove();
      }
      extractedName = cleanText(h4Clone.textContent);
    }

    const href = authorLink ? authorLink.getAttribute("href") || "" : "";
    const peopleId = extractPeopleId(href);
    const dataAuthorId = cleanText(li.getAttribute("data-author-id"));

    const isDeactivated =
      !authorLink ||
      !peopleId ||
      extractedName === "该用户已注销";

    if (isDeactivated) {
      return {
        id: "",
        name: extractedName || "该用户已注销",
        is_op: false,
        is_deactivated: true,
      };
    }

    const resolvedId = peopleId || dataAuthorId;
    return {
      id: resolvedId,
      name: extractedName,
      url: `https://www.douban.com/people/${resolvedId}/`,
      is_op: isOpBadge,
      is_deactivated: false,
    };
  }

  function extractCommentQuote(li) {
    const quoteContent =
      li.querySelector(".reply-quote > .reply-quote-content") ||
      li.querySelector(".reply-quote-content");
    if (!quoteContent) {
      return undefined;
    }

    const refCid =
      cleanText(quoteContent.getAttribute("data-ref-cid")) || undefined;
    const dataAuthorId = cleanText(quoteContent.getAttribute("data-author-id"));

    const fullRefEl = quoteContent.querySelector(
      "span.all.ref-content, span.full.ref-content, .ref-content.all"
    );
    const shortRefEl = quoteContent.querySelector(
      "span.short.ref-content, span.ref-content"
    );

    let quoteText = "";
    if (fullRefEl && cleanText(fullRefEl.textContent)) {
      quoteText = cleanText(fullRefEl.textContent);
    } else if (shortRefEl) {
      quoteText = cleanText(shortRefEl.textContent);
    } else {
      const clone = quoteContent.cloneNode(true);
      const removeEls = clone.querySelectorAll(
        ".pubdate, .all-btn, .short-btn, a.toggle-btn"
      );
      for (const node of removeEls) {
        node.remove();
      }
      quoteText = cleanText(clone.textContent);
    }

    const pubdateEl = quoteContent.querySelector("span.pubdate");
    const pubdateLink = pubdateEl
      ? pubdateEl.querySelector('a[href*="/people/"]') ||
        pubdateEl.querySelector("a")
      : null;

    const pubdateText = cleanText(pubdateEl ? pubdateEl.textContent : "");
    const linkName = pubdateLink ? cleanText(pubdateLink.textContent) : "";
    const linkHref = pubdateLink ? pubdateLink.getAttribute("href") || "" : "";
    const linkPeopleId = extractPeopleId(linkHref);

    const isDeactivated =
      linkName === "该用户已注销" ||
      pubdateText.includes("该用户已注销") ||
      (!pubdateLink && (!dataAuthorId || dataAuthorId === "0")) ||
      (pubdateLink !== null && !linkPeopleId);

    if (isDeactivated) {
      return {
        ...(refCid ? { ref_cid: refCid } : {}),
        author_id: "",
        author_name: "该用户已注销",
        is_deactivated: true,
        text: quoteText,
      };
    }

    const resolvedAuthorId = linkPeopleId || dataAuthorId || undefined;
    const resolvedAuthorName = linkName || pubdateText || undefined;

    return {
      ...(refCid ? { ref_cid: refCid } : {}),
      ...(resolvedAuthorId ? { author_id: resolvedAuthorId } : {}),
      ...(resolvedAuthorName ? { author_name: resolvedAuthorName } : {}),
      is_deactivated: false,
      text: quoteText,
    };
  }

  const COMMENT_BLOCK_TAGS = new Set([
    "P",
    "LI",
    "BLOCKQUOTE",
    "PRE",
    "H1",
    "H2",
    "H3",
    "H4",
    "H5",
    "H6",
    "DIV",
    "SECTION",
    "ARTICLE",
    "TR",
  ]);
  const COMMENT_CONTAINER_TAGS = new Set([
    "UL",
    "OL",
    "TABLE",
    "TBODY",
    "THEAD",
    "TFOOT",
  ]);
  const COMMENT_DESCENDANT_BLOCK_SELECTOR =
    "p, li, blockquote, pre, h1, h2, h3, h4, h5, h6, div, ul, ol, section, article, table, tr";

  function normalizeExtractedLines(rawText) {
    return String(rawText || "")
      .split(/\r\n|\r|\n|\u2028|\u2029/)
      .map((line) => cleanText(line))
      .filter(Boolean)
      .join("\n");
  }

  function collapseNonPreNewlines(rootEl, insidePre) {
    for (const child of Array.from(rootEl.childNodes)) {
      if (child.nodeType === 3) {
        if (!insidePre) {
          child.nodeValue = String(child.nodeValue || "").replace(
            /[\r\n\u2028\u2029]+/g,
            " "
          );
        }
      } else if (child.nodeType === 1) {
        const tag = child.tagName ? child.tagName.toUpperCase() : "";
        collapseNonPreNewlines(child, insidePre || tag === "PRE");
      }
    }
  }

  function extractCommentText(li) {
    const markdownEl = li.querySelector(".reply-content .markdown");
    const targetEl = markdownEl || li.querySelector(".reply-content");
    if (!targetEl) {
      return "";
    }

    const clone = targetEl.cloneNode(true);
    const ignored = clone.querySelectorAll(
      ".reply-quote, .comment-photos, .image-container, .image-gif-container, .operation_div, .comment-report, .op-lnks, .via, .reaction-text, script, style"
    );
    for (const node of ignored) {
      node.remove();
    }

    collapseNonPreNewlines(clone, false);

    const ownerDoc = clone.ownerDocument;
    const brs = clone.querySelectorAll("br");
    for (const br of brs) {
      if (ownerDoc && br.parentNode) {
        br.parentNode.replaceChild(ownerDoc.createTextNode("\n"), br);
      }
    }

    const blocks = [];

    function collectFromNode(container) {
      let inlineBuf = "";

      function flushInline() {
        const cleaned = normalizeExtractedLines(inlineBuf);
        inlineBuf = "";
        if (cleaned) {
          blocks.push(cleaned);
        }
      }

      for (const child of container.childNodes) {
        if (child.nodeType === 3) {
          inlineBuf += String(child.nodeValue || "");
          continue;
        }
        if (child.nodeType !== 1) {
          continue;
        }
        const tag = child.tagName ? child.tagName.toUpperCase() : "";
        if (tag === "BR") {
          inlineBuf += "\n";
          continue;
        }
        if (COMMENT_CONTAINER_TAGS.has(tag) || COMMENT_BLOCK_TAGS.has(tag)) {
          flushInline();
          const hasBlockChildren = Boolean(
            typeof child.querySelector === "function" &&
              child.querySelector(COMMENT_DESCENDANT_BLOCK_SELECTOR)
          );
          if (hasBlockChildren) {
            collectFromNode(child);
          } else {
            const cleaned = normalizeExtractedLines(child.textContent);
            if (cleaned) {
              blocks.push(cleaned);
            }
          }
          continue;
        }
        if (
          typeof child.querySelector === "function" &&
          child.querySelector(COMMENT_DESCENDANT_BLOCK_SELECTOR)
        ) {
          flushInline();
          collectFromNode(child);
        } else {
          inlineBuf += String(child.textContent || "");
        }
      }

      flushInline();
    }

    collectFromNode(clone);
    return blocks.join("\n\n");
  }

  function extractCommentMedia(li, mediaRegistry) {
    const registry = mediaRegistry || createMediaRegistry();
    let imgs = li.querySelectorAll(".comment-photos .cmt-img");
    if (imgs.length === 0) {
      imgs = li.querySelectorAll(".comment-photos img");
    }
    const refs = [];
    for (const img of imgs) {
      const candidate = registry.registerImage(img, "comment");
      if (candidate) {
        refs.push(candidate.media_id);
      }
    }
    return refs;
  }

  function extractCommentCid(li) {
    if (!li) {
      return "";
    }
    return (
      cleanText(li.getAttribute("data-cid")) ||
      cleanText(li.id).replace(/^comment-/, "")
    );
  }

  function parseCommentItem(li, bucket, mediaRegistry) {
    const rawCid = extractCommentCid(li);
    if (!rawCid) {
      return null;
    }

    const author = extractCommentAuthor(li);
    const pubtimeEl = li.querySelector("span.pubtime");
    const { published_at, ip_location } = splitPubtimeAndIp(
      pubtimeEl ? pubtimeEl.textContent : ""
    );

    const voteEl = li.querySelector("a.comment-vote");
    const likeCount = parseVoteCount(voteEl ? voteEl.textContent : "");

    const opLiked = Array.from(li.querySelectorAll(".reaction-text")).some(
      (el) => String(el.textContent || "").includes("楼主赞过")
    );

    const quote = extractCommentQuote(li);
    const text = extractCommentText(li);
    const mediaRefs = extractCommentMedia(li, mediaRegistry);

    return {
      cid: rawCid,
      author,
      published_at,
      ...(ip_location ? { ip_location } : {}),
      like_count: likeCount,
      op_liked: opLiked,
      text,
      ...(quote ? { quote } : {}),
      media_refs: mediaRefs,
      bucket,
    };
  }

  function parseCommentsFromDocument(doc, options) {
    const opts = options || {};
    const threshold =
      typeof opts.highLikeThreshold === "number" && opts.highLikeThreshold >= 0
        ? opts.highLikeThreshold
        : DEFAULT_HIGH_LIKE_THRESHOLD;
    const registry = opts.mediaRegistry || createMediaRegistry();

    const popularNodes = doc.querySelectorAll("ul.popular-bd > li");
    const popular = [];
    for (const li of popularNodes) {
      const parsed = parseCommentItem(li, "popular", registry);
      if (parsed) {
        popular.push(parsed);
      }
    }

    const replyNodes = doc.querySelectorAll(
      "ul.topic-reply > li.comment-item.reply-item"
    );
    const highLike = [];
    for (const li of replyNodes) {
      const voteEl = li.querySelector("a.comment-vote");
      const likes = parseVoteCount(voteEl ? voteEl.textContent : "");
      if (likes >= threshold) {
        const parsed = parseCommentItem(li, "high_like", registry);
        if (parsed) {
          highLike.push(parsed);
        }
      }
    }

    return {
      popular,
      high_like: highLike,
      mediaRegistry: registry,
    };
  }

  function parseTopicPage(doc, inputUrl, options) {
    const opts = options || {};
    const registry = opts.mediaRegistry || createMediaRegistry();
    const capturedAt =
      opts.capturedAt || formatIsoWithLocalOffset(new Date());

    const meta = extractTopicMetadata(doc, inputUrl, {
      categoryHint: opts.categoryHint,
      fallbackTimestamp: capturedAt,
    });
    const body = extractTopicBody(doc, registry);
    const page1Comments = parseCommentsFromDocument(doc, {
      highLikeThreshold: opts.highLikeThreshold,
      mediaRegistry: registry,
    });

    return {
      schema_version: "1.0",
      platform: "douban",
      captured_at: capturedAt,
      capture_mode: "userscript",
      group: meta.group,
      topic: {
        ...meta.topic,
        body_html: body.body_html,
        body_blocks: body.body_blocks,
      },
      comments: {
        popular: page1Comments.popular,
        op_replies: [],
        high_like: page1Comments.high_like,
      },
      media_candidates: registry.candidates,
      _mediaRegistry: registry,
    };
  }

  // ============================================================================
  // ?author=1 Pagination & Circuit Breaker
  // ============================================================================

  function detectCircuitBreaker(status, responseUrl, htmlText, doc) {
    if (status === 401 || status === 403 || status === 429) {
      return {
        triggered: true,
        reason: `HTTP ${status}`,
      };
    }

    const urlStr = String(responseUrl || "");
    if (/\/accounts\/login|sec\.douban\.com|\/misc\/sorry/i.test(urlStr)) {
      return {
        triggered: true,
        reason: `Redirected to security/login URL: ${urlStr}`,
      };
    }

    if (doc && typeof doc.querySelector === "function") {
      const captchaSelector = [
        'form[action*="/accounts/login"]',
        'form[action*="/misc/sorry"]',
        'input[name="captcha-solution"]',
        "img#captcha_image",
        ".captcha-block",
        "#sec-verify",
        ".geetest_holder",
      ].join(", ");
      if (doc.querySelector(captchaSelector)) {
        return {
          triggered: true,
          reason: "Captcha or login form detected in DOM",
        };
      }
    }

    const hasValidTopicDom = Boolean(
      doc &&
        typeof doc.querySelector === "function" &&
        doc.querySelector("#content .topic-doc, ul.topic-reply")
    );
    if (hasValidTopicDom) {
      return { triggered: false, reason: "" };
    }

    const titleText =
      doc && doc.title ? String(doc.title) : "";
    const bodyText =
      doc && doc.body ? String(doc.body.textContent || "") : "";
    const combinedText = `${titleText}\n${bodyText}\n${String(htmlText || "")}`;

    const textMarkers = [
      "登录豆瓣",
      "sec.douban.com",
      "/misc/sorry",
      "检测到有异常请求",
      "人机验证",
      "请输入验证码",
    ];
    for (const marker of textMarkers) {
      if (combinedText.includes(marker)) {
        return {
          triggered: true,
          reason: `Detected security marker: ${marker}`,
        };
      }
    }
    if (titleText.includes("验证码")) {
      return {
        triggered: true,
        reason: "Captcha page title detected",
      };
    }

    return { triggered: false, reason: "" };
  }

  function normalizeUrlWithoutHash(rawUrl) {
    const str = String(rawUrl || "").trim();
    if (!str) {
      return "";
    }
    try {
      const parsed = new URL(str);
      parsed.hash = "";
      return parsed.toString();
    } catch {
      const hashIdx = str.indexOf("#");
      return hashIdx >= 0 ? str.slice(0, hashIdx) : str;
    }
  }

  function extractNextPageUrl(doc, currentUrl) {
    if (!doc || typeof doc.querySelector !== "function") {
      return null;
    }
    const nextAnchor = doc.querySelector(".paginator .next a[href]");
    if (!nextAnchor) {
      return null;
    }
    const href = cleanText(nextAnchor.getAttribute("href"));
    if (!href || href === "#") {
      return null;
    }
    try {
      return new URL(href, currentUrl).toString();
    } catch {
      return null;
    }
  }

  function defaultSleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function pickDelayMs(delayRange, randomFn) {
    if (!Array.isArray(delayRange) || delayRange.length < 2) {
      return 0;
    }
    const min = Number(delayRange[0]) || 0;
    const max = Number(delayRange[1]) || 0;
    if (max <= 0 || max < min) {
      return Math.max(0, min);
    }
    const rand = typeof randomFn === "function" ? randomFn() : Math.random();
    return Math.floor(min + rand * (max - min + 1));
  }

  async function fetchAllOpReplies(options) {
    const opts = options || {};
    const topicId = opts.topicId;
    if (!topicId) {
      throw new Error("topicId is required for fetchAllOpReplies");
    }

    const baseOrigin = opts.baseOrigin || "https://www.douban.com";
    const fetchFn =
      opts.fetchFn ||
      (typeof fetch === "function" ? fetch.bind(globalThis) : null);
    if (!fetchFn) {
      throw new Error("fetch implementation is not available");
    }

    const DOMParserCtor =
      opts.DOMParserCtor ||
      (typeof DOMParser !== "undefined" ? DOMParser : null);
    if (!DOMParserCtor) {
      throw new Error("DOMParser implementation is not available");
    }

    const maxPages =
      typeof opts.maxPages === "number" && opts.maxPages > 0
        ? opts.maxPages
        : DEFAULT_MAX_OP_PAGES;
    const delayRange = opts.delayRange || DEFAULT_OP_DELAY_RANGE;
    const sleepFn = opts.sleepFn || defaultSleep;
    const registry = opts.mediaRegistry || createMediaRegistry();

    let currentUrl = new URL(
      `/group/topic/${topicId}/?author=1`,
      baseOrigin
    ).toString();

    const visitedUrls = new Set([normalizeUrlWithoutHash(currentUrl)]);
    const collected = [];
    const seenCids = new Set();
    let pagesFetched = 0;
    let hitPageLimit = false;

    for (let page = 1; page <= maxPages; page += 1) {
      if (page > 1) {
        const delayMs = pickDelayMs(delayRange, opts.randomFn);
        if (delayMs > 0) {
          await sleepFn(delayMs);
        }
      }

      if (typeof opts.onProgress === "function") {
        opts.onProgress({
          page,
          maxPages,
          url: currentUrl,
        });
      }

      const response = await fetchFn(currentUrl, {
        credentials: "include",
      });
      const htmlText = await response.text();
      const parser = new DOMParserCtor();
      const doc = parser.parseFromString(htmlText, "text/html");
      const effectiveUrl = response.url || currentUrl;
      const normalizedEffective = normalizeUrlWithoutHash(effectiveUrl);
      if (normalizedEffective) {
        visitedUrls.add(normalizedEffective);
      }

      const cb = detectCircuitBreaker(
        response.status,
        effectiveUrl,
        htmlText,
        doc
      );
      if (cb.triggered) {
        throw new CircuitBreakerError(cb.reason, {
          status: response.status,
          url: effectiveUrl,
          pagesFetched,
        });
      }

      if (!response.ok) {
        throw new Error(`Unexpected HTTP ${response.status} fetching ${currentUrl}`);
      }

      pagesFetched += 1;
      const items = doc.querySelectorAll(
        "ul.topic-reply > li.comment-item.reply-item"
      );
      for (const li of items) {
        const preCid = extractCommentCid(li);
        if (!preCid || seenCids.has(preCid)) {
          continue;
        }
        const parsed = parseCommentItem(li, "op", registry);
        if (parsed) {
          seenCids.add(parsed.cid);
          collected.push(parsed);
        }
      }

      const nextUrl = extractNextPageUrl(doc, effectiveUrl);
      if (!nextUrl) {
        break;
      }
      const normalizedNext = normalizeUrlWithoutHash(nextUrl);
      if (!normalizedNext || visitedUrls.has(normalizedNext)) {
        break;
      }
      if (page >= maxPages) {
        hitPageLimit = true;
        break;
      }
      visitedUrls.add(normalizedNext);
      currentUrl = nextUrl;
    }

    return {
      comments: collected,
      pagination: {
        pagesFetched,
        hitPageLimit,
        abortedReason: null,
      },
      mediaRegistry: registry,
    };
  }

  async function collectTopicBundle(doc, inputUrl, options) {
    const opts = options || {};
    const registry = createMediaRegistry();

    if (typeof opts.onStatus === "function") {
      opts.onStatus("解析正文与第 1 页评论...");
    }

    const partial = parseTopicPage(doc, inputUrl, {
      categoryHint: opts.categoryHint,
      highLikeThreshold: opts.highLikeThreshold,
      capturedAt: opts.capturedAt,
      mediaRegistry: registry,
    });

    const baseOrigin = (() => {
      try {
        return new URL(inputUrl).origin;
      } catch {
        return "https://www.douban.com";
      }
    })();

    const opResult = await fetchAllOpReplies({
      topicId: partial.topic.id,
      baseOrigin,
      fetchFn: opts.fetchFn,
      DOMParserCtor: opts.DOMParserCtor,
      maxPages: opts.maxPages,
      delayRange: opts.delayRange,
      sleepFn: opts.sleepFn,
      randomFn: opts.randomFn,
      mediaRegistry: registry,
      onProgress: (info) => {
        if (typeof opts.onStatus === "function") {
          opts.onStatus(`拉取只看楼主 (第 ${info.page}/${info.maxPages} 页)...`);
        }
      },
    });

    const bundle = {
      schema_version: partial.schema_version,
      platform: partial.platform,
      captured_at: partial.captured_at,
      capture_mode: partial.capture_mode,
      group: partial.group,
      topic: partial.topic,
      comments: {
        popular: partial.comments.popular,
        op_replies: opResult.comments,
        high_like: partial.comments.high_like,
      },
      media_candidates: registry.candidates,
    };

    return {
      bundle,
      pagination: opResult.pagination,
    };
  }

  // ============================================================================
  // Transport (GM_xmlhttpRequest) & Offline JSON Fallback
  // ============================================================================

  function postBundleToReceiver(bundle, gmRequestFn, endpoint) {
    const targetUrl = endpoint || DEFAULT_RECEIVER_URL;
    const gmXhr =
      gmRequestFn ||
      (typeof GM_xmlhttpRequest === "function" ? GM_xmlhttpRequest : null);

    if (!gmXhr) {
      return Promise.reject(
        new Error("GM_xmlhttpRequest is unavailable in this environment")
      );
    }

    return new Promise((resolve, reject) => {
      try {
        gmXhr({
          method: "POST",
          url: targetUrl,
          headers: {
            "Content-Type": "application/json",
          },
          data: JSON.stringify(bundle),
          timeout: 30000,
          onload(res) {
            let parsed = null;
            try {
              parsed = JSON.parse(res.responseText || "{}");
            } catch {
              parsed = null;
            }
            if (
              res.status >= 200 &&
              res.status < 300 &&
              parsed &&
              parsed.ok === true
            ) {
              resolve(parsed);
              return;
            }
            const errMsg =
              (parsed && parsed.error) ||
              `Receiver returned HTTP ${res.status}`;
            reject(new Error(errMsg));
          },
          onerror(err) {
            reject(
              new Error(
                (err && err.error) ||
                  "无法连接本地接收服务（请确认 pnpm receiver 已启动）"
              )
            );
          },
          ontimeout() {
            reject(new Error("连接本地接收服务超时"));
          },
        });
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  function buildRawJsonFilename(topicId, capturedAt) {
    const safeId = String(topicId || "unknown").replace(/[^0-9a-zA-Z_-]/g, "");
    if (!capturedAt) {
      return `${safeId}.raw.json`;
    }
    const m = String(capturedAt).match(
      /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/
    );
    if (!m) {
      return `${safeId}.raw.json`;
    }
    return `${safeId}-${m[1]}${m[2]}${m[3]}-${m[4]}${m[5]}${m[6]}.raw.json`;
  }

  function triggerRawJsonDownload(bundle, doc, win) {
    const targetDoc = doc || (typeof document !== "undefined" ? document : null);
    const targetWin = win || (typeof window !== "undefined" ? window : globalThis);
    if (!targetDoc) {
      throw new Error("document is required for triggerRawJsonDownload");
    }

    const BlobCtor = targetWin.Blob || (typeof Blob !== "undefined" ? Blob : null);
    const UrlApi = targetWin.URL || (typeof URL !== "undefined" ? URL : null);
    if (!BlobCtor || !UrlApi || typeof UrlApi.createObjectURL !== "function") {
      throw new Error("Blob / URL.createObjectURL unavailable");
    }

    const filename = buildRawJsonFilename(
      bundle && bundle.topic ? bundle.topic.id : "topic",
      bundle ? bundle.captured_at : ""
    );
    const jsonText = JSON.stringify(bundle, null, 2);
    const blob = new BlobCtor([jsonText], { type: "application/json" });
    const objectUrl = UrlApi.createObjectURL(blob);

    const anchor = targetDoc.createElement("a");
    anchor.href = objectUrl;
    anchor.download = filename;
    anchor.style.display = "none";
    targetDoc.body.appendChild(anchor);
    anchor.click();
    anchor.remove();

    if (typeof UrlApi.revokeObjectURL === "function") {
      setTimeout(() => {
        try {
          UrlApi.revokeObjectURL(objectUrl);
        } catch {
          // ignore revoke cleanup errors
        }
      }, 1000);
    }

    return filename;
  }

  // ============================================================================
  // Floating Control Panel UI
  // ============================================================================

  function mountControlPanel(doc, win, options) {
    const targetDoc = doc || document;
    const targetWin = win || window;
    const opts = options || {};

    const existing = targetDoc.getElementById("feiology-panel");
    if (existing) {
      return existing;
    }

    const panel = targetDoc.createElement("div");
    panel.id = "feiology-panel";
    panel.setAttribute(
      "style",
      [
        "position:fixed",
        "right:18px",
        "bottom:18px",
        "z-index:99999",
        "width:268px",
        "padding:12px 14px",
        "background:#f8f9fa",
        "color:#1f2328",
        "border:1px solid #d0d7de",
        "border-radius:8px",
        "box-shadow:0 6px 20px rgba(31,35,40,0.12)",
        "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif",
        "font-size:12px",
        "line-height:1.45",
      ].join(";")
    );

    const header = targetDoc.createElement("div");
    header.textContent = "feiology · 豆瓣归档";
    header.setAttribute(
      "style",
      "font-weight:600;font-size:13px;color:#24292f;margin-bottom:8px;border-bottom:1px solid #e5e8eb;padding-bottom:6px;"
    );
    panel.appendChild(header);

    const catRow = targetDoc.createElement("div");
    catRow.setAttribute("style", "margin-bottom:8px;");
    const catLabel = targetDoc.createElement("label");
    catLabel.setAttribute("for", "feiology-category");
    catLabel.textContent = "分类标签";
    catLabel.setAttribute(
      "style",
      "display:block;color:#57606a;margin-bottom:3px;font-size:11px;"
    );
    const catSelect = targetDoc.createElement("select");
    catSelect.id = "feiology-category";
    catSelect.setAttribute(
      "style",
      "width:100%;box-sizing:border-box;padding:4px 6px;border:1px solid #d0d7de;border-radius:4px;background:#ffffff;color:#1f2328;font-size:12px;"
    );
    for (const opt of CATEGORY_OPTIONS) {
      const optionEl = targetDoc.createElement("option");
      optionEl.value = opt.value;
      optionEl.textContent = opt.label;
      catSelect.appendChild(optionEl);
    }
    catRow.appendChild(catLabel);
    catRow.appendChild(catSelect);
    panel.appendChild(catRow);

    const thresholdRow = targetDoc.createElement("div");
    thresholdRow.setAttribute("style", "margin-bottom:10px;");
    const thresholdLabel = targetDoc.createElement("label");
    thresholdLabel.setAttribute("for", "feiology-threshold");
    thresholdLabel.textContent = "高赞评论阈值";
    thresholdLabel.setAttribute(
      "style",
      "display:block;color:#57606a;margin-bottom:3px;font-size:11px;"
    );
    const thresholdInput = targetDoc.createElement("input");
    thresholdInput.id = "feiology-threshold";
    thresholdInput.type = "number";
    thresholdInput.min = "0";
    thresholdInput.value = String(DEFAULT_HIGH_LIKE_THRESHOLD);
    thresholdInput.setAttribute(
      "style",
      "width:100%;box-sizing:border-box;padding:4px 6px;border:1px solid #d0d7de;border-radius:4px;background:#ffffff;color:#1f2328;font-size:12px;"
    );
    thresholdRow.appendChild(thresholdLabel);
    thresholdRow.appendChild(thresholdInput);
    panel.appendChild(thresholdRow);

    const archiveBtn = targetDoc.createElement("button");
    archiveBtn.id = "feiology-archive-btn";
    archiveBtn.type = "button";
    archiveBtn.textContent = "归档到 feiology";
    archiveBtn.setAttribute(
      "style",
      "width:100%;padding:7px 10px;border:1px solid #24292f;border-radius:5px;background:#24292f;color:#ffffff;font-size:12px;font-weight:600;cursor:pointer;"
    );
    panel.appendChild(archiveBtn);

    const downloadBtn = targetDoc.createElement("button");
    downloadBtn.id = "feiology-download-btn";
    downloadBtn.type = "button";
    downloadBtn.textContent = "下载原始 JSON 文件";
    downloadBtn.setAttribute(
      "style",
      "display:none;width:100%;margin-top:6px;padding:6px 10px;border:1px solid #8c959f;border-radius:5px;background:#ffffff;color:#24292f;font-size:12px;font-weight:500;cursor:pointer;"
    );
    panel.appendChild(downloadBtn);

    const statusEl = targetDoc.createElement("div");
    statusEl.id = "feiology-status";
    statusEl.textContent = "就绪";
    statusEl.setAttribute(
      "style",
      "margin-top:8px;padding:6px 8px;background:#ffffff;border:1px solid #e5e8eb;border-radius:4px;color:#57606a;font-size:11px;word-break:break-word;"
    );
    panel.appendChild(statusEl);

    let isArchiving = false;
    let lastBundle = null;

    function setStatus(text, tone) {
      statusEl.textContent = text;
      if (tone === "error") {
        statusEl.style.color = "#cf222e";
      } else if (tone === "success") {
        statusEl.style.color = "#1a7f37";
      } else {
        statusEl.style.color = "#57606a";
      }
    }

    downloadBtn.addEventListener("click", () => {
      if (!lastBundle) {
        return;
      }
      try {
        const filename = triggerRawJsonDownload(lastBundle, targetDoc, targetWin);
        setStatus(`已导出离线快照：${filename}`, "success");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setStatus(`导出失败：${msg}`, "error");
      }
    });

    archiveBtn.addEventListener("click", async () => {
      if (isArchiving) {
        return;
      }
      isArchiving = true;
      archiveBtn.disabled = true;
      downloadBtn.style.display = "none";

      try {
        const selectedCategory = VALID_CATEGORY_SET.has(catSelect.value)
          ? catSelect.value
          : "uncategorized";
        const parsedThreshold = Number.parseInt(thresholdInput.value, 10);
        const threshold =
          Number.isFinite(parsedThreshold) && parsedThreshold >= 0
            ? parsedThreshold
            : DEFAULT_HIGH_LIKE_THRESHOLD;

        const currentUrl =
          opts.topicUrl ||
          (targetWin && targetWin.location ? targetWin.location.href : "");

        const result = await collectTopicBundle(targetDoc, currentUrl, {
          categoryHint: selectedCategory,
          highLikeThreshold: threshold,
          fetchFn: opts.fetchFn,
          DOMParserCtor: opts.DOMParserCtor || targetWin.DOMParser,
          maxPages: opts.maxPages,
          delayRange: opts.delayRange,
          sleepFn: opts.sleepFn,
          randomFn: opts.randomFn,
          onStatus: (msg) => setStatus(msg, "info"),
        });

        lastBundle = result.bundle;
        setStatus("发送至本地服务...", "info");

        try {
          const response = await postBundleToReceiver(
            lastBundle,
            opts.gmRequestFn,
            opts.receiverUrl
          );
          const limitNotice = result.pagination.hitPageLimit
            ? "（只看楼主已达 10 页上限）"
            : "";
          setStatus(`已归档 ${response.doc_code}${limitNotice}`, "success");
        } catch (sendErr) {
          const reason =
            sendErr instanceof Error ? sendErr.message : String(sendErr);
          downloadBtn.style.display = "block";
          setStatus(
            `本地接收服务不可用（${reason}），请点击“下载原始 JSON 文件”离线保存。`,
            "error"
          );
        }
      } catch (err) {
        if (err instanceof CircuitBreakerError) {
          setStatus(
            `⚠️ 安全熔断已中止翻页：${err.reason}（请先处理验证或登录，勿重试）`,
            "error"
          );
        } else {
          const msg = err instanceof Error ? err.message : String(err);
          setStatus(`采集失败：${msg}`, "error");
        }
      } finally {
        isArchiving = false;
        archiveBtn.disabled = false;
      }
    });

    targetDoc.body.appendChild(panel);
    return panel;
  }

  // ============================================================================
  // Group List / Essence Batch Archiving (v0.2.0)
  // ============================================================================

  function isTopicPath(pathname) {
    return /^\/group\/topic\/\d+/.test(String(pathname || ""));
  }

  function isGroupSearchPath(pathname) {
    return /^\/group\/search\/?$/.test(String(pathname || ""));
  }

  function isGroupListPath(pathname) {
    const match = String(pathname || "").match(
      /^\/group\/([^/]+)\/?(?:discussion\/?)?$/
    );
    if (!match || !match[1]) {
      return false;
    }
    return !RESERVED_GROUP_SLUGS.has(match[1].toLowerCase());
  }

  function matchesRowFilter(row, queryStr, minReplies) {
    const minReq = Number.isFinite(Number(minReplies))
      ? Math.max(0, Number(minReplies))
      : 0;
    const replies = Number.isFinite(Number(row && row.replyCount))
      ? Number(row.replyCount)
      : 0;
    if (replies < minReq) {
      return false;
    }

    const rawQuery = cleanText(queryStr);
    if (!rawQuery) {
      return true;
    }
    const tokens = rawQuery
      .split(/[|\s,，、]+/)
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean);
    if (tokens.length === 0) {
      return true;
    }
    const hay = cleanText(row && row.title).toLowerCase();
    return tokens.some((token) => hay.includes(token));
  }

  function isNonContentGroupRow(title) {
    const text = cleanText(title);
    if (!text) {
      return false;
    }
    for (const pattern of NON_CONTENT_ROW_PATTERNS) {
      if (pattern.test(text)) {
        return true;
      }
    }
    return false;
  }

  function extractRowReplyCount(tr) {
    if (!tr || typeof tr.querySelector !== "function") {
      return 0;
    }
    const replyCell =
      tr.querySelector("td.r-count") ||
      tr.querySelector("td.td-reply") ||
      tr.querySelector('td[nowrap="nowrap"]:nth-child(3)');
    if (replyCell) {
      const parsed = parseOptionalInt(cleanText(replyCell.textContent));
      if (parsed !== undefined) {
        return parsed;
      }
    }
    const tds = tr.querySelectorAll("td");
    for (const td of tds) {
      const txt = cleanText(td.textContent);
      const m = txt.match(/^(\d+)\s*回应$/);
      if (m && m[1]) {
        return Number.parseInt(m[1], 10);
      }
    }
    return 0;
  }

  function extractGroupListRows(doc) {
    if (!doc || typeof doc.querySelectorAll !== "function") {
      return [];
    }

    const trList = doc.querySelectorAll("table.olt tr");
    const rows = [];
    const seenIds = new Set();

    for (const tr of trList) {
      const linkEl =
        tr.querySelector('td.title a[href*="/group/topic/"]') ||
        tr.querySelector('td.td-subject a[href*="/group/topic/"]') ||
        tr.querySelector('a[href*="/group/topic/"]');
      if (!linkEl) {
        continue;
      }

      const rawHref = cleanText(linkEl.getAttribute("href"));
      const idMatch = rawHref.match(/\/group\/topic\/(\d+)/);
      if (!idMatch || !idMatch[1]) {
        continue;
      }

      const topicId = idMatch[1];
      if (seenIds.has(topicId)) {
        continue;
      }
      seenIds.add(topicId);

      const title =
        cleanText(linkEl.getAttribute("title")) ||
        cleanText(linkEl.textContent) ||
        `豆瓣帖子 ${topicId}`;
      const titleCellEl =
        tr.querySelector("td.title") ||
        tr.querySelector("td.td-subject") ||
        (typeof linkEl.closest === "function" ? linkEl.closest("td") : null) ||
        linkEl.parentNode;
      const cellText = cleanText(titleCellEl ? titleCellEl.textContent : "");

      rows.push({
        topicId,
        url: canonicalizeTopicUrl(rawHref, topicId),
        title,
        replyCount: extractRowReplyCount(tr),
        isNonContent: isNonContentGroupRow(`${cellText} ${title}`),
        rowEl: tr,
        titleCellEl,
        linkEl,
      });
    }

    return rows;
  }

  function fetchArchivedIds(gmRequestFn, endpoint) {
    const targetUrl = endpoint || DEFAULT_ARCHIVED_IDS_URL;
    const gmXhr =
      gmRequestFn ||
      (typeof GM_xmlhttpRequest === "function" ? GM_xmlhttpRequest : null);

    if (!gmXhr) {
      return Promise.reject(
        new Error("GM_xmlhttpRequest is unavailable in this environment")
      );
    }

    return new Promise((resolve, reject) => {
      try {
        gmXhr({
          method: "GET",
          url: targetUrl,
          timeout: 5000,
          onload(res) {
            let parsed = null;
            try {
              parsed = JSON.parse(res.responseText || "{}");
            } catch {
              parsed = null;
            }
            if (
              res.status >= 200 &&
              res.status < 300 &&
              parsed &&
              parsed.ok === true &&
              Array.isArray(parsed.topic_ids)
            ) {
              resolve(new Set(parsed.topic_ids.map((id) => String(id))));
              return;
            }
            const errMsg =
              (parsed && parsed.error) ||
              `Receiver returned HTTP ${res.status}`;
            reject(new Error(errMsg));
          },
          onerror(err) {
            reject(
              new Error(
                (err && err.error) ||
                  "无法连接本地接收服务（请确认 pnpm receiver 已启动）"
              )
            );
          },
          ontimeout() {
            reject(new Error("查询本地已归档列表超时"));
          },
        });
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async function archiveSingleTopicByUrl(topicUrl, options) {
    const opts = options || {};
    const fetchFn =
      opts.fetchFn ||
      (typeof fetch === "function" ? fetch.bind(globalThis) : null);
    if (!fetchFn) {
      throw new Error("fetch implementation is not available");
    }

    const DOMParserCtor =
      opts.DOMParserCtor ||
      (typeof DOMParser !== "undefined" ? DOMParser : null);
    if (!DOMParserCtor) {
      throw new Error("DOMParser implementation is not available");
    }

    const canonicalUrl = canonicalizeTopicUrl(topicUrl);
    if (typeof opts.onStatus === "function") {
      opts.onStatus("拉取帖子正文页...");
    }

    const response = await fetchFn(canonicalUrl, {
      credentials: "include",
    });
    const htmlText = await response.text();
    const parser = new DOMParserCtor();
    const topicDoc = parser.parseFromString(htmlText, "text/html");
    const effectiveUrl = response.url || canonicalUrl;

    const cb = detectCircuitBreaker(
      response.status,
      effectiveUrl,
      htmlText,
      topicDoc
    );
    if (cb.triggered) {
      throw new CircuitBreakerError(cb.reason, {
        status: response.status,
        url: effectiveUrl,
      });
    }

    if (!response.ok) {
      throw new Error(`Unexpected HTTP ${response.status} fetching ${canonicalUrl}`);
    }

    const result = await collectTopicBundle(topicDoc, effectiveUrl, {
      categoryHint: opts.categoryHint,
      highLikeThreshold: opts.highLikeThreshold,
      fetchFn,
      DOMParserCtor,
      maxPages: opts.maxPages,
      delayRange: opts.opDelayRange || DEFAULT_OP_DELAY_RANGE,
      sleepFn: opts.sleepFn,
      randomFn: opts.randomFn,
      onStatus: opts.onStatus,
    });

    if (typeof opts.onStatus === "function") {
      opts.onStatus("发送至本地服务...");
    }

    const receiverResponse = await postBundleToReceiver(
      result.bundle,
      opts.gmRequestFn,
      opts.receiverUrl
    );

    return {
      topicId: result.bundle.topic.id,
      docCode: receiverResponse.doc_code,
      bundle: result.bundle,
      pagination: result.pagination,
      receiverResponse,
    };
  }

  async function sleepInterruptibly(delayMs, sleepFn, hasCustomSleep, shouldStop) {
    if (delayMs <= 0) {
      return;
    }
    if (hasCustomSleep) {
      await sleepFn(delayMs);
      return;
    }
    const stepMs = 250;
    let remaining = delayMs;
    while (remaining > 0) {
      if (typeof shouldStop === "function" && shouldStop()) {
        return;
      }
      const chunk = Math.min(stepMs, remaining);
      await sleepFn(chunk);
      remaining -= chunk;
    }
  }

  async function runBatchArchiveQueue(items, options) {
    const opts = options || {};
    const list = Array.isArray(items) ? items : [];
    const batchDelayRange = opts.batchDelayRange || DEFAULT_BATCH_DELAY_RANGE;
    const hasCustomSleep = typeof opts.sleepFn === "function";
    const sleepFn = opts.sleepFn || defaultSleep;
    const shouldStop =
      typeof opts.shouldStop === "function" ? opts.shouldStop : () => false;

    const succeeded = [];
    const failed = [];
    let stoppedByUser = false;
    let abortedByCircuitBreaker = null;

    for (let i = 0; i < list.length; i += 1) {
      if (shouldStop()) {
        stoppedByUser = true;
        break;
      }

      const item = list[i];

      if (i > 0) {
        const delayMs = pickDelayMs(batchDelayRange, opts.randomFn);
        if (delayMs > 0) {
          if (typeof opts.onDelay === "function") {
            opts.onDelay({
              index: i,
              total: list.length,
              delayMs,
              nextItem: item,
            });
          }
          await sleepInterruptibly(delayMs, sleepFn, hasCustomSleep, shouldStop);
          if (shouldStop()) {
            stoppedByUser = true;
            break;
          }
        }
      }

      if (typeof opts.onItemStart === "function") {
        opts.onItemStart({
          index: i,
          total: list.length,
          item,
        });
      }

      try {
        const archived = await archiveSingleTopicByUrl(item.url, {
          categoryHint: opts.categoryHint,
          highLikeThreshold: opts.highLikeThreshold,
          fetchFn: opts.fetchFn,
          DOMParserCtor: opts.DOMParserCtor,
          gmRequestFn: opts.gmRequestFn,
          receiverUrl: opts.receiverUrl,
          maxPages: opts.maxPages,
          opDelayRange: opts.opDelayRange || DEFAULT_OP_DELAY_RANGE,
          sleepFn: opts.sleepFn,
          randomFn: opts.randomFn,
          onStatus: (stageMsg) => {
            if (typeof opts.onItemStatus === "function") {
              opts.onItemStatus({
                index: i,
                total: list.length,
                item,
                message: stageMsg,
              });
            }
          },
        });
        succeeded.push({
          topicId: item.topicId || archived.topicId,
          title: item.title,
          docCode: archived.docCode,
          pagination: archived.pagination,
        });
        if (typeof opts.onItemSuccess === "function") {
          opts.onItemSuccess({
            index: i,
            total: list.length,
            item,
            result: archived,
          });
        }
      } catch (err) {
        if (err instanceof CircuitBreakerError) {
          abortedByCircuitBreaker = err.reason;
          if (typeof opts.onCircuitBreaker === "function") {
            opts.onCircuitBreaker({
              index: i,
              total: list.length,
              item,
              error: err,
            });
          }
          break;
        }
        const message = err instanceof Error ? err.message : String(err);
        failed.push({
          topicId: item.topicId,
          title: item.title,
          error: message,
        });
        if (typeof opts.onItemError === "function") {
          opts.onItemError({
            index: i,
            total: list.length,
            item,
            error: err,
          });
        }
      }
    }

    return {
      total: list.length,
      succeeded,
      failed,
      stoppedByUser,
      abortedByCircuitBreaker,
    };
  }

  function mountGroupBatchPanel(doc, win, options) {
    const targetDoc = doc || document;
    const targetWin = win || window;
    const opts = options || {};

    const existing = targetDoc.getElementById("feiology-batch-panel");
    if (existing) {
      return existing;
    }

    const rows = extractGroupListRows(targetDoc);
    if (rows.length === 0) {
      return null;
    }

    const archivedIds = new Set(
      Array.isArray(opts.initialArchivedIds)
        ? opts.initialArchivedIds.map((id) => String(id))
        : []
    );

    if (!targetDoc.getElementById("feiology-batch-style")) {
      const styleEl = targetDoc.createElement("style");
      styleEl.id = "feiology-batch-style";
      styleEl.textContent = [
        "table.olt td.title input.feiology-row-checkbox, input.feiology-row-checkbox {",
        "  display: inline-block !important;",
        "  visibility: visible !important;",
        "  opacity: 1 !important;",
        "  position: static !important;",
        "  width: 15px !important;",
        "  height: 15px !important;",
        "  min-width: 15px !important;",
        "  min-height: 15px !important;",
        "  margin: 0 6px 0 0 !important;",
        "  padding: 0 !important;",
        "  vertical-align: middle !important;",
        "  appearance: auto !important;",
        "  -webkit-appearance: checkbox !important;",
        "  cursor: pointer !important;",
        "  accent-color: #111111 !important;",
        "}",
        "table.olt tr.feiology-row-selected td {",
        "  background-color: #f4f4f5 !important;",
        "}",
        "table.olt tr.feiology-row-matched td {",
        "  background-color: #fffce8 !important;",
        "}",
        "table.olt td.td-subject input.feiology-row-checkbox {",
        "  display: inline-block !important;",
        "  visibility: visible !important;",
        "  opacity: 1 !important;",
        "}",
      ].join("\n");
      (targetDoc.head || targetDoc.body).appendChild(styleEl);
    }

    const rowControls = [];
    for (const row of rows) {
      const targetCell = row.titleCellEl;
      if (!targetCell) {
        continue;
      }

      const checkbox = targetDoc.createElement("input");
      checkbox.type = "checkbox";
      checkbox.className = "feiology-row-checkbox";
      checkbox.setAttribute("data-topic-id", row.topicId);
      checkbox.setAttribute(
        "style",
        "display:inline-block !important;visibility:visible !important;opacity:1 !important;position:static !important;width:15px !important;height:15px !important;margin:0 6px 0 0 !important;padding:0 !important;vertical-align:middle !important;appearance:auto !important;-webkit-appearance:checkbox !important;cursor:pointer !important;accent-color:#111111 !important;"
      );

      const badge = targetDoc.createElement("span");
      badge.className = "feiology-row-badge";
      badge.setAttribute("data-topic-id", row.topicId);
      badge.setAttribute(
        "style",
        "display:none;margin-right:6px;padding:0 4px;border:1px solid #d4d4d8;border-radius:3px;background:#f4f4f5;color:#71717a;font-size:11px;line-height:1.4;vertical-align:middle;"
      );

      targetCell.insertBefore(badge, targetCell.firstChild);
      targetCell.insertBefore(checkbox, badge);

      rowControls.push({
        row,
        checkbox,
        badge,
      });
    }

    const panel = targetDoc.createElement("div");
    panel.id = "feiology-batch-panel";
    panel.setAttribute(
      "style",
      [
        "position:fixed",
        "right:18px",
        "bottom:18px",
        "z-index:99999",
        "width:288px",
        "padding:12px 14px",
        "background:#ffffff",
        "color:#111111",
        "border:1px solid #d4d4d8",
        "border-radius:8px",
        "box-shadow:0 6px 20px rgba(17,17,17,0.10)",
        "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif",
        "font-size:12px",
        "line-height:1.45",
      ].join(";")
    );

    const header = targetDoc.createElement("div");
    const isSearchPage =
      targetWin &&
      targetWin.location &&
      isGroupSearchPath(targetWin.location.pathname || "");
    header.textContent = isSearchPage
      ? "feiology · 批量归档 v0.3.0 (搜索页)"
      : "feiology · 批量归档 v0.3.0";
    header.setAttribute(
      "style",
      "font-weight:600;font-size:13px;color:#111111;margin-bottom:4px;"
    );
    panel.appendChild(header);

    const summaryEl = targetDoc.createElement("div");
    summaryEl.id = "feiology-batch-summary";
    summaryEl.setAttribute(
      "style",
      "color:#71717a;font-size:11px;margin-bottom:8px;padding-bottom:6px;border-bottom:1px solid #e4e4e7;"
    );
    panel.appendChild(summaryEl);

    const filterBox = targetDoc.createElement("div");
    filterBox.setAttribute(
      "style",
      "margin-bottom:8px;padding-bottom:8px;border-bottom:1px solid #e4e4e7;"
    );

    const filterInputRow = targetDoc.createElement("div");
    filterInputRow.setAttribute(
      "style",
      "display:flex;gap:6px;margin-bottom:6px;"
    );

    const keywordInput = targetDoc.createElement("input");
    keywordInput.id = "feiology-batch-keyword";
    keywordInput.type = "text";
    keywordInput.placeholder = "标题关键词/暗语（用 | 分隔）";
    keywordInput.setAttribute("aria-label", "关键词或暗语过滤");
    keywordInput.setAttribute(
      "style",
      "flex:1;min-width:0;padding:4px 6px;border:1px solid #d4d4d8;border-radius:4px;background:#ffffff;color:#111111;font-size:11px;"
    );

    const minRepliesInput = targetDoc.createElement("input");
    minRepliesInput.id = "feiology-batch-min-replies";
    minRepliesInput.type = "number";
    minRepliesInput.min = "0";
    minRepliesInput.value = "0";
    minRepliesInput.title = "最低回应数";
    minRepliesInput.setAttribute("aria-label", "最低回应数");
    minRepliesInput.setAttribute(
      "style",
      "width:58px;box-sizing:border-box;padding:4px 6px;border:1px solid #d4d4d8;border-radius:4px;background:#ffffff;color:#111111;font-size:11px;"
    );

    filterInputRow.appendChild(keywordInput);
    filterInputRow.appendChild(minRepliesInput);
    filterBox.appendChild(filterInputRow);

    const presetRow = targetDoc.createElement("div");
    presetRow.setAttribute(
      "style",
      "display:flex;flex-wrap:wrap;gap:5px;"
    );

    const presetBtns = [];
    for (const preset of SLANG_FILTER_PRESETS) {
      const pBtn = targetDoc.createElement("button");
      pBtn.type = "button";
      pBtn.className = "feiology-preset-btn";
      pBtn.setAttribute("data-preset-id", preset.id);
      pBtn.textContent = preset.label;
      pBtn.setAttribute(
        "style",
        "padding:3px 7px;border:1px solid #111111;border-radius:4px;background:#fffce8;color:#111111;font-size:11px;font-weight:500;cursor:pointer;"
      );
      presetRow.appendChild(pBtn);
      presetBtns.push({ preset, btn: pBtn });
    }

    const selectMatchedBtn = targetDoc.createElement("button");
    selectMatchedBtn.id = "feiology-select-matched-btn";
    selectMatchedBtn.type = "button";
    selectMatchedBtn.textContent = "勾选命中项";
    selectMatchedBtn.setAttribute(
      "style",
      "margin-left:auto;padding:3px 8px;border:1px solid #111111;border-radius:4px;background:#111111;color:#ffffff;font-size:11px;font-weight:500;cursor:pointer;"
    );
    presetRow.appendChild(selectMatchedBtn);
    filterBox.appendChild(presetRow);
    panel.appendChild(filterBox);

    const quickRow = targetDoc.createElement("div");
    quickRow.setAttribute(
      "style",
      "display:flex;gap:6px;margin-bottom:8px;"
    );

    const selectUnarchivedBtn = targetDoc.createElement("button");
    selectUnarchivedBtn.id = "feiology-select-unarchived-btn";
    selectUnarchivedBtn.type = "button";
    selectUnarchivedBtn.textContent = "全选未归档";
    selectUnarchivedBtn.setAttribute(
      "style",
      "flex:1;padding:5px 6px;border:1px solid #d4d4d8;border-radius:4px;background:#ffffff;color:#111111;font-size:11px;cursor:pointer;"
    );

    const clearSelectionBtn = targetDoc.createElement("button");
    clearSelectionBtn.id = "feiology-clear-selection-btn";
    clearSelectionBtn.type = "button";
    clearSelectionBtn.textContent = "清空";
    clearSelectionBtn.setAttribute(
      "style",
      "padding:5px 8px;border:1px solid #d4d4d8;border-radius:4px;background:#ffffff;color:#52525b;font-size:11px;cursor:pointer;"
    );

    const refreshArchivedBtn = targetDoc.createElement("button");
    refreshArchivedBtn.id = "feiology-refresh-archived-btn";
    refreshArchivedBtn.type = "button";
    refreshArchivedBtn.textContent = "刷新状态";
    refreshArchivedBtn.setAttribute(
      "style",
      "padding:5px 8px;border:1px solid #d4d4d8;border-radius:4px;background:#ffffff;color:#52525b;font-size:11px;cursor:pointer;"
    );

    quickRow.appendChild(selectUnarchivedBtn);
    quickRow.appendChild(clearSelectionBtn);
    quickRow.appendChild(refreshArchivedBtn);
    panel.appendChild(quickRow);

    const settingsRow = targetDoc.createElement("div");
    settingsRow.setAttribute(
      "style",
      "display:flex;gap:6px;margin-bottom:8px;"
    );

    const catSelect = targetDoc.createElement("select");
    catSelect.id = "feiology-batch-category";
    catSelect.setAttribute("aria-label", "分类标签");
    catSelect.setAttribute(
      "style",
      "flex:1;min-width:0;padding:4px 6px;border:1px solid #d4d4d8;border-radius:4px;background:#ffffff;color:#111111;font-size:11px;"
    );
    for (const opt of CATEGORY_OPTIONS) {
      const optionEl = targetDoc.createElement("option");
      optionEl.value = opt.value;
      optionEl.textContent = opt.label;
      catSelect.appendChild(optionEl);
    }

    const thresholdInput = targetDoc.createElement("input");
    thresholdInput.id = "feiology-batch-threshold";
    thresholdInput.type = "number";
    thresholdInput.min = "0";
    thresholdInput.value = String(DEFAULT_HIGH_LIKE_THRESHOLD);
    thresholdInput.title = "高赞评论阈值";
    thresholdInput.setAttribute(
      "style",
      "width:64px;box-sizing:border-box;padding:4px 6px;border:1px solid #d4d4d8;border-radius:4px;background:#ffffff;color:#111111;font-size:11px;"
    );

    settingsRow.appendChild(catSelect);
    settingsRow.appendChild(thresholdInput);
    panel.appendChild(settingsRow);

    const actionRow = targetDoc.createElement("div");
    actionRow.setAttribute(
      "style",
      "display:flex;gap:6px;"
    );

    const startBtn = targetDoc.createElement("button");
    startBtn.id = "feiology-batch-start-btn";
    startBtn.type = "button";
    startBtn.textContent = "开始低速批量归档";
    startBtn.setAttribute(
      "style",
      "flex:1;padding:7px 10px;border:1px solid #111111;border-radius:5px;background:#111111;color:#ffffff;font-size:12px;font-weight:600;cursor:pointer;"
    );

    const stopBtn = targetDoc.createElement("button");
    stopBtn.id = "feiology-batch-stop-btn";
    stopBtn.type = "button";
    stopBtn.textContent = "停止";
    stopBtn.disabled = true;
    stopBtn.setAttribute(
      "style",
      "padding:7px 12px;border:1px solid #d4d4d8;border-radius:5px;background:#ffffff;color:#111111;font-size:12px;font-weight:500;cursor:pointer;"
    );

    actionRow.appendChild(startBtn);
    actionRow.appendChild(stopBtn);
    panel.appendChild(actionRow);

    const statusEl = targetDoc.createElement("div");
    statusEl.id = "feiology-batch-status";
    statusEl.textContent = "正在同步本地已归档列表...";
    statusEl.setAttribute(
      "style",
      "margin-top:8px;padding:6px 8px;background:#fafafa;border:1px solid #e4e4e7;border-radius:4px;color:#52525b;font-size:11px;word-break:break-word;"
    );
    panel.appendChild(statusEl);

    let isRunning = false;
    let stopRequested = false;

    function setStatus(text, tone) {
      statusEl.textContent = text;
      if (tone === "error") {
        statusEl.style.color = "#b91c1c";
      } else if (tone === "success") {
        statusEl.style.color = "#111111";
      } else {
        statusEl.style.color = "#52525b";
      }
    }

    function updateSummaryAndBadges() {
      let archivedOnPage = 0;
      let selectedCount = 0;

      for (const ctrl of rowControls) {
        const isArchived = archivedIds.has(ctrl.row.topicId);
        if (isArchived) {
          archivedOnPage += 1;
          ctrl.badge.textContent = "已归档";
          ctrl.badge.style.display = "inline-block";
          ctrl.badge.style.color = "#71717a";
          ctrl.badge.style.borderColor = "#d4d4d8";
        } else if (ctrl.row.isNonContent) {
          ctrl.badge.textContent = "非正题";
          ctrl.badge.style.display = "inline-block";
          ctrl.badge.style.color = "#a1a1aa";
          ctrl.badge.style.borderColor = "#e4e4e7";
        } else {
          ctrl.badge.textContent = "";
          ctrl.badge.style.display = "none";
        }

        if (ctrl.checkbox.checked) {
          selectedCount += 1;
          if (ctrl.row.rowEl && ctrl.row.rowEl.classList) {
            ctrl.row.rowEl.classList.add("feiology-row-selected");
          }
        } else if (ctrl.row.rowEl && ctrl.row.rowEl.classList) {
          ctrl.row.rowEl.classList.remove("feiology-row-selected");
        }
      }

      summaryEl.textContent = `本页 ${rowControls.length} 帖 · 已归档 ${archivedOnPage} · 已选 ${selectedCount}`;
    }

    for (const ctrl of rowControls) {
      ctrl.checkbox.addEventListener("change", updateSummaryAndBadges);
    }

    async function syncArchivedState() {
      try {
        const remoteIds = await fetchArchivedIds(
          opts.gmRequestFn,
          opts.archivedIdsUrl
        );
        archivedIds.clear();
        for (const id of remoteIds) {
          archivedIds.add(id);
        }
        updateSummaryAndBadges();
        setStatus(
          `已同步本地库（共 ${archivedIds.size} 篇已归档），勾选后可低速归档（每帖间隔 6-12 秒）`,
          "info"
        );
      } catch (err) {
        updateSummaryAndBadges();
        const reason = err instanceof Error ? err.message : String(err);
        setStatus(`未连上本地接收服务（${reason}），请先运行 pnpm receiver`, "error");
      }
    }

    function applyFilterAndSelect(autoSelect) {
      const q = keywordInput.value || "";
      const minReplies = Math.max(
        0,
        Number.parseInt(minRepliesInput.value || "0", 10) || 0
      );
      const hasActiveFilter = Boolean(cleanText(q)) || minReplies > 0;
      let matchedUnarchived = 0;

      for (const ctrl of rowControls) {
        const isMatched = matchesRowFilter(ctrl.row, q, minReplies);
        const isUnarchivedContent =
          !archivedIds.has(ctrl.row.topicId) && !ctrl.row.isNonContent;
        if (ctrl.row.rowEl && ctrl.row.rowEl.classList) {
          ctrl.row.rowEl.classList.toggle(
            "feiology-row-matched",
            hasActiveFilter && isMatched && isUnarchivedContent
          );
        }
        if (autoSelect) {
          const shouldSelect = isUnarchivedContent && isMatched;
          ctrl.checkbox.checked = shouldSelect;
          if (shouldSelect) {
            matchedUnarchived += 1;
          }
        }
      }
      updateSummaryAndBadges();
      if (autoSelect) {
        setStatus(
          `已按过滤条件勾选 ${matchedUnarchived} 篇未归档帖子（最低回应 ≥ ${minReplies}）`,
          matchedUnarchived > 0 ? "success" : "info"
        );
      }
    }

    for (const item of presetBtns) {
      item.btn.addEventListener("click", () => {
        if (isRunning) {
          return;
        }
        keywordInput.value = item.preset.query;
        if (item.preset.category) {
          catSelect.value = item.preset.category;
        }
        applyFilterAndSelect(true);
      });
    }

    selectMatchedBtn.addEventListener("click", () => {
      if (isRunning) {
        return;
      }
      applyFilterAndSelect(true);
    });

    keywordInput.addEventListener("input", () => applyFilterAndSelect(false));
    minRepliesInput.addEventListener("input", () => applyFilterAndSelect(false));

    selectUnarchivedBtn.addEventListener("click", () => {
      if (isRunning) {
        return;
      }
      for (const ctrl of rowControls) {
        const shouldSelect =
          !archivedIds.has(ctrl.row.topicId) && !ctrl.row.isNonContent;
        ctrl.checkbox.checked = shouldSelect;
      }
      updateSummaryAndBadges();
    });

    clearSelectionBtn.addEventListener("click", () => {
      if (isRunning) {
        return;
      }
      for (const ctrl of rowControls) {
        ctrl.checkbox.checked = false;
      }
      updateSummaryAndBadges();
    });

    refreshArchivedBtn.addEventListener("click", () => {
      if (isRunning) {
        return;
      }
      setStatus("正在刷新本地已归档状态...", "info");
      syncArchivedState();
    });

    stopBtn.addEventListener("click", () => {
      if (!isRunning) {
        return;
      }
      stopRequested = true;
      stopBtn.disabled = true;
      setStatus("正在停止队列，当前步骤完成后立即结束...", "info");
    });

    startBtn.addEventListener("click", async () => {
      if (isRunning) {
        return;
      }

      const selectedControls = rowControls.filter((ctrl) => ctrl.checkbox.checked);
      if (selectedControls.length === 0) {
        setStatus("请先勾选要归档的帖子（或点「全选未归档」）", "info");
        return;
      }

      isRunning = true;
      stopRequested = false;
      startBtn.disabled = true;
      stopBtn.disabled = false;
      selectUnarchivedBtn.disabled = true;
      clearSelectionBtn.disabled = true;
      refreshArchivedBtn.disabled = true;

      const selectedCategory = VALID_CATEGORY_SET.has(catSelect.value)
        ? catSelect.value
        : "uncategorized";
      const parsedThreshold = Number.parseInt(thresholdInput.value, 10);
      const threshold =
        Number.isFinite(parsedThreshold) && parsedThreshold >= 0
          ? parsedThreshold
          : DEFAULT_HIGH_LIKE_THRESHOLD;

      const ctrlById = new Map(
        selectedControls.map((ctrl) => [ctrl.row.topicId, ctrl])
      );

      try {
        const summary = await runBatchArchiveQueue(
          selectedControls.map((ctrl) => ctrl.row),
          {
            categoryHint: selectedCategory,
            highLikeThreshold: threshold,
            fetchFn: opts.fetchFn,
            DOMParserCtor: opts.DOMParserCtor || targetWin.DOMParser,
            gmRequestFn: opts.gmRequestFn,
            receiverUrl: opts.receiverUrl,
            maxPages: opts.maxPages,
            batchDelayRange: opts.batchDelayRange || DEFAULT_BATCH_DELAY_RANGE,
            opDelayRange: opts.opDelayRange || DEFAULT_OP_DELAY_RANGE,
            sleepFn: opts.sleepFn,
            randomFn: opts.randomFn,
            shouldStop: () => stopRequested,
            onDelay: ({ index, total, delayMs }) => {
              const sec = (delayMs / 1000).toFixed(1);
              setStatus(
                `低速防风控等待 ${sec} 秒（下一篇 ${index + 1}/${total}）...`,
                "info"
              );
            },
            onItemStart: ({ index, total, item }) => {
              setStatus(
                `[${index + 1}/${total}] 正在归档 ${item.topicId}...`,
                "info"
              );
            },
            onItemStatus: ({ index, total, item, message }) => {
              setStatus(
                `[${index + 1}/${total}] ${item.topicId}：${message}`,
                "info"
              );
            },
            onItemSuccess: ({ index, total, item, result }) => {
              archivedIds.add(item.topicId);
              const ctrl = ctrlById.get(item.topicId);
              if (ctrl) {
                ctrl.checkbox.checked = false;
              }
              updateSummaryAndBadges();
              setStatus(
                `[${index + 1}/${total}] 已归档 ${result.docCode}`,
                "success"
              );
            },
            onItemError: ({ index, total, item, error }) => {
              const msg = error instanceof Error ? error.message : String(error);
              setStatus(
                `[${index + 1}/${total}] ${item.topicId} 失败：${msg}`,
                "error"
              );
            },
            onCircuitBreaker: ({ error }) => {
              setStatus(
                `安全熔断已中止批量队列：${error.reason}（请先处理验证或登录，勿重试）`,
                "error"
              );
            },
          }
        );

        if (summary.abortedByCircuitBreaker) {
          // status already set by onCircuitBreaker
        } else if (summary.stoppedByUser) {
          setStatus(
            `已手动停止：成功 ${summary.succeeded.length}，失败 ${summary.failed.length}`,
            "info"
          );
        } else {
          setStatus(
            `批量归档完成：成功 ${summary.succeeded.length}，失败 ${summary.failed.length}`,
            summary.failed.length > 0 ? "error" : "success"
          );
        }
      } finally {
        isRunning = false;
        stopRequested = false;
        startBtn.disabled = false;
        stopBtn.disabled = true;
        selectUnarchivedBtn.disabled = false;
        clearSelectionBtn.disabled = false;
        refreshArchivedBtn.disabled = false;
        updateSummaryAndBadges();
      }
    });

    targetDoc.body.appendChild(panel);
    updateSummaryAndBadges();

    if (!opts.skipInitialSync) {
      syncArchivedState();
    } else {
      setStatus("就绪（勾选后点击「开始低速批量归档」）", "info");
    }

    return panel;
  }

  function bootstrap(options) {
    const opts = options || {};
    const targetDoc =
      opts.document || (typeof document !== "undefined" ? document : null);
    const targetWin =
      opts.window || (typeof window !== "undefined" ? window : null);
    if (!targetDoc || !targetDoc.body) {
      return null;
    }

    const pathname =
      opts.pathname ||
      (targetWin && targetWin.location ? targetWin.location.pathname : "");

    if (
      opts.mode === "batch" ||
      (!opts.mode &&
        (isGroupListPath(pathname) || isGroupSearchPath(pathname)))
    ) {
      return mountGroupBatchPanel(targetDoc, targetWin, opts);
    }
    if (opts.mode === "topic" || (!opts.mode && isTopicPath(pathname))) {
      return mountControlPanel(targetDoc, targetWin, opts);
    }
    return null;
  }

  const api = {
    DEFAULT_RECEIVER_URL,
    DEFAULT_ARCHIVED_IDS_URL,
    DEFAULT_HIGH_LIKE_THRESHOLD,
    DEFAULT_MAX_OP_PAGES,
    DEFAULT_OP_DELAY_RANGE,
    DEFAULT_BATCH_DELAY_RANGE,
    CATEGORY_OPTIONS,
    CircuitBreakerError,
    normalizeMediaSourceKey,
    canonicalizeTopicUrl,
    extractTopicId,
    extractGroupInfo,
    splitPubtimeAndIp,
    parseVoteCount,
    extractTopicAuthor,
    extractTopicMetadata,
    extractTopicBody,
    extractCommentAuthor,
    extractCommentQuote,
    extractCommentMedia,
    parseCommentItem,
    parseCommentsFromDocument,
    parseTopicPage,
    detectCircuitBreaker,
    extractNextPageUrl,
    fetchAllOpReplies,
    collectTopicBundle,
    postBundleToReceiver,
    buildRawJsonFilename,
    triggerRawJsonDownload,
    mountControlPanel,
    SLANG_FILTER_PRESETS,
    isTopicPath,
    isGroupListPath,
    isGroupSearchPath,
    matchesRowFilter,
    isNonContentGroupRow,
    extractGroupListRows,
    fetchArchivedIds,
    archiveSingleTopicByUrl,
    runBatchArchiveQueue,
    mountGroupBatchPanel,
    bootstrap,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  if (typeof globalThis !== "undefined") {
    globalThis.__FEIOLOGY_USERSCRIPT__ = api;
  }

  if (
    typeof globalThis !== "undefined" &&
    !globalThis.__FEIOLOGY_DISABLE_AUTO_INIT__ &&
    typeof window !== "undefined" &&
    typeof document !== "undefined" &&
    window.location &&
    (isTopicPath(window.location.pathname || "") ||
      isGroupListPath(window.location.pathname || "") ||
      isGroupSearchPath(window.location.pathname || ""))
  ) {
    bootstrap();
  }
})();
