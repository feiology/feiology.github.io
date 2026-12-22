import { JSDOM } from "jsdom";
import {
  formatIsoPlus08,
  parseCategoryHint,
} from "../ingest/ingest-bundle.js";
import { normalizeMediaSourceKey } from "../shared/media-key.js";
import { RawDoubanTopicBundleSchema } from "../shared/schemas.js";
import type {
  CommentBucket,
  CorpusCategory,
  RawAuthor,
  RawBodyBlock,
  RawComment,
  RawCommentQuote,
  RawDoubanTopicBundle,
  RawMediaCandidate,
} from "../shared/types.js";

export const DEFAULT_MAX_TOPICS_PER_RUN = 12;
export const DEFAULT_HIGH_LIKE_THRESHOLD = 3;

const BLOCK_TAGS = new Set([
  "P",
  "DIV",
  "BLOCKQUOTE",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "LI",
  "UL",
  "OL",
  "PRE",
  "SECTION",
  "ARTICLE",
  "HR",
  "TR",
  "TABLE",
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

export interface CircuitBreakerCheck {
  triggered: boolean;
  reason: string;
}

export interface GroupListRow {
  topic_id: string;
  url: string;
  title: string;
  author: string;
  author_url?: string;
  reply_count: number;
  last_reply_time: string;
  is_elite: boolean;
  is_non_content: boolean;
}

export interface ParsedGroupListPage {
  rows: GroupListRow[];
  logged_in_nav: boolean;
  has_next_page: boolean;
}

export interface CaptureTarget {
  topic_id: string;
  category: CorpusCategory;
}

export interface MediaRegistry {
  candidates: RawMediaCandidate[];
  seenKeys: Map<string, RawMediaCandidate>;
  registerImage: (
    imgEl: Element | null,
    context: "topic_body" | "comment"
  ) => RawMediaCandidate | null;
  registerUrl: (
    primaryUrl: string,
    context: "topic_body" | "comment",
    options?: { fallbackUrl?: string; isGifHint?: boolean }
  ) => RawMediaCandidate | null;
}

function cleanText(value: unknown): string {
  return String(value ?? "")
    .replace(/\u00a0/g, " ")
    .replace(/[ \t\r\f\v\u2028\u2029]+/g, " ")
    .trim();
}

export function extractPeopleId(href: unknown): string {
  const match = String(href ?? "").match(/\/people\/([^/?#]+)/);
  return match?.[1] ? match[1].trim() : "";
}

export function canonicalizeTopicUrl(rawUrl: string, topicId: string): string {
  const cleanId = topicId.trim();
  if (/^\d+$/.test(cleanId)) {
    return `https://www.douban.com/group/topic/${cleanId}/`;
  }
  return rawUrl.trim();
}

export function isNonContentGroupRow(title: string): boolean {
  const normalized = cleanText(title);
  if (!normalized) {
    return false;
  }
  return NON_CONTENT_ROW_PATTERNS.some((re) => re.test(normalized));
}

function parseOptionalInt(text: string): number | undefined {
  const match = cleanText(text).match(/\d+/);
  if (!match) {
    return undefined;
  }
  const n = Number.parseInt(match[0], 10);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

export function parseVoteCount(rawText: string): number {
  const match = cleanText(rawText).match(/(\d+)/);
  if (!match?.[1]) {
    return 0;
  }
  const n = Number.parseInt(match[1], 10);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

export function splitPubtimeAndIp(rawText: string): {
  published_at: string;
  ip_location?: string;
} {
  const cleaned = cleanText(rawText);
  if (!cleaned) {
    return { published_at: "" };
  }
  const dateTimeMatch = cleaned.match(
    /^(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?)(?:\s+(.+))?$/
  );
  if (!dateTimeMatch?.[1]) {
    return { published_at: cleaned };
  }
  const published_at = dateTimeMatch[1].trim();
  const rest = cleanText(dateTimeMatch[2] ?? "");
  return {
    published_at,
    ...(rest ? { ip_location: rest } : {}),
  };
}

export function normalizeToIsoPlus08(rawTime: string, fallbackIso: string): string {
  const cleaned = cleanText(rawTime);
  if (!cleaned) {
    return fallbackIso;
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/.test(cleaned)) {
    return cleaned;
  }
  const m = cleaned.match(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})(?::(\d{2}))?$/);
  if (m?.[1] && m[2]) {
    const sec = m[3] ?? "00";
    return `${m[1]}T${m[2]}:${sec}+08:00`;
  }
  return fallbackIso;
}

export function detectDoubanCircuitBreaker(
  status: number,
  responseUrl: string,
  htmlText: string,
  doc?: Document
): CircuitBreakerCheck {
  if (status === 401 || status === 403 || status === 429) {
    return {
      triggered: true,
      reason: `HTTP ${status}`,
    };
  }

  const urlStr = String(responseUrl ?? "");
  if (/\/accounts\/login|sec\.douban\.com|\/misc\/sorry/i.test(urlStr)) {
    return {
      triggered: true,
      reason: `Redirected to security/login URL: ${urlStr}`,
    };
  }

  const resolvedDoc = doc ?? new JSDOM(htmlText, { url: responseUrl || "https://www.douban.com/" }).window.document;

  const captchaSelector = [
    'form[action*="/accounts/login"]',
    'form[action*="/misc/sorry"]',
    'input[name="captcha-solution"]',
    "img#captcha_image",
    ".captcha-block",
    "#sec-verify",
    ".geetest_holder",
  ].join(", ");

  if (resolvedDoc.querySelector(captchaSelector)) {
    return {
      triggered: true,
      reason: "Captcha or login form detected in DOM",
    };
  }

  const hasValidDoubanContent = Boolean(
    resolvedDoc.querySelector(
      "#content .topic-doc, ul.topic-reply, table.olt"
    )
  );
  if (hasValidDoubanContent) {
    return { triggered: false, reason: "" };
  }

  const titleText = String(resolvedDoc.title ?? "");
  const bodyText = String(resolvedDoc.body?.textContent ?? "");
  const combinedText = `${titleText}\n${bodyText}\n${htmlText}`;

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

export function detectDeletedOrLockedTopic(
  status: number,
  htmlText: string,
  doc?: Document
): { unavailable: boolean; reason: string } {
  if (status === 404 || status === 410) {
    return { unavailable: true, reason: `HTTP ${status}` };
  }
  const resolvedDoc =
    doc ?? new JSDOM(htmlText, { url: "https://www.douban.com/" }).window.document;

  if (resolvedDoc.querySelector("#content .topic-doc, #link-report")) {
    return { unavailable: false, reason: "" };
  }

  const bodyText = cleanText(resolvedDoc.body?.textContent ?? "");
  const markers = [
    "你访问的页面不存在",
    "该讨论已被删除",
    "帖子已被删除",
    "你没有权限访问",
    "该小组讨论已被作者删除",
    "无法访问该讨论",
  ];
  for (const marker of markers) {
    if (bodyText.includes(marker)) {
      return { unavailable: true, reason: marker };
    }
  }
  return { unavailable: false, reason: "" };
}

export function parseGroupListPage(
  htmlText: string,
  pageUrl: string,
  options: { forceElite?: boolean } = {}
): ParsedGroupListPage {
  const dom = new JSDOM(htmlText, { url: pageUrl });
  const doc = dom.window.document;

  const loggedInNav = Boolean(
    doc.querySelector("#db-global-nav .nav-user-account, .nav-user-account") &&
      !doc.querySelector("#db-global-nav .nav-login")
  );
  const hasNextPage = Boolean(doc.querySelector(".paginator .next a[href]"));

  const rows: GroupListRow[] = [];
  const seenIds = new Set<string>();
  const trList = doc.querySelectorAll("table.olt tr");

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
    if (!idMatch?.[1]) {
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

    const titleCell =
      tr.querySelector("td.title") ||
      tr.querySelector("td.td-subject") ||
      linkEl.closest("td");
    const cellText = cleanText(titleCell?.textContent ?? "");

    const authorLink = tr.querySelector('td a[href*="/people/"]');
    const author = cleanText(authorLink?.textContent ?? "");
    const authorHref = cleanText(authorLink?.getAttribute("href") ?? "");
    const authorUrl = authorHref
      ? new URL(authorHref, "https://www.douban.com").toString()
      : undefined;

    const replyCell =
      tr.querySelector("td.r-count") ||
      tr.querySelector("td.td-reply") ||
      tr.querySelector('td[nowrap="nowrap"]:nth-child(3)');
    let replyCount = parseOptionalInt(replyCell?.textContent ?? "") ?? 0;
    if (replyCount === 0) {
      for (const td of tr.querySelectorAll("td")) {
        const m = cleanText(td.textContent).match(/^(\d+)\s*回应$/);
        if (m?.[1]) {
          replyCount = Number.parseInt(m[1], 10);
          break;
        }
      }
    }

    const timeCell = tr.querySelector("td.time") || tr.querySelector("td:last-child");
    const lastReplyTime = cleanText(timeCell?.textContent ?? "");

    const hasEliteBadge = Boolean(
      options.forceElite ||
        titleCell?.querySelector(".elite-icon, .icon-elite, img[alt*='精']") ||
        /\[精华\]|\b精华\b/.test(cellText)
    );

    rows.push({
      topic_id: topicId,
      url: canonicalizeTopicUrl(rawHref, topicId),
      title,
      author,
      ...(authorUrl ? { author_url: authorUrl } : {}),
      reply_count: replyCount,
      last_reply_time: lastReplyTime,
      is_elite: hasEliteBadge,
      is_non_content: isNonContentGroupRow(`${cellText} ${title}`),
    });
  }

  return {
    rows,
    logged_in_nav: loggedInNav,
    has_next_page: hasNextPage,
  };
}

function isIgnoredAssetUrl(rawUrl: string): boolean {
  const lower = rawUrl.toLowerCase();
  if (!/^https?:\/\//.test(lower)) {
    return true;
  }
  // Ignore avatars, small Douban static UI icons, and emoji sprites
  if (
    /\/icon\/u\d+/i.test(lower) ||
    /\/f\/shire\//i.test(lower) ||
    /\/f\/group\//i.test(lower) ||
    /\/pics\/icon\//i.test(lower) ||
    /\/emoji\//i.test(lower) ||
    /blank\.gif/i.test(lower)
  ) {
    return true;
  }
  return false;
}

export function createMediaRegistry(): MediaRegistry {
  const candidates: RawMediaCandidate[] = [];
  const seenKeys = new Map<string, RawMediaCandidate>();
  let counter = 0;

  function registerUrl(
    rawPrimary: string,
    context: "topic_body" | "comment",
    options: { fallbackUrl?: string; isGifHint?: boolean } = {}
  ): RawMediaCandidate | null {
    const trimmed = cleanText(rawPrimary);
    if (!trimmed) {
      return null;
    }
    const primaryUrl = trimmed.startsWith("//") ? `https:${trimmed}` : trimmed;
    if (isIgnoredAssetUrl(primaryUrl)) {
      return null;
    }

    const sourceKey = normalizeMediaSourceKey(primaryUrl);
    if (sourceKey) {
      const existing = seenKeys.get(sourceKey);
      if (existing) {
        return existing;
      }
    }

    counter += 1;
    const mediaId = `m${counter}`;
    const rawFallback = cleanText(options.fallbackUrl ?? "");
    const normalizedFallback = rawFallback.startsWith("//")
      ? `https:${rawFallback}`
      : rawFallback;
    const fallbackUrl =
      normalizedFallback &&
      normalizedFallback !== primaryUrl &&
      !isIgnoredAssetUrl(normalizedFallback)
        ? normalizedFallback
        : undefined;

    const isGifHint =
      Boolean(options.isGifHint) || /\.gif(?:$|[?#])/i.test(primaryUrl);

    const candidate: RawMediaCandidate = {
      media_id: mediaId,
      url: primaryUrl,
      ...(fallbackUrl ? { fallback_url: fallbackUrl } : {}),
      ...(sourceKey ? { source_key: sourceKey } : {}),
      context,
      ...(isGifHint ? { is_gif_hint: true } : {}),
    };

    candidates.push(candidate);
    if (sourceKey) {
      seenKeys.set(sourceKey, candidate);
    }
    return candidate;
  }

  function registerImage(
    imgEl: Element | null,
    context: "topic_body" | "comment"
  ): RawMediaCandidate | null {
    if (!imgEl || imgEl.tagName.toUpperCase() !== "IMG") {
      return null;
    }

    const origUrl = cleanText(imgEl.getAttribute("data-original-url"));
    const dataOrig = cleanText(imgEl.getAttribute("data-orig"));
    const dataOrigin = cleanText(imgEl.getAttribute("data-origin"));
    const dataOriginal = cleanText(imgEl.getAttribute("data-original"));
    const photoUrl = cleanText(imgEl.getAttribute("data-photo-url"));
    const srcUrl = cleanText(imgEl.getAttribute("src"));

    const rawPrimary =
      origUrl || dataOrig || dataOrigin || dataOriginal || photoUrl || srcUrl;
    if (!rawPrimary) {
      return null;
    }

    const hasGifContainer = Boolean(
      imgEl.closest('.image-gif-container[data-render-type="video"]')
    );

    return registerUrl(rawPrimary, context, {
      fallbackUrl: srcUrl,
      isGifHint: hasGifContainer,
    });
  }

  return { candidates, seenKeys, registerImage, registerUrl };
}

function isLinkCardElement(el: Element): boolean {
  if (!el.classList) {
    return false;
  }
  return (
    el.classList.contains("link-card") ||
    el.classList.contains("topic-card") ||
    el.classList.contains("subject-card")
  );
}

function extractLinkCard(el: Element): RawBodyBlock | null {
  const anchor = el.querySelector("a[href]") || (el.tagName === "A" ? el : null);
  const url = cleanText(anchor?.getAttribute("href") ?? "");
  if (!url) {
    return null;
  }
  const title =
    cleanText(
      el.querySelector(".link-card-title, .topic-card-title, .title")?.textContent ??
        anchor?.textContent ??
        url
    ) || url;
  const desc = cleanText(
    el.querySelector(".link-card-desc, .topic-card-desc, .desc")?.textContent ?? ""
  );
  const source = cleanText(
    el.querySelector(".link-card-source, .topic-card-source, .source")?.textContent ?? ""
  );
  return {
    type: "link_card",
    title,
    url,
    ...(desc ? { desc } : {}),
    ...(source ? { source } : {}),
  };
}

function extractBalancedJsonArray(source: string, startIdx: number): string | null {
  if (source[startIdx] !== "[") {
    return null;
  }
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = startIdx; i < source.length; i += 1) {
    const ch = source[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth === 0) {
        return source.slice(startIdx, i + 1);
      }
    }
  }
  return null;
}

function extractTopicBody(
  doc: Document,
  registry: MediaRegistry
): { body_html: string; body_blocks: RawBodyBlock[] } {
  const container =
    doc.querySelector("#link-report .rich-content.topic-richtext") ||
    doc.querySelector("#link-report .topic-content") ||
    doc.querySelector("#link-report");

  const blocks: RawBodyBlock[] = [];
  const emittedMediaIds = new Set<string>();
  let textBuffer = "";

  function flushText(): void {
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
      blocks.push({ type: "paragraph", text: normalized });
    }
  }

  function emitImage(imgEl: Element, captionText?: string): void {
    const candidate = registry.registerImage(imgEl, "topic_body");
    if (!candidate || emittedMediaIds.has(candidate.media_id)) {
      return;
    }
    emittedMediaIds.add(candidate.media_id);
    const alt =
      cleanText(captionText) || cleanText(imgEl.getAttribute("alt")) || undefined;
    blocks.push({
      type: "image",
      media_ref: candidate.media_id,
      ...(alt ? { alt } : {}),
    });
  }

  function walk(node: Node | null): void {
    if (!node) {
      return;
    }
    if (node.nodeType === 3) {
      textBuffer += String(node.nodeValue ?? "").replace(
        /[\r\n\u2028\u2029]+/g,
        " "
      );
      return;
    }
    if (node.nodeType !== 1) {
      return;
    }
    const el = node as Element;
    const tag = el.tagName.toUpperCase();
    if (tag === "SCRIPT" || tag === "STYLE") {
      return;
    }
    if (isLinkCardElement(el)) {
      flushText();
      const card = extractLinkCard(el);
      if (card) {
        blocks.push(card);
      }
      return;
    }
    if (
      el.classList.contains("image-container") ||
      el.classList.contains("image-wrapper") ||
      el.classList.contains("image-gif-container")
    ) {
      if (el.closest(".link-card-cover, .topic-card-cover")) {
        return;
      }
      flushText();
      const img = el.querySelector("img");
      if (img) {
        const caption = el.querySelector(".image-caption")?.textContent ?? "";
        emitImage(img, caption);
      }
      return;
    }
    if (tag === "IMG") {
      if (el.closest(".link-card-cover, .topic-card-cover")) {
        return;
      }
      flushText();
      emitImage(el);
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
    for (const child of el.childNodes) {
      walk(child);
    }
    if (isBlock) {
      flushText();
    }
  }

  if (container) {
    for (const child of container.childNodes) {
      walk(child);
    }
    flushText();
  }

  // Capture Douban horizontal carousel / gallery images (#horizontal-root) that
  // render outside .rich-content.topic-richtext on newer image posts.
  const galleryImages = doc.querySelectorAll(
    "#horizontal-root img, .topic-doc .topic-figure img, #link-report .topic-figure img"
  );
  for (const img of galleryImages) {
    if (img.closest(".link-card-cover, .topic-card-cover")) {
      continue;
    }
    emitImage(img);
  }

  // Also parse SSR `window._CONFIG.topic['photos'] = [...]` JSON embedded by Douban
  // for horizontal-layout image posts where #horizontal-root may hydrate lazily.
  for (const script of doc.querySelectorAll("script")) {
    const code = script.textContent ?? "";
    const assignMatch = code.match(
      /window\._CONFIG\.topic\[['"]photos['"]\]\s*=\s*(?=\[)/
    );
    if (!assignMatch || assignMatch.index === undefined) {
      continue;
    }
    const startIdx = assignMatch.index + assignMatch[0].length;
    const rawJsonArray = extractBalancedJsonArray(code, startIdx);
    if (!rawJsonArray) {
      continue;
    }
    try {
      const photos = JSON.parse(rawJsonArray) as Array<{
        title?: string;
        alt?: string;
        image?: {
          is_animated?: boolean;
          raw?: { url?: string };
          large?: { url?: string };
          normal?: { url?: string };
        };
      }>;
      if (!Array.isArray(photos)) {
        continue;
      }
      for (const item of photos) {
        const primaryUrl =
          item.image?.raw?.url ||
          item.image?.large?.url ||
          item.image?.normal?.url ||
          "";
        const fallbackUrl =
          item.image?.large?.url || item.image?.normal?.url || undefined;
        if (!primaryUrl) {
          continue;
        }
        const candidate = registry.registerUrl(primaryUrl, "topic_body", {
          fallbackUrl,
          isGifHint: Boolean(item.image?.is_animated),
        });
        if (candidate && !emittedMediaIds.has(candidate.media_id)) {
          emittedMediaIds.add(candidate.media_id);
          const alt = cleanText(item.alt || item.title) || undefined;
          blocks.push({
            type: "image",
            media_ref: candidate.media_id,
            ...(alt ? { alt } : {}),
          });
        }
      }
    } catch {
      // Ignore malformed inline script JSON
    }
  }

  return {
    body_html: container?.innerHTML ?? "",
    body_blocks: blocks,
  };
}

function extractGroupInfo(
  doc: Document,
  fallbackGroupId = "766393",
  fallbackGroupName = "一直下小雪"
): { id: string; name: string; url: string } {
  const selectors = [
    ".group-item .title a[href*='/group/']",
    ".side-reg .title a[href*='/group/']",
    "#g-side-info .title a[href*='/group/']",
    ".article .group-info a[href*='/group/']",
    "a[href*='/group/']",
  ];

  for (const sel of selectors) {
    const anchors = doc.querySelectorAll(sel);
    for (const a of anchors) {
      const href = cleanText(a.getAttribute("href") ?? "");
      const m = href.match(/\/group\/([a-zA-Z0-9_-]+)\/?$/);
      if (
        m?.[1] &&
        !["topic", "explore", "search", "mine", "people", "new_topic", "all"].includes(
          m[1]
        )
      ) {
        const name = cleanText(a.textContent) || fallbackGroupName;
        return {
          id: m[1],
          name,
          url: `https://www.douban.com/group/${m[1]}/`,
        };
      }
    }
  }

  return {
    id: fallbackGroupId,
    name: fallbackGroupName,
    url: `https://www.douban.com/group/${fallbackGroupId}/`,
  };
}

function extractTopicAuthor(doc: Document, topicId: string): RawAuthor {
  const fromLink =
    doc.querySelector(".topic-doc h3 .from a[href*='/people/']") ||
    doc.querySelector(".topic-doc .from a[href*='/people/']") ||
    doc.querySelector(".topic-content .user-face a[href*='/people/']");

  const name =
    cleanText(fromLink?.textContent) ||
    cleanText(doc.querySelector(".topic-doc .from")?.textContent).replace(
      /^来自:\s*/,
      ""
    ) ||
    "楼主";
  const href = cleanText(fromLink?.getAttribute("href") ?? "");
  const peopleId = extractPeopleId(href);
  const url = href ? new URL(href, "https://www.douban.com").toString() : undefined;

  return {
    id: peopleId || `op_${topicId}`,
    name,
    ...(url ? { url } : {}),
    is_op: true,
    ...(name.includes("已注销") ? { is_deactivated: true } : {}),
  };
}

function extractCommentAuthor(
  li: Element,
  opAuthorId: string
): { author: RawAuthor; isOp: boolean } {
  const link =
    li.querySelector(".bg-img-green h4 a[href*='/people/']") ||
    li.querySelector("h4 a[href*='/people/']") ||
    li.querySelector(".user-face a[href*='/people/']");

  const cid =
    cleanText(li.getAttribute("data-cid")) ||
    cleanText(li.id).replace(/^comment-/, "");
  const name = cleanText(link?.textContent) || "匿名用户";
  const href = cleanText(link?.getAttribute("href") ?? "");
  const peopleId = extractPeopleId(href);
  const url = href ? new URL(href, "https://www.douban.com").toString() : undefined;

  // Strict author_id / badge check — NEVER match OP by display name (prevents "momo" collisions!)
  const hasOpBadge = Boolean(
    li.querySelector(".bg-img-green h4 .author-badge, .is-author, .op-badge")
  );
  const hasRealOpId = Boolean(opAuthorId && !opAuthorId.startsWith("op_"));
  const isOp =
    hasOpBadge || Boolean(hasRealOpId && peopleId && peopleId === opAuthorId);

  return {
    author: {
      id: peopleId || `user_${cid}`,
      name,
      ...(url ? { url } : {}),
      is_op: isOp,
      ...(name.includes("已注销") ? { is_deactivated: true } : {}),
    },
    isOp,
  };
}

function extractCommentQuote(li: Element): RawCommentQuote | undefined {
  const quoteEl = li.querySelector(".reply-quote");
  if (!quoteEl) {
    return undefined;
  }
  const text = cleanText(
    quoteEl.querySelector(".all")?.textContent ||
      quoteEl.querySelector(".short")?.textContent ||
      quoteEl.querySelector(".reply-quote-content")?.textContent ||
      quoteEl.textContent
  );
  if (!text) {
    return undefined;
  }
  const pubLink = quoteEl.querySelector(".pubdate a[href*='/people/']");
  const authorName = cleanText(pubLink?.textContent ?? "");
  const authorId = extractPeopleId(pubLink?.getAttribute("href") ?? "");
  const refCid = cleanText(quoteEl.getAttribute("data-ref-cid") ?? "");

  return {
    ...(refCid ? { ref_cid: refCid } : {}),
    ...(authorId ? { author_id: authorId } : {}),
    ...(authorName ? { author_name: authorName } : {}),
    ...(authorName.includes("已注销") ? { is_deactivated: true } : {}),
    text,
  };
}

function extractCommentText(li: Element): string {
  const contentEl =
    li.querySelector(".reply-content") || li.querySelector("p.reply-content");
  if (!contentEl) {
    return "";
  }
  const clone = contentEl.cloneNode(true) as Element;
  for (const removable of clone.querySelectorAll(
    ".reply-quote, .comment-photos, .operation-div, .reply-doc-meta"
  )) {
    removable.remove();
  }
  const raw = String(clone.textContent ?? "")
    .replace(/\u00a0/g, " ")
    .replace(/\r\n?/g, "\n");
  const lines = raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.join("\n").trim();
}

function extractCommentMedia(
  li: Element,
  registry: MediaRegistry
): string[] {
  const imgs = li.querySelectorAll(
    ".comment-photos img, .cmt-img img, .reply-content img"
  );
  const refs: string[] = [];
  const seen = new Set<string>();
  for (const img of imgs) {
    if (img.closest(".reply-quote")) {
      continue;
    }
    const candidate = registry.registerImage(img, "comment");
    if (candidate && !seen.has(candidate.media_id)) {
      seen.add(candidate.media_id);
      refs.push(candidate.media_id);
    }
  }
  return refs;
}

function parseCommentElement(
  li: Element,
  bucket: CommentBucket,
  opAuthorId: string,
  registry: MediaRegistry
): { comment: RawComment; isOp: boolean } | null {
  const cid =
    cleanText(li.getAttribute("data-cid")) ||
    cleanText(li.id).replace(/^comment-/, "");
  if (!cid) {
    return null;
  }

  const { author, isOp } = extractCommentAuthor(li, opAuthorId);
  const pubtimeEl = li.querySelector("span.pubtime");
  const { published_at, ip_location } = splitPubtimeAndIp(
    pubtimeEl?.textContent ?? ""
  );
  const voteEl = li.querySelector("a.comment-vote");
  const likeCount = parseVoteCount(voteEl?.textContent ?? "");
  const opLiked = Array.from(li.querySelectorAll(".reaction-text")).some((el) =>
    String(el.textContent ?? "").includes("楼主赞过")
  );

  const quote = extractCommentQuote(li);
  const mediaRefs = extractCommentMedia(li, registry);
  const rawText = extractCommentText(li);
  const text = rawText || (mediaRefs.length > 0 ? "[图片回复]" : "");
  if (!text && mediaRefs.length === 0) {
    return null;
  }

  return {
    isOp,
    comment: {
      cid,
      author,
      published_at,
      ...(ip_location ? { ip_location } : {}),
      like_count: likeCount,
      op_liked: opLiked,
      text,
      ...(quote ? { quote } : {}),
      media_refs: mediaRefs,
      bucket,
    },
  };
}

export interface ParseTopicOptions {
  categoryHint?: CorpusCategory;
  highLikeThreshold?: number;
  capturedAt?: string;
  fallbackGroupId?: string;
  fallbackGroupName?: string;
}

export interface ParsedTopicPageResult {
  bundle: RawDoubanTopicBundle;
  registry: MediaRegistry;
  hasNextCommentPage: boolean;
}

export function parseTopicDocument(
  htmlText: string,
  topicUrl: string,
  options: ParseTopicOptions = {}
): ParsedTopicPageResult {
  const dom = new JSDOM(htmlText, { url: topicUrl });
  const doc = dom.window.document;
  const capturedAt = options.capturedAt ?? formatIsoPlus08();
  const threshold = options.highLikeThreshold ?? DEFAULT_HIGH_LIKE_THRESHOLD;

  const idMatch = topicUrl.match(/\/group\/topic\/(\d+)/);
  const topicId = idMatch?.[1] ?? "";
  if (!/^\d+$/.test(topicId)) {
    throw new Error(`Could not extract numeric topic_id from URL "${topicUrl}"`);
  }

  const group = extractGroupInfo(
    doc,
    options.fallbackGroupId,
    options.fallbackGroupName
  );

  const title =
    cleanText(
      doc.querySelector("#content h1")?.textContent ||
        doc.querySelector(".topic-content .tablecc td:last-child")?.textContent ||
        doc.title.replace(/\s*[-–—]\s*豆瓣.*$/, "")
    ) || `豆瓣帖子 ${topicId}`;

  const opAuthor = extractTopicAuthor(doc, topicId);

  const createTimeEl =
    doc.querySelector(".topic-doc .create-time") ||
    doc.querySelector(".topic-doc h3 .color-green");
  const ipEl = doc.querySelector(".topic-doc .create-ip");
  const rawPub = splitPubtimeAndIp(createTimeEl?.textContent ?? "");
  const ipLocation =
    cleanText(ipEl?.textContent ?? "").replace(/^IP属地[：:]\s*/, "") ||
    rawPub.ip_location;
  const publishedAt = normalizeToIsoPlus08(rawPub.published_at, capturedAt);

  const likeCount =
    parseOptionalInt(
      doc.querySelector(".react-num, .action-react .react-num, .fav-num a")
        ?.textContent ?? ""
    ) ?? 0;
  const collectCount = parseOptionalInt(
    doc.querySelector(".collect-num, .action-collect .react-num")?.textContent ?? ""
  );

  const registry = createMediaRegistry();
  const body = extractTopicBody(doc, registry);

  const popular: RawComment[] = [];
  const opReplies: RawComment[] = [];
  const highLike: RawComment[] = [];
  const seenCids = new Set<string>();

  for (const li of doc.querySelectorAll("ul.popular-bd > li")) {
    const parsed = parseCommentElement(li, "popular", opAuthor.id, registry);
    if (parsed && !seenCids.has(parsed.comment.cid)) {
      seenCids.add(parsed.comment.cid);
      popular.push(parsed.comment);
    }
  }

  for (const li of doc.querySelectorAll(
    "ul.topic-reply > li.comment-item.reply-item"
  )) {
    const cid =
      cleanText(li.getAttribute("data-cid")) ||
      cleanText(li.id).replace(/^comment-/, "");
    if (!cid || seenCids.has(cid)) {
      continue;
    }

    const voteEl = li.querySelector("a.comment-vote");
    const likes = parseVoteCount(voteEl?.textContent ?? "");
    const hasImages = Boolean(
      li.querySelector(".comment-photos img, .cmt-img img, .reply-content img")
    );
    const { isOp } = extractCommentAuthor(li, opAuthor.id);

    if (!isOp && !hasImages && likes < threshold) {
      continue;
    }

    const bucket: CommentBucket = isOp ? "op" : "high_like";
    const parsed = parseCommentElement(li, bucket, opAuthor.id, registry);
    if (parsed) {
      seenCids.add(parsed.comment.cid);
      if (bucket === "op") {
        opReplies.push(parsed.comment);
      } else {
        highLike.push(parsed.comment);
      }
    }
  }

  const hasNextCommentPage = Boolean(doc.querySelector(".paginator .next a[href]"));

  const bundle: RawDoubanTopicBundle = RawDoubanTopicBundleSchema.parse({
    schema_version: "1.0",
    platform: "douban",
    captured_at: capturedAt,
    capture_mode: "playwright",
    group,
    topic: {
      id: topicId,
      url: canonicalizeTopicUrl(topicUrl, topicId),
      title,
      category_hint: options.categoryHint ?? "evidence",
      author: opAuthor,
      published_at: publishedAt,
      ...(ipLocation ? { ip_location: ipLocation } : {}),
      body_html: body.body_html,
      body_blocks: body.body_blocks,
      metrics: {
        like_count: likeCount,
        ...(collectCount !== undefined ? { collect_count: collectCount } : {}),
      },
    },
    comments: {
      popular,
      op_replies: opReplies,
      high_like: highLike,
    },
    media_candidates: registry.candidates,
  });

  return {
    bundle,
    registry,
    hasNextCommentPage,
  };
}

export function extractNextPaginatorUrl(
  htmlText: string,
  currentUrl: string
): string | null {
  const dom = new JSDOM(htmlText, { url: currentUrl });
  const nextAnchor = dom.window.document.querySelector(
    ".paginator .next a[href]"
  );
  const href = cleanText(nextAnchor?.getAttribute("href") ?? "");
  if (!href || href === "#") {
    return null;
  }
  try {
    return new URL(href, currentUrl).toString();
  } catch {
    return null;
  }
}

export function mergeCommentsFromExtraPage(
  htmlText: string,
  pageUrl: string,
  targetBucket: "op" | "high_like",
  opAuthorId: string,
  registry: MediaRegistry,
  existingCids: Set<string>,
  highLikeThreshold: number = DEFAULT_HIGH_LIKE_THRESHOLD
): RawComment[] {
  const dom = new JSDOM(htmlText, { url: pageUrl });
  const doc = dom.window.document;
  const added: RawComment[] = [];

  for (const li of doc.querySelectorAll(
    "ul.topic-reply > li.comment-item.reply-item"
  )) {
    const cid =
      cleanText(li.getAttribute("data-cid")) ||
      cleanText(li.id).replace(/^comment-/, "");
    if (!cid || existingCids.has(cid)) {
      continue;
    }

    if (targetBucket === "high_like") {
      const likes = parseVoteCount(
        li.querySelector("a.comment-vote")?.textContent ?? ""
      );
      const hasImages = Boolean(
        li.querySelector(".comment-photos img, .cmt-img img, .reply-content img")
      );
      if (!hasImages && likes < highLikeThreshold) {
        continue;
      }
    }

    const parsed = parseCommentElement(li, targetBucket, opAuthorId, registry);
    if (parsed) {
      existingCids.add(parsed.comment.cid);
      added.push(parsed.comment);
    }
  }

  return added;
}

export function parseCaptureTargets(
  rawArgs: string[],
  maxTopics: number = DEFAULT_MAX_TOPICS_PER_RUN
): CaptureTarget[] {
  const targets: CaptureTarget[] = [];
  const seen = new Set<string>();

  for (const raw of rawArgs) {
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }

    let idOrUrl = trimmed;
    let category: CorpusCategory = "evidence";

    const catMatch = trimmed.match(
      /^(.*):(evidence|discourse|show_clip|pr_watch|uncategorized)$/
    );
    if (catMatch?.[1] && catMatch[2]) {
      idOrUrl = catMatch[1];
      category = parseCategoryHint(catMatch[2]);
    }

    const urlMatch = idOrUrl.match(/\/group\/topic\/(\d+)/);
    const topicId = urlMatch?.[1] ?? idOrUrl;
    if (!/^\d+$/.test(topicId)) {
      throw new Error(
        `Invalid capture target "${raw}". Expected <topic_id>[:category] or Douban topic URL.`
      );
    }

    if (!seen.has(topicId)) {
      seen.add(topicId);
      targets.push({ topic_id: topicId, category });
    }
  }

  if (targets.length > maxTopics) {
    throw new Error(
      `Refusing to capture ${targets.length} topics in one run (SOP cap is ${maxTopics}).`
    );
  }

  return targets;
}
