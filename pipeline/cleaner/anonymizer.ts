import { parse as parseYaml } from "yaml";
import type {
  CommentBucket,
  RawAuthor,
  RawBodyBlock,
  RawComment,
  RawCommentQuote,
  RawDoubanTopicBundle,
} from "../shared/types.js";

const DEACTIVATED_NAMES = new Set([
  "该用户已注销",
  "[已注销]",
  "已注销用户",
]);

const SYSTEM_LABELS = new Set([
  "OP",
  "已注销用户",
  "该用户已注销",
  "[已注销]",
  "某评论者",
  "楼主",
  "作者",
  "题主",
]);

const CANONICAL_ALIAS_REGEX = /^(?:OP|已注销用户|评论者 #\d{3,})$/;

const ENCODED_SLASH_PATTERN = "(?:\\/|%(?:25){0,2}2[Ff])";
const ENCODED_DOT_PATTERN = "(?:\\.|%(?:25){0,2}2[Ee])";
const OPTIONAL_PORT_PATTERN = "(?::\\d{1,5}|%(?:25){0,2}3[Aa]\\d{1,5})?";
const ENCODED_SCHEME_AND_SLASHES_PATTERN =
  "(?:[Hh][Tt][Tt][Pp][Ss]?(?::|%(?:25){0,2}3[Aa]))?(?:%(?:25){0,2}2[Ff]){2}";

const DOUBAN_DOMAIN_URL_PATTERN =
  `(?:[Hh][Tt][Tt][Pp][Ss]?:)?\\/\\/[^\\s)\\]"'<>` +
  "`]+|" +
  `${ENCODED_SCHEME_AND_SLASHES_PATTERN}(?:[\\w-]+${ENCODED_DOT_PATTERN}){0,6}[Dd][Oo][Uu][Bb][Aa][Nn](?:[Ii][Oo])?${ENCODED_DOT_PATTERN}[Cc][Oo][Mm]${OPTIONAL_PORT_PATTERN}${ENCODED_SLASH_PATTERN}[^\\s)\\]"'<>` +
  "`]*|" +
  `(?:(?<![\\w-])|(?<=%2[Ff]|%252[Ff]|%25252[Ff]))(?:[\\w-]+${ENCODED_DOT_PATTERN}){0,3}[Dd][Oo][Uu][Bb][Aa][Nn](?:[Ii][Oo])?${ENCODED_DOT_PATTERN}[Cc][Oo][Mm]${OPTIONAL_PORT_PATTERN}${ENCODED_SLASH_PATTERN}[^\\s)\\]"'<>` +
  "`]*";

const DOUBAN_DOMAIN_URL_EXACT_REGEX = new RegExp(
  `^(?:${DOUBAN_DOMAIN_URL_PATTERN})$`
);

const DOUBAN_PEOPLE_DETECT_REGEX =
  /(?<![\w-])(?:[\w-]+\.){0,6}douban\.com(?::\d{1,5})?\/people\//i;

const DOUBAN_AVATAR_DETECT_REGEX =
  /(?<![\w-])(?:[\w-]+\.){0,6}doubanio\.com(?::\d{1,5})?\/icon\//i;

const KNOWN_DOUBAN_IP_LOCATIONS = new Set([
  "北京",
  "天津",
  "上海",
  "重庆",
  "河北",
  "山西",
  "辽宁",
  "吉林",
  "黑龙江",
  "江苏",
  "浙江",
  "安徽",
  "福建",
  "江西",
  "山东",
  "河南",
  "湖北",
  "湖南",
  "广东",
  "海南",
  "四川",
  "贵州",
  "云南",
  "陕西",
  "甘肃",
  "青海",
  "台湾",
  "内蒙古",
  "广西",
  "西藏",
  "宁夏",
  "新疆",
  "香港",
  "澳门",
  "中国香港",
  "中国澳门",
  "中国台湾",
  "海外",
  "其他",
  "未知",
]);

const STRICT_COMMENT_TIME_PATTERN =
  "(?:未知时间|\\d{4}-\\d{2}-\\d{2}(?:[T ]\\d{2}:\\d{2}(?::\\d{2})?(?:\\.\\d+)?(?:Z|[+-]\\d{2}:\\d{2})?)?|\\d{4}/\\d{2}/\\d{2}(?: \\d{2}:\\d{2}(?::\\d{2})?)?)";

const COMMENT_HEADER_MASK_REGEX = new RegExp(
  `^>\\s*\\*\\*\\[(?:#\\d+|OP)\\]\\s+(?:OP|已注销用户|评论者 #\\d{3,})\\*\\*(?:\\s*·\\s*\`${STRICT_COMMENT_TIME_PATTERN}\`)?(?:\\s*·\\s*([^\\r\\n\\u2028\\u2029\`]*?))?\\s*·\\s*👍\\s*\\d+(?:\\s*·\\s*\`楼主赞过\`)?$`,
  "gm"
);

const COMMENT_HEADER_REGEX = /^>\s*\*\*\[(?:#\d+|OP)\]\s+(.+?)\*\*/gm;
const QUOTE_HEADER_REGEX = /^>\s*>\s*引用\s+\*\*(.+?)\*\*/gm;
const RAW_HTML_ATTR_REGEX = /(?:data-author-id|data-cid)\s*=/i;
const RAW_FRONTMATTER_AUTHOR_KEY_REGEX =
  /^\s*(?:author_id|author_name|author_url)\s*:/m;
const FRONTMATTER_AUTHOR_ALIAS_REGEX = /^author_alias\s*:\s*(.+)$/m;
const FRONTMATTER_EXTRACT_REGEX = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const CANONICAL_TOPIC_URL_PREFIX_REGEX =
  /^https?:\/\/(?:www\.|m\.)?douban\.com\/group\/topic\/\d+\/?/i;
const CANONICAL_CORPUS_FILE_REGEX =
  /^data\/corpus\/douban\/\d{4}-\d{2}\/db-\d+\.md$/;

export interface AnonymizedQuote {
  refCid?: string;
  authorAlias: string;
  text: string;
}

export interface AnonymizedComment {
  cid: string;
  authorAlias: string;
  isOp: boolean;
  isDeactivated: boolean;
  publishedAt: string;
  ipLocation?: string;
  likeCount: number;
  opLiked: boolean;
  text: string;
  quote?: AnonymizedQuote;
  mediaRefs: string[];
  bucket: CommentBucket;
}

export type PrivacyLeakKind =
  | "douban_people_url"
  | "douban_avatar_url"
  | "unmasked_header_alias"
  | "unmasked_quote_alias"
  | "raw_html_attribute"
  | "raw_nickname"
  | "raw_user_id";

export interface PrivacyLeak {
  location: string;
  kind: PrivacyLeakKind;
  detail: string;
}

export interface DeduplicatedComments {
  popular: RawComment[];
  op_replies: RawComment[];
  high_like: RawComment[];
}

export interface AnonymizedBuckets {
  popular: AnonymizedComment[];
  op_replies: AnonymizedComment[];
  high_like: AnonymizedComment[];
}

export interface TopicAnonymizer {
  resolveAuthor(author: RawAuthor): string;
  resolveQuoteAuthor(quote: RawCommentQuote): string;
  sanitizeText(text: string): string;
  sanitizeUrl(url: string): string;
  sanitizeTopicTitle(title: string): string;
  sanitizeIpLocation(ipLocation: string): string;
  anonymizeBodyBlocks(blocks: RawBodyBlock[]): RawBodyBlock[];
  anonymizeComment(comment: RawComment): AnonymizedComment;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function isDeactivatedName(name: string | undefined): boolean {
  if (name === undefined) {
    return false;
  }
  return DEACTIVATED_NAMES.has(name.trim());
}

export function isDeactivatedAuthor(author: RawAuthor): boolean {
  return author.is_deactivated === true || isDeactivatedName(author.name);
}

export function isDeactivatedQuote(quote: RawCommentQuote): boolean {
  return quote.is_deactivated === true || isDeactivatedName(quote.author_name);
}

function formatCommenterAlias(index: number): string {
  return `评论者 #${String(index).padStart(3, "0")}`;
}

function isYearLikeFourDigits(value: string): boolean {
  if (!/^\d{4}$/.test(value)) {
    return false;
  }
  const num = Number(value);
  return num >= 1900 && num <= 2100;
}

function shouldScrubUserId(
  id: string,
  topicId: string,
  groupId: string,
  groupName = ""
): boolean {
  const trimmed = id.trim();
  if (trimmed.length < 4) {
    return false;
  }
  if (trimmed === topicId || trimmed === groupId) {
    return false;
  }
  if (isYearLikeFourDigits(trimmed)) {
    return false;
  }
  if (groupName !== "" && buildSingleBoundaryRegex(trimmed).test(groupName)) {
    return false;
  }
  return true;
}

function safeDecodeUriSegments(input: string): string {
  if (!input.includes("%")) {
    return input;
  }
  const decodeOnce = (str: string): string =>
    str.replace(/(?:%[0-9A-Fa-f]{2})+/g, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq.replace(/%[0-7][0-9A-Fa-f]/g, (asciiHex) =>
          String.fromCharCode(Number.parseInt(asciiHex.slice(1), 16))
        );
      }
    });

  let current = input;
  for (let pass = 0; pass < 3; pass++) {
    const next = decodeOnce(current);
    if (next === current) {
      break;
    }
    current = next;
  }
  return current;
}

function safeEncodeUriComponent(value: string): string | undefined {
  try {
    return encodeURIComponent(value);
  } catch {
    return undefined;
  }
}

const PROTECTED_PROSE_NICKNAMES = new Set([
  "许飞",
  "厉娜",
  "飞飞",
  "老飞",
  "牢飞",
  "老雪",
  "小雪",
  "老娜",
  "娜娜",
  "飞雪",
  "飞学",
  "后会友期",
  "天娱",
  "天鱼",
  "艾梦萌",
  "UFO",
  "飞碟",
  "救命",
  "哈哈",
  "哈哈哈",
  "呜呜",
  "谢谢",
  "姐妹",
  "老师",
  "组长",
]);

function isBareNicknameScrubEligible(trimmed: string): boolean {
  if (Array.from(trimmed).length < 2) {
    return false;
  }
  if (/^\d{1,3}$/.test(trimmed)) {
    return false;
  }
  if (/^[\p{P}\p{S}\s]+$/u.test(trimmed)) {
    return false;
  }
  if (
    PROTECTED_PROSE_NICKNAMES.has(trimmed) ||
    PROTECTED_PROSE_NICKNAMES.has(trimmed.toUpperCase())
  ) {
    return false;
  }
  return true;
}

function buildBareNicknamePattern(rawName: string): string {
  const escaped = escapeRegExp(rawName);
  const leading = /^[A-Za-z0-9_]/.test(rawName) ? "(?<![A-Za-z0-9_])" : "";
  const trailing = /[A-Za-z0-9_]$/.test(rawName) ? "(?![A-Za-z0-9_])" : "";
  return `${leading}${escaped}${trailing}`;
}

function shouldScrubNickname(
  name: string,
  topicTitle: string,
  groupName: string
): boolean {
  const trimmed = name.trim();
  if (trimmed.length === 0) {
    return false;
  }
  if (SYSTEM_LABELS.has(trimmed) || CANONICAL_ALIAS_REGEX.test(trimmed)) {
    return false;
  }
  if (topicTitle.includes(trimmed) || groupName.includes(trimmed)) {
    return false;
  }
  return true;
}

function buildBoundaryRegex(token: string): RegExp {
  return new RegExp(
    `(?<![A-Za-z0-9_])${escapeRegExp(token)}(?![A-Za-z0-9_])`,
    "g"
  );
}

function buildSingleBoundaryRegex(token: string): RegExp {
  return new RegExp(
    `(?<![A-Za-z0-9_])${escapeRegExp(token)}(?![A-Za-z0-9_])`
  );
}

export function createTopicAnonymizer(
  bundle: RawDoubanTopicBundle,
  deduplicated?: DeduplicatedComments
): TopicAnonymizer {
  const opId = bundle.topic.author.id.trim();
  const opName = bundle.topic.author.name.trim();
  const opDeactivated = isDeactivatedAuthor(bundle.topic.author);
  const topicId = bundle.topic.id.trim();
  const groupId = bundle.group.id.trim();
  const topicTitle = bundle.topic.title;
  const groupName = bundle.group.name;

  const idToAlias = new Map<string, string>();
  const quoteNameToAlias = new Map<string, string>();
  const cidToAlias = new Map<string, string>();
  const quoteAliasCache = new WeakMap<RawCommentQuote, string>();
  const commentsByCid = new Map<string, RawComment>();
  const commenterNameToId = new Map<string, string>();

  const nameToAlias = new Map<string, string>();
  const nonOpIdsToAlias = new Map<string, string>();
  const opNames = new Set<string>();

  let nextCommenterIndex = 1;
  let registryVersion = 0;

  function allocateCommenterAlias(): string {
    const alias = formatCommenterAlias(nextCommenterIndex);
    nextCommenterIndex += 1;
    return alias;
  }

  function isOpDisplayName(trimmedName: string): boolean {
    return !opDeactivated && opName !== "" && trimmedName === opName;
  }

  function recordAuthorIdentity(author: RawAuthor, alias: string): void {
    const trimmedName = author.name.trim();
    const trimmedId = author.id.trim();

    if (alias === "OP") {
      if (trimmedName && shouldScrubNickname(trimmedName, topicTitle, groupName)) {
        if (!opNames.has(trimmedName)) {
          opNames.add(trimmedName);
          registryVersion += 1;
        }
      }
      return;
    }

    if (alias === "已注销用户") {
      if (
        trimmedName &&
        !isDeactivatedName(trimmedName) &&
        shouldScrubNickname(trimmedName, topicTitle, groupName) &&
        !isOpDisplayName(trimmedName)
      ) {
        if (!nameToAlias.has(trimmedName)) {
          nameToAlias.set(trimmedName, alias);
          registryVersion += 1;
        }
      }
      if (trimmedId && shouldScrubUserId(trimmedId, topicId, groupId, groupName)) {
        if (!nonOpIdsToAlias.has(trimmedId)) {
          nonOpIdsToAlias.set(trimmedId, alias);
          registryVersion += 1;
        }
      }
      return;
    }

    if (
      trimmedName &&
      shouldScrubNickname(trimmedName, topicTitle, groupName) &&
      !isOpDisplayName(trimmedName)
    ) {
      if (!nameToAlias.has(trimmedName)) {
        nameToAlias.set(trimmedName, alias);
        registryVersion += 1;
      }
    }
    if (trimmedId && shouldScrubUserId(trimmedId, topicId, groupId, groupName)) {
      if (!nonOpIdsToAlias.has(trimmedId)) {
        nonOpIdsToAlias.set(trimmedId, alias);
        registryVersion += 1;
      }
    }
  }

  function recordQuoteIdentity(quote: RawCommentQuote, alias: string): void {
    const trimmedName = quote.author_name?.trim() ?? "";
    const trimmedId = quote.author_id?.trim() ?? "";

    if (alias === "OP") {
      if (trimmedName && shouldScrubNickname(trimmedName, topicTitle, groupName)) {
        if (!opNames.has(trimmedName)) {
          opNames.add(trimmedName);
          registryVersion += 1;
        }
      }
      return;
    }

    if (alias === "已注销用户") {
      if (
        trimmedName &&
        !isDeactivatedName(trimmedName) &&
        shouldScrubNickname(trimmedName, topicTitle, groupName) &&
        !isOpDisplayName(trimmedName)
      ) {
        if (!nameToAlias.has(trimmedName)) {
          nameToAlias.set(trimmedName, alias);
          registryVersion += 1;
        }
      }
      if (trimmedId && shouldScrubUserId(trimmedId, topicId, groupId, groupName)) {
        if (!nonOpIdsToAlias.has(trimmedId)) {
          nonOpIdsToAlias.set(trimmedId, alias);
          registryVersion += 1;
        }
      }
      return;
    }

    if (
      trimmedName &&
      shouldScrubNickname(trimmedName, topicTitle, groupName) &&
      !isOpDisplayName(trimmedName)
    ) {
      if (!nameToAlias.has(trimmedName)) {
        nameToAlias.set(trimmedName, alias);
        registryVersion += 1;
      }
    }
    if (trimmedId && shouldScrubUserId(trimmedId, topicId, groupId, groupName)) {
      if (!nonOpIdsToAlias.has(trimmedId)) {
        nonOpIdsToAlias.set(trimmedId, alias);
        registryVersion += 1;
      }
    }
  }

  function resolveAuthor(author: RawAuthor): string {
    // 1. Deactivated MUST be checked BEFORE OP and BEFORE Map lookup
    if (isDeactivatedAuthor(author)) {
      recordAuthorIdentity(author, "已注销用户");
      return "已注销用户";
    }

    const rawId = author.id.trim();

    // 2. OP check: never match "" === "" as OP
    const isOpMatch =
      !opDeactivated &&
      ((opId !== "" && rawId === opId) || author.is_op === true);
    if (isOpMatch) {
      recordAuthorIdentity(author, "OP");
      return "OP";
    }

    // 3. Non-empty rawId uses deterministic per-topic Map
    if (rawId !== "") {
      let alias = idToAlias.get(rawId);
      if (alias === undefined) {
        alias = allocateCommenterAlias();
        idToAlias.set(rawId, alias);
      }
      recordAuthorIdentity(author, alias);
      return alias;
    }

    // 4. Empty rawId (non-deactivated, non-OP) NEVER stored in idToAlias
    const alias = allocateCommenterAlias();
    recordAuthorIdentity(author, alias);
    return alias;
  }

  function resolveCommentAuthorCached(comment: RawComment): string {
    const cached = cidToAlias.get(comment.cid);
    if (cached !== undefined) {
      return cached;
    }
    const alias = resolveAuthor(comment.author);
    cidToAlias.set(comment.cid, alias);
    return alias;
  }

  function resolveQuoteAuthor(quote: RawCommentQuote): string {
    const cached = quoteAliasCache.get(quote);
    if (cached !== undefined) {
      return cached;
    }

    // 1. Deactivated MUST be checked FIRST
    if (isDeactivatedQuote(quote)) {
      recordQuoteIdentity(quote, "已注销用户");
      quoteAliasCache.set(quote, "已注销用户");
      return "已注销用户";
    }

    const qId = quote.author_id?.trim() ?? "";

    // 2. Non-empty quote.author_id
    if (qId !== "") {
      if (!opDeactivated && opId !== "" && qId === opId) {
        recordQuoteIdentity(quote, "OP");
        quoteAliasCache.set(quote, "OP");
        return "OP";
      }
      let alias = idToAlias.get(qId);
      if (alias === undefined) {
        alias = allocateCommenterAlias();
        idToAlias.set(qId, alias);
      }
      recordQuoteIdentity(quote, alias);
      quoteAliasCache.set(quote, alias);
      return alias;
    }

    // 3. Missing/empty author_id: check ref_cid in commentsByCid first
    const refCid = quote.ref_cid?.trim() ?? "";
    if (refCid !== "") {
      const referenced = commentsByCid.get(refCid);
      if (referenced !== undefined) {
        const alias = resolveCommentAuthorCached(referenced);
        recordQuoteIdentity(quote, alias);
        quoteAliasCache.set(quote, alias);
        return alias;
      }
    }

    // 4. Else if quote.author_name is non-empty:
    //    4a. Check OP first (never insert opName into nameToAlias or quoteNameToAlias)
    //    4b. Check existing known commenter in nameToAlias (or commenterNameToId)
    //    4c. Otherwise lookup/allocate in quoteNameToAlias
    const qName = quote.author_name?.trim() ?? "";
    if (qName !== "") {
      if (isOpDisplayName(qName)) {
        recordQuoteIdentity(quote, "OP");
        quoteAliasCache.set(quote, "OP");
        return "OP";
      }

      const existingCommenterAlias = nameToAlias.get(qName);
      if (existingCommenterAlias !== undefined) {
        quoteAliasCache.set(quote, existingCommenterAlias);
        return existingCommenterAlias;
      }

      const knownCommenterId = commenterNameToId.get(qName);
      if (knownCommenterId !== undefined) {
        let alias = idToAlias.get(knownCommenterId);
        if (alias === undefined) {
          alias = allocateCommenterAlias();
          idToAlias.set(knownCommenterId, alias);
        }
        if (shouldScrubNickname(qName, topicTitle, groupName)) {
          if (!nameToAlias.has(qName)) {
            nameToAlias.set(qName, alias);
            registryVersion += 1;
          }
        }
        if (shouldScrubUserId(knownCommenterId, topicId, groupId, groupName)) {
          if (!nonOpIdsToAlias.has(knownCommenterId)) {
            nonOpIdsToAlias.set(knownCommenterId, alias);
            registryVersion += 1;
          }
        }
        quoteAliasCache.set(quote, alias);
        return alias;
      }

      let alias = quoteNameToAlias.get(qName);
      if (alias === undefined) {
        alias = allocateCommenterAlias();
        quoteNameToAlias.set(qName, alias);
      }
      recordQuoteIdentity(quote, alias);
      quoteAliasCache.set(quote, alias);
      return alias;
    }

    // 5. Completely anonymous quote: assign sequential commenter alias (cached in WeakMap)
    const anonymousAlias = allocateCommenterAlias();
    quoteAliasCache.set(quote, anonymousAlias);
    return anonymousAlias;
  }

  // Record OP name if eligible for text scrubbing (including deactivated OP carrying non-deactivated name)
  if (
    opName &&
    !isDeactivatedName(opName) &&
    shouldScrubNickname(opName, topicTitle, groupName)
  ) {
    opNames.add(opName);
    registryVersion += 1;
  }

  // Pre-register all comments in deterministic bucket order:
  // popular -> op_replies -> high_like
  const orderedSource: DeduplicatedComments = deduplicated ?? bundle.comments;
  const allOrdered = [
    ...orderedSource.popular,
    ...orderedSource.op_replies,
    ...orderedSource.high_like,
  ];
  for (const comment of allOrdered) {
    commentsByCid.set(comment.cid, comment);
    if (!isDeactivatedAuthor(comment.author)) {
      const cId = comment.author.id.trim();
      const cName = comment.author.name.trim();
      const isOpComment =
        !opDeactivated &&
        ((opId !== "" && cId === opId) || comment.author.is_op === true);
      if (
        !isOpComment &&
        cId !== "" &&
        cName !== "" &&
        !isOpDisplayName(cName) &&
        !commenterNameToId.has(cName)
      ) {
        commenterNameToId.set(cName, cId);
      }
    }
  }
  for (const comment of allOrdered) {
    resolveCommentAuthorCached(comment);
    if (comment.quote !== undefined) {
      resolveQuoteAuthor(comment.quote);
    }
  }

  function sanitizeUrl(url: string): string {
    const trimmed = url.trim();
    const decoded = safeDecodeUriSegments(trimmed);
    const decodedPlus = safeDecodeUriSegments(trimmed.replace(/\+/g, " "));
    const trimmedLower = trimmed.toLowerCase();

    if (
      DOUBAN_PEOPLE_DETECT_REGEX.test(trimmed) ||
      DOUBAN_PEOPLE_DETECT_REGEX.test(decoded) ||
      DOUBAN_AVATAR_DETECT_REGEX.test(trimmed) ||
      DOUBAN_AVATAR_DETECT_REGEX.test(decoded)
    ) {
      return "[已脱敏链接]";
    }

    const matchesName = (rawName: string): boolean => {
      if (rawName.length < 2) {
        return false;
      }
      if (
        trimmed.includes(rawName) ||
        decoded.includes(rawName) ||
        decodedPlus.includes(rawName)
      ) {
        return true;
      }
      const encoded = safeEncodeUriComponent(rawName);
      if (encoded !== undefined && trimmedLower.includes(encoded.toLowerCase())) {
        return true;
      }
      return false;
    };

    for (const rawName of nameToAlias.keys()) {
      if (matchesName(rawName)) {
        return "[已脱敏链接]";
      }
    }
    for (const rawName of opNames) {
      if (matchesName(rawName)) {
        return "[已脱敏链接]";
      }
    }

    for (const rawId of nonOpIdsToAlias.keys()) {
      const idRegex = buildSingleBoundaryRegex(rawId);
      if (idRegex.test(trimmed) || idRegex.test(decoded)) {
        return "[已脱敏链接]";
      }
    }
    if (opId !== "" && shouldScrubUserId(opId, topicId, groupId, groupName)) {
      const opIdRegex = buildSingleBoundaryRegex(opId);
      if (opIdRegex.test(trimmed) || opIdRegex.test(decoded)) {
        return "[已脱敏链接]";
      }
    }

    return url;
  }

  function scrubMatchByIdentityMaps(
    match: string,
    mentionMap: Map<string, string>,
    bareMap: Map<string, string>,
    idMap: Map<string, string>
  ): string {
    if (match.startsWith("@")) {
      const mentionAlias = mentionMap.get(match);
      if (mentionAlias !== undefined) {
        return mentionAlias;
      }
    }
    const bareAlias = bareMap.get(match);
    if (bareAlias !== undefined) {
      return bareAlias;
    }
    const idAlias = idMap.get(match);
    if (idAlias !== undefined) {
      return idAlias;
    }
    return match;
  }

  function sanitizeTopicTitle(title: string): string {
    if (title === "") {
      return "";
    }

    const patternParts: string[] = [DOUBAN_DOMAIN_URL_PATTERN];
    const idPatternParts: string[] = [];
    const idSet = new Set<string>();

    const allIdKeys = Array.from(nonOpIdsToAlias.keys());
    if (opId !== "" && shouldScrubUserId(opId, topicId, groupId, groupName)) {
      allIdKeys.push(opId);
    }
    allIdKeys.sort((a, b) => b.length - a.length);

    for (const rawId of allIdKeys) {
      if (!idSet.has(rawId)) {
        idSet.add(rawId);
        const pat = `(?<![A-Za-z0-9_])${escapeRegExp(rawId)}(?![A-Za-z0-9_])`;
        patternParts.push(pat);
        idPatternParts.push(pat);
      }
    }

    const idOnlyRegex =
      idPatternParts.length > 0
        ? new RegExp(idPatternParts.join("|"), "g")
        : undefined;
    const titleRegex = new RegExp(patternParts.join("|"), "g");
    return title.replace(titleRegex, (match) => {
      if (DOUBAN_DOMAIN_URL_EXACT_REGEX.test(match)) {
        const decoded = safeDecodeUriSegments(match);
        if (DOUBAN_PEOPLE_DETECT_REGEX.test(decoded)) {
          return "[已脱敏主页链接]";
        }
        if (DOUBAN_AVATAR_DETECT_REGEX.test(decoded)) {
          return "[已脱敏头像]";
        }
        return idOnlyRegex !== undefined
          ? match.replace(idOnlyRegex, "[已脱敏ID]")
          : match;
      }
      if (idSet.has(match)) {
        return "[已脱敏ID]";
      }
      return match;
    });
  }

  let compiledVersion = -1;
  let cachedMasterRegex: RegExp | undefined;
  let cachedIdentityRegex: RegExp | undefined;
  let cachedMentionMap = new Map<string, string>();
  let cachedBareMap = new Map<string, string>();
  let cachedIdMap = new Map<string, string>();

  function getSinglePassSanitizer(): {
    masterRegex: RegExp;
    identityRegex: RegExp | undefined;
    mentionMap: Map<string, string>;
    bareMap: Map<string, string>;
    idMap: Map<string, string>;
  } {
    if (compiledVersion === registryVersion && cachedMasterRegex !== undefined) {
      return {
        masterRegex: cachedMasterRegex,
        identityRegex: cachedIdentityRegex,
        mentionMap: cachedMentionMap,
        bareMap: cachedBareMap,
        idMap: cachedIdMap,
      };
    }

    const mentionMap = new Map<string, string>();
    const bareMap = new Map<string, string>();
    const idMap = new Map<string, string>();

    const allNameEntries: Array<[string, string]> = [
      ...Array.from(opNames).map((n): [string, string] => [n, "OP"]),
      ...Array.from(nameToAlias.entries()),
    ].sort((a, b) => b[0].length - a[0].length);

    const identityParts: string[] = [];

    // 1. @mentions longest-first (includes 1-char names)
    for (const [rawName, alias] of allNameEntries) {
      const token = `@${rawName}`;
      if (!mentionMap.has(token)) {
        mentionMap.set(token, alias);
        identityParts.push(escapeRegExp(token));
      }
    }

    // 2. Bare nicknames (eligible non-numeric/non-protected names, longest-first)
    for (const [rawName, alias] of allNameEntries) {
      if (!isBareNicknameScrubEligible(rawName)) {
        continue;
      }
      if (!bareMap.has(rawName)) {
        bareMap.set(rawName, alias);
        identityParts.push(buildBareNicknamePattern(rawName));
      }
    }

    // 3. Bounded user IDs (longest-first)
    const allIdEntries: Array<[string, string]> = [
      ...Array.from(nonOpIdsToAlias.entries()),
    ];
    if (opId !== "" && shouldScrubUserId(opId, topicId, groupId, groupName)) {
      allIdEntries.push([opId, "[已脱敏ID]"]);
    }
    allIdEntries.sort((a, b) => b[0].length - a[0].length);

    for (const [rawId, alias] of allIdEntries) {
      if (!idMap.has(rawId)) {
        idMap.set(rawId, alias);
        identityParts.push(
          `(?<![A-Za-z0-9_])${escapeRegExp(rawId)}(?![A-Za-z0-9_])`
        );
      }
    }

    cachedIdentityRegex =
      identityParts.length > 0
        ? new RegExp(identityParts.join("|"), "g")
        : undefined;
    cachedMasterRegex = new RegExp(
      [DOUBAN_DOMAIN_URL_PATTERN, ...identityParts].join("|"),
      "g"
    );
    cachedMentionMap = mentionMap;
    cachedBareMap = bareMap;
    cachedIdMap = idMap;
    compiledVersion = registryVersion;

    return {
      masterRegex: cachedMasterRegex,
      identityRegex: cachedIdentityRegex,
      mentionMap: cachedMentionMap,
      bareMap: cachedBareMap,
      idMap: cachedIdMap,
    };
  }

  function sanitizeText(text: string): string {
    if (text === "") {
      return "";
    }

    const { masterRegex, identityRegex, mentionMap, bareMap, idMap } =
      getSinglePassSanitizer();
    return text.replace(masterRegex, (match) => {
      if (DOUBAN_DOMAIN_URL_EXACT_REGEX.test(match)) {
        const decoded = safeDecodeUriSegments(match);
        if (DOUBAN_PEOPLE_DETECT_REGEX.test(decoded)) {
          return "[已脱敏主页链接]";
        }
        if (DOUBAN_AVATAR_DETECT_REGEX.test(decoded)) {
          return "[已脱敏头像]";
        }
        if (identityRegex !== undefined) {
          return match.replace(identityRegex, (subMatch) =>
            scrubMatchByIdentityMaps(subMatch, mentionMap, bareMap, idMap)
          );
        }
        return match;
      }
      return scrubMatchByIdentityMaps(match, mentionMap, bareMap, idMap);
    });
  }

  function sanitizeIpLocation(ipLocation: string): string {
    const singleLine = ipLocation.replace(/[\r\n\u2028\u2029`]+/g, " ").trim();
    if (singleLine === "") {
      return "";
    }
    if (KNOWN_DOUBAN_IP_LOCATIONS.has(singleLine)) {
      return singleLine;
    }
    return sanitizeText(singleLine)
      .replace(/[\r\n\u2028\u2029`]+/g, " ")
      .trim();
  }

  function anonymizeBodyBlocks(blocks: RawBodyBlock[]): RawBodyBlock[] {
    return blocks.map((block) => {
      if (block.type === "paragraph") {
        return {
          type: "paragraph",
          text: sanitizeText(block.text),
        };
      }
      if (block.type === "image") {
        return {
          type: "image",
          media_ref: block.media_ref,
          ...(block.alt !== undefined ? { alt: sanitizeText(block.alt) } : {}),
        };
      }
      return {
        type: "link_card",
        title: sanitizeText(block.title),
        url: sanitizeUrl(block.url),
        ...(block.desc !== undefined ? { desc: sanitizeText(block.desc) } : {}),
        ...(block.source !== undefined
          ? { source: sanitizeText(block.source) }
          : {}),
      };
    });
  }

  function anonymizeComment(comment: RawComment): AnonymizedComment {
    const authorAlias = resolveCommentAuthorCached(comment);
    const isDeactivated = authorAlias === "已注销用户";
    const isOp = authorAlias === "OP";

    const quote: AnonymizedQuote | undefined =
      comment.quote !== undefined
        ? {
            ...(comment.quote.ref_cid !== undefined
              ? { refCid: comment.quote.ref_cid }
              : {}),
            authorAlias: resolveQuoteAuthor(comment.quote),
            text: sanitizeText(comment.quote.text),
          }
        : undefined;

    const sanitizedPublishedAt = sanitizeText(comment.published_at)
      .replace(/[\r\n\u2028\u2029`]+/g, " ")
      .trim();
    const sanitizedIpLocation =
      comment.ip_location !== undefined
        ? sanitizeIpLocation(comment.ip_location)
        : undefined;

    return {
      cid: comment.cid,
      authorAlias,
      isOp,
      isDeactivated,
      publishedAt: sanitizedPublishedAt,
      ...(sanitizedIpLocation !== undefined && sanitizedIpLocation !== ""
        ? { ipLocation: sanitizedIpLocation }
        : {}),
      likeCount: comment.like_count,
      opLiked: comment.op_liked,
      text: sanitizeText(comment.text),
      ...(quote !== undefined ? { quote } : {}),
      mediaRefs: [...comment.media_refs],
      bucket: comment.bucket,
    };
  }

  return {
    resolveAuthor,
    resolveQuoteAuthor,
    sanitizeText,
    sanitizeUrl,
    sanitizeTopicTitle,
    sanitizeIpLocation,
    anonymizeBodyBlocks,
    anonymizeComment,
  };
}

export function scanMarkdownPrivacyLeaks(markdown: string): PrivacyLeak[] {
  const leaks: PrivacyLeak[] = [];
  const decodedMarkdown = safeDecodeUriSegments(markdown);

  if (
    DOUBAN_PEOPLE_DETECT_REGEX.test(markdown) ||
    DOUBAN_PEOPLE_DETECT_REGEX.test(decodedMarkdown)
  ) {
    leaks.push({
      location: "markdown",
      kind: "douban_people_url",
      detail: "Detected forbidden douban.com/people/ link in markdown",
    });
  }

  if (
    DOUBAN_AVATAR_DETECT_REGEX.test(markdown) ||
    DOUBAN_AVATAR_DETECT_REGEX.test(decodedMarkdown)
  ) {
    leaks.push({
      location: "markdown",
      kind: "douban_avatar_url",
      detail: "Detected forbidden doubanio.com/icon/ avatar URL in markdown",
    });
  }

  for (const match of markdown.matchAll(COMMENT_HEADER_REGEX)) {
    const label = match[1]?.trim() ?? "";
    if (!CANONICAL_ALIAS_REGEX.test(label)) {
      leaks.push({
        location: "comment_header",
        kind: "unmasked_header_alias",
        detail: `Non-canonical comment header alias: "${label}"`,
      });
    }
  }

  for (const match of markdown.matchAll(QUOTE_HEADER_REGEX)) {
    const label = match[1]?.trim() ?? "";
    if (!CANONICAL_ALIAS_REGEX.test(label)) {
      leaks.push({
        location: "quote_header",
        kind: "unmasked_quote_alias",
        detail: `Non-canonical quote author alias: "${label}"`,
      });
    }
  }

  const fmMatch = markdown.match(FRONTMATTER_EXTRACT_REGEX);
  const bodyMarkdown = fmMatch ? markdown.slice(fmMatch[0].length) : markdown;

  if (
    RAW_HTML_ATTR_REGEX.test(bodyMarkdown) ||
    (fmMatch?.[1] !== undefined &&
      RAW_FRONTMATTER_AUTHOR_KEY_REGEX.test(fmMatch[1]))
  ) {
    leaks.push({
      location: "markdown",
      kind: "raw_html_attribute",
      detail: "Detected raw author attribute or disallowed frontmatter author key",
    });
  }

  if (fmMatch?.[1]) {
    const aliasMatch = fmMatch[1].match(FRONTMATTER_AUTHOR_ALIAS_REGEX);
    if (aliasMatch?.[1]) {
      const rawVal = aliasMatch[1].trim().replace(/^["']|["']$/g, "");
      if (rawVal !== "OP") {
        leaks.push({
          location: "frontmatter.author_alias",
          kind: "unmasked_header_alias",
          detail: `Frontmatter author_alias must be "OP", found "${rawVal}"`,
        });
      }
    }
  }

  return leaks;
}

export function scanIndexPrivacyLeaks(rawJsonText: string): PrivacyLeak[] {
  const leaks: PrivacyLeak[] = [];
  const decodedJson = safeDecodeUriSegments(rawJsonText);

  if (
    DOUBAN_PEOPLE_DETECT_REGEX.test(rawJsonText) ||
    DOUBAN_PEOPLE_DETECT_REGEX.test(decodedJson)
  ) {
    leaks.push({
      location: "index.json",
      kind: "douban_people_url",
      detail: "Detected forbidden douban.com/people/ link in index.json",
    });
  }

  if (
    DOUBAN_AVATAR_DETECT_REGEX.test(rawJsonText) ||
    DOUBAN_AVATAR_DETECT_REGEX.test(decodedJson)
  ) {
    leaks.push({
      location: "index.json",
      kind: "douban_avatar_url",
      detail: "Detected forbidden doubanio.com/icon/ avatar URL in index.json",
    });
  }

  return leaks;
}

const KNOWN_FRONTMATTER_SAFE_KEYS = new Set([
  "id",
  "doc_code",
  "title",
  "platform",
  "source_group",
  "source_url",
  "published_at",
  "updated_at",
  "archived_at",
  "status",
  "ip_location",
  "author_alias",
  "category",
  "tags",
  "comment_strategy",
  "metrics",
  "media_hashes",
  "summary",
]);

const KNOWN_INDEX_ENTRY_SAFE_KEYS = new Set([
  "doc_code",
  "file",
  "source_url",
  "title",
  "status",
  "first_archived_at",
  "last_archived_at",
  "capture_count",
]);

function extractFrontmatterScanText(
  fmYaml: string,
  includeIpLocation: boolean
): string {
  try {
    const parsed = parseYaml(fmYaml) as unknown;
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed)
    ) {
      const record = parsed as Record<string, unknown>;
      const parts: string[] = [];

      if (typeof record["title"] === "string") {
        parts.push(record["title"]);
      }
      if (typeof record["ip_location"] === "string") {
        const trimmedIp = record["ip_location"].trim();
        if (includeIpLocation || !KNOWN_DOUBAN_IP_LOCATIONS.has(trimmedIp)) {
          parts.push(record["ip_location"]);
        }
      }
      if (typeof record["summary"] === "string") {
        parts.push(record["summary"]);
      }
      if (typeof record["source_url"] === "string") {
        const rest = record["source_url"].replace(
          CANONICAL_TOPIC_URL_PREFIX_REGEX,
          ""
        );
        if (rest) {
          parts.push(rest);
        }
      }

      const sg = record["source_group"];
      if (sg !== null && typeof sg === "object" && !Array.isArray(sg)) {
        const sgRecord = sg as Record<string, unknown>;
        if (typeof sgRecord["name"] === "string") {
          parts.push(sgRecord["name"]);
        }
        for (const [k, v] of Object.entries(sgRecord)) {
          if (k !== "id" && k !== "name" && v !== undefined) {
            parts.push(typeof v === "string" ? v : JSON.stringify(v));
          }
        }
      }

      for (const [k, v] of Object.entries(record)) {
        if (!KNOWN_FRONTMATTER_SAFE_KEYS.has(k) && v !== undefined) {
          parts.push(typeof v === "string" ? v : JSON.stringify(v));
        }
      }

      return parts.join("\n");
    }
  } catch {
    // Fall back for malformed YAML in negative tests
  }

  let fallback = fmYaml;
  if (!includeIpLocation) {
    fallback = fallback.replace(/^ip_location\s*:.*$/gm, "");
  }
  return fallback
    .replace(/^[A-Za-z0-9_]+\s*:/gm, "")
    .replace(
      /"(?:douban|active|deleted|locked|removed|popular_and_op|OP|evidence|discourse|show_clip|pr_watch|uncategorized)"/g,
      ""
    );
}

function maskMarkdownForRawIdentityScan(
  markdown: string,
  options?: { includeIpLocation?: boolean }
): string {
  const includeIpLocation = options?.includeIpLocation ?? true;
  const fmMatch = markdown.match(FRONTMATTER_EXTRACT_REGEX);
  let fmScanText = "";
  let body = markdown;
  if (fmMatch && fmMatch[1] !== undefined) {
    fmScanText = extractFrontmatterScanText(fmMatch[1], includeIpLocation);
    body = markdown.slice(fmMatch[0].length);
  }

  const maskedBody = body
    // Static Markdown template headings & separators
    .replace(/^## 正文$/gm, "")
    .replace(/^---$/gm, "")
    .replace(/^## 精选评论归档$/gm, "")
    .replace(/^### 最赞回复$/gm, "")
    .replace(/^### 楼主回应（只看楼主）$/gm, "")
    .replace(/^### 其他高赞热评$/gm, "")
    .replace(/^（无正文内容）$/gm, "")
    .replace(/^暂无$/gm, "")
    // Canonical comment headers (strip known region ipLocation for raw_nickname scan; preserve for ID scan)
    .replace(COMMENT_HEADER_MASK_REGEX, (_m, ipLocation?: string) => {
      if (!ipLocation) {
        return "";
      }
      const trimmedIp = ipLocation.trim();
      if (includeIpLocation) {
        return trimmedIp;
      }
      return KNOWN_DOUBAN_IP_LOCATIONS.has(trimmedIp) ? "" : trimmedIp;
    })
    // Canonical quote header prefix (unmasked quote headers remain untouched)
    .replace(
      /^>\s*>\s*引用\s+\*\*(?:OP|已注销用户|评论者 #\d{3,})\*\*：/gm,
      "> > "
    )
    // Link card static prefix (keep title and URL intact)
    .replace(/^>\s*\*\*\[外链卡片\]\s*/gm, "> ")
    // Canonical media:// references & template image chrome
    .replace(/^>\s*!\[评论配图\]\(media:\/\/[a-f0-9]{12}\.[a-z0-9]+\)$/gm, "")
    .replace(/!\[原帖配图\]\(media:\/\/[a-f0-9]{12}\.[a-z0-9]+\)/g, "")
    .replace(/media:\/\/[a-f0-9]{12}\.[a-z0-9]+/g, "")
    .replace(/\[图片未本地归档：([^\[\]\r\n\u2028\u2029]*)\]/g, "$1")
    .replace(/\[图片未本地归档\]/g, "")
    .replace(/^>\s*\[评论图片未本地归档\]$/gm, "")
    // Canonical generated anonymization & redaction tokens
    .replace(/评论者 #\d{3,}/g, " ")
    .replace(/已注销用户/g, " ")
    .replace(/\[已脱敏主页链接\]/g, " ")
    .replace(/\[已脱敏头像\]/g, " ")
    .replace(/\[已脱敏ID\]/g, " ")
    .replace(/\[已脱敏链接\]/g, " ");

  return fmScanText ? `${fmScanText}\n${maskedBody}` : maskedBody;
}

function extractIndexEntryScanParts(entry: Record<string, unknown>): string[] {
  const parts: string[] = [];
  if (typeof entry["title"] === "string") {
    parts.push(entry["title"]);
  }
  if (typeof entry["source_url"] === "string") {
    const rest = entry["source_url"].replace(
      CANONICAL_TOPIC_URL_PREFIX_REGEX,
      ""
    );
    if (rest) {
      parts.push(rest);
    }
  }
  if (typeof entry["file"] === "string") {
    const rest = entry["file"].replace(CANONICAL_CORPUS_FILE_REGEX, "");
    if (rest) {
      parts.push(rest);
    }
  }
  for (const [k, v] of Object.entries(entry)) {
    if (!KNOWN_INDEX_ENTRY_SAFE_KEYS.has(k) && v !== undefined) {
      parts.push(typeof v === "string" ? v : JSON.stringify(v));
    }
  }
  return parts;
}

function maskIndexForRawIdentityScan(rawJsonText: string): string {
  try {
    const parsed = JSON.parse(rawJsonText) as unknown;
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed)
    ) {
      const record = parsed as Record<string, unknown>;
      const parts: string[] = [];
      const items = record["items"];
      if (items !== null && typeof items === "object" && !Array.isArray(items)) {
        for (const itemVal of Object.values(items as Record<string, unknown>)) {
          if (
            itemVal !== null &&
            typeof itemVal === "object" &&
            !Array.isArray(itemVal)
          ) {
            parts.push(
              ...extractIndexEntryScanParts(itemVal as Record<string, unknown>)
            );
          }
        }
        for (const [k, v] of Object.entries(record)) {
          if (
            k !== "schema_version" &&
            k !== "updated_at" &&
            k !== "items" &&
            v !== undefined
          ) {
            parts.push(typeof v === "string" ? v : JSON.stringify(v));
          }
        }
      } else {
        parts.push(...extractIndexEntryScanParts(record));
      }
      return parts.join("\n");
    }
  } catch {
    // Fall back to raw JSON text
  }
  return rawJsonText;
}

export function scanBundlePrivacyLeaks(
  markdown: string,
  bundle: RawDoubanTopicBundle,
  indexEntryText?: string
): PrivacyLeak[] {
  const leaks: PrivacyLeak[] = [...scanMarkdownPrivacyLeaks(markdown)];
  if (indexEntryText !== undefined) {
    leaks.push(...scanIndexPrivacyLeaks(indexEntryText));
  }

  const topicId = bundle.topic.id.trim();
  const groupId = bundle.group.id.trim();
  const topicTitle = bundle.topic.title;
  const groupName = bundle.group.name;
  const targetTexts: Array<{
    loc: string;
    rawText: string;
    maskedNicknameText: string;
    maskedIdText: string;
  }> = [
    {
      loc: "markdown",
      rawText: markdown,
      maskedNicknameText: maskMarkdownForRawIdentityScan(markdown, {
        includeIpLocation: false,
      }),
      maskedIdText: maskMarkdownForRawIdentityScan(markdown, {
        includeIpLocation: true,
      }),
    },
  ];
  if (indexEntryText !== undefined) {
    const maskedIndex = maskIndexForRawIdentityScan(indexEntryText);
    targetTexts.push({
      loc: "index.json",
      rawText: indexEntryText,
      maskedNicknameText: maskedIndex,
      maskedIdText: maskedIndex,
    });
  }

  const checkedNames = new Set<string>();
  const checkedIds = new Set<string>();
  const checkedUrls = new Set<string>();

  function collectAuthor(author: RawAuthor): void {
    const name = author.name.trim();
    const id = author.id.trim();
    const url = author.url?.trim() ?? "";

    if (
      isBareNicknameScrubEligible(name) &&
      !isDeactivatedName(name) &&
      shouldScrubNickname(name, topicTitle, groupName)
    ) {
      checkedNames.add(name);
    }
    if (shouldScrubUserId(id, topicId, groupId, groupName)) {
      checkedIds.add(id);
    }
    if (url !== "") {
      checkedUrls.add(url);
    }
  }

  collectAuthor(bundle.topic.author);

  const allComments = [
    ...bundle.comments.popular,
    ...bundle.comments.op_replies,
    ...bundle.comments.high_like,
  ];
  for (const comment of allComments) {
    collectAuthor(comment.author);
    if (comment.quote !== undefined) {
      const qName = comment.quote.author_name?.trim() ?? "";
      const qId = comment.quote.author_id?.trim() ?? "";
      if (
        isBareNicknameScrubEligible(qName) &&
        !isDeactivatedName(qName) &&
        shouldScrubNickname(qName, topicTitle, groupName)
      ) {
        checkedNames.add(qName);
      }
      if (shouldScrubUserId(qId, topicId, groupId, groupName)) {
        checkedIds.add(qId);
      }
    }
  }

  for (const { loc, rawText, maskedNicknameText, maskedIdText } of targetTexts) {
    for (const name of checkedNames) {
      const bareNameRegex = new RegExp(buildBareNicknamePattern(name));
      if (bareNameRegex.test(maskedNicknameText)) {
        leaks.push({
          location: loc,
          kind: "raw_nickname",
          detail: `Raw nickname "${name}" leaked in ${loc}`,
        });
      }
    }
    for (const id of checkedIds) {
      if (buildSingleBoundaryRegex(id).test(maskedIdText)) {
        leaks.push({
          location: loc,
          kind: "raw_user_id",
          detail: `Raw user ID "${id}" leaked in ${loc}`,
        });
      }
    }
    for (const url of checkedUrls) {
      if (rawText.includes(url)) {
        leaks.push({
          location: loc,
          kind: "douban_people_url",
          detail: `Raw author profile URL "${url}" leaked in ${loc}`,
        });
      }
    }
  }

  return leaks;
}

export function assertNoPrivacyLeaks(
  markdown: string,
  bundle: RawDoubanTopicBundle,
  indexEntryText?: string
): void {
  const leaks = scanBundlePrivacyLeaks(markdown, bundle, indexEntryText);
  if (leaks.length > 0) {
    const summary = leaks
      .map((l) => `[${l.kind}@${l.location}] ${l.detail}`)
      .join("; ");
    throw new Error(`Privacy leak detected: ${summary}`);
  }
}
