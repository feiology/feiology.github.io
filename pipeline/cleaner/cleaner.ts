import fs from "node:fs";
import path from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { normalizeMediaSourceKey } from "../shared/media-key.js";
import { resolvePipelinePaths, type PipelinePaths } from "../shared/paths.js";
import {
  CorpusFrontmatterSchema,
  ISO_DATETIME_REGEX,
  IsoDatetimeSchema,
  ManifestIndexSchema,
  MediaMapSchema,
  RawDoubanTopicBundleSchema,
} from "../shared/schemas.js";
import type {
  CorpusCategory,
  CorpusFrontmatter,
  ManifestIndex,
  ManifestIndexEntry,
  MediaMap,
  RawBodyBlock,
  RawComment,
  RawDoubanTopicBundle,
  RawMediaCandidate,
} from "../shared/types.js";
import {
  assertNoPrivacyLeaks,
  createTopicAnonymizer,
  type AnonymizedComment,
  type DeduplicatedComments,
} from "./anonymizer.js";

export interface CleanTopicResult {
  topicId: string;
  docCode: string;
  outputFile: string;
  archivedComments: number;
  bucketCounts: { popular: number; op: number; high_like: number };
  mediaHashes: string[];
}

const VALID_MEDIA_FILENAME_REGEX = /^[a-f0-9]{12}\.[a-z0-9]+$/;

function toPosixPath(p: string): string {
  return p.split(path.sep).join("/");
}

function formatDateInPlus08(date: Date): string {
  const shifted = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const day = String(shifted.getUTCDate()).padStart(2, "0");
  const hour = String(shifted.getUTCHours()).padStart(2, "0");
  const minute = String(shifted.getUTCMinutes()).padStart(2, "0");
  const second = String(shifted.getUTCSeconds()).padStart(2, "0");
  return `${year}-${month}-${day}T${hour}:${minute}:${second}+08:00`;
}

function isValidGregorianDate(
  year: number,
  month: number,
  day: number
): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const utc = new Date(Date.UTC(year, month - 1, day));
  return (
    utc.getUTCFullYear() === year &&
    utc.getUTCMonth() === month - 1 &&
    utc.getUTCDate() === day
  );
}

export function normalizeDoubanTimestampToIso08(
  input: string | undefined,
  fallbackIso?: string
): string | undefined {
  if (input === undefined) {
    return fallbackIso;
  }
  const trimmed = input.trim();
  if (trimmed === "") {
    return fallbackIso;
  }
  if (IsoDatetimeSchema.safeParse(trimmed).success) {
    return trimmed;
  }
  if (ISO_DATETIME_REGEX.test(trimmed)) {
    return fallbackIso;
  }

  const dtMatch = trimmed.match(
    /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?(\.\d+)?(Z|[+-]\d{2}:\d{2})?)?$/
  );
  if (dtMatch?.[1] && dtMatch[2] && dtMatch[3]) {
    const year = Number.parseInt(dtMatch[1], 10);
    const month = Number.parseInt(dtMatch[2], 10);
    const day = Number.parseInt(dtMatch[3], 10);
    if (!isValidGregorianDate(year, month, day)) {
      return fallbackIso;
    }

    const yyyy = dtMatch[1];
    const mm = dtMatch[2].padStart(2, "0");
    const dd = dtMatch[3].padStart(2, "0");
    const hh = (dtMatch[4] ?? "00").padStart(2, "0");
    const min = dtMatch[5] ?? "00";
    const sec = dtMatch[6] ?? "00";
    const frac = dtMatch[7] ?? "";
    const tz = dtMatch[8] ?? "+08:00";

    const candidate = `${yyyy}-${mm}-${dd}T${hh}:${min}:${sec}${frac}${tz}`;
    return IsoDatetimeSchema.safeParse(candidate).success
      ? candidate
      : fallbackIso;
  }

  const leadingDate = trimmed.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?!\d)/);
  if (leadingDate?.[1] && leadingDate[2] && leadingDate[3]) {
    const year = Number.parseInt(leadingDate[1], 10);
    const month = Number.parseInt(leadingDate[2], 10);
    const day = Number.parseInt(leadingDate[3], 10);
    if (!isValidGregorianDate(year, month, day)) {
      return fallbackIso;
    }
  }

  const parsed = new Date(trimmed);
  if (!Number.isNaN(parsed.getTime())) {
    const candidate = formatDateInPlus08(parsed);
    return IsoDatetimeSchema.safeParse(candidate).success
      ? candidate
      : fallbackIso;
  }

  return fallbackIso;
}

export function mapTabHint(tabHint?: string): CorpusCategory {
  if (!tabHint) {
    return "uncategorized";
  }
  const normalized = tabHint.trim();
  if (!normalized) {
    return "uncategorized";
  }

  if (
    normalized === "不得不看" ||
    normalized === "证据" ||
    normalized === "事件考据" ||
    normalized === "evidence"
  ) {
    return "evidence";
  }
  if (
    normalized === "飞学王道" ||
    normalized === "飞学话术" ||
    normalized === "话术" ||
    normalized === "讨论" ||
    normalized === "精华讨论" ||
    normalized === "discourse"
  ) {
    return "discourse";
  }
  if (
    normalized === "碟言碟语" ||
    normalized === "节目切片" ||
    normalized === "切片" ||
    normalized === "show_clip"
  ) {
    return "show_clip";
  }
  if (
    normalized === "场外舆情" ||
    normalized === "舆情" ||
    normalized === "公关" ||
    normalized === "pr_watch"
  ) {
    return "pr_watch";
  }
  return "uncategorized";
}

function resolveCategory(topic: RawDoubanTopicBundle["topic"]): CorpusCategory {
  if (topic.category_hint !== undefined) {
    return topic.category_hint;
  }
  return mapTabHint(topic.tab_hint);
}

function loadMediaLookup(mediaMapFile: string): Map<string, string> {
  const lookup = new Map<string, string>();
  if (!fs.existsSync(mediaMapFile)) {
    return lookup;
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(fs.readFileSync(mediaMapFile, "utf8"));
  } catch {
    return lookup;
  }

  const parsed = MediaMapSchema.safeParse(parsedJson);
  if (!parsed.success) {
    return lookup;
  }

  const mediaMap: MediaMap = parsed.data;
  for (const [assetKey, record] of Object.entries(mediaMap.assets)) {
    if (!VALID_MEDIA_FILENAME_REGEX.test(assetKey)) {
      continue;
    }
    for (const sourceKey of record.source_keys) {
      lookup.set(sourceKey, assetKey);
      const normalized = normalizeMediaSourceKey(sourceKey);
      if (normalized) {
        lookup.set(normalized, assetKey);
      }
    }
  }
  return lookup;
}

function createMediaResolver(
  candidates: RawMediaCandidate[],
  mediaLookup: Map<string, string>
): {
  resolveRef: (mediaRef: string) => string | undefined;
  getUsedMediaHashes: () => string[];
} {
  const candidatesById = new Map<string, RawMediaCandidate>();
  for (const candidate of candidates) {
    candidatesById.set(candidate.media_id, candidate);
  }

  const usedSet = new Set<string>();
  const usedOrder: string[] = [];

  function recordUsed(filename: string): void {
    if (!usedSet.has(filename)) {
      usedSet.add(filename);
      usedOrder.push(filename);
    }
  }

  function resolveRef(mediaRef: string): string | undefined {
    const candidate = candidatesById.get(mediaRef);
    if (candidate === undefined) {
      return undefined;
    }

    const keysToTry: string[] = [];
    if (candidate.source_key) {
      keysToTry.push(candidate.source_key);
      const norm = normalizeMediaSourceKey(candidate.source_key);
      if (norm) keysToTry.push(norm);
    }
    const normUrl = normalizeMediaSourceKey(candidate.url);
    if (normUrl) keysToTry.push(normUrl);
    keysToTry.push(candidate.url);

    if (candidate.fallback_url) {
      const normFallback = normalizeMediaSourceKey(candidate.fallback_url);
      if (normFallback) keysToTry.push(normFallback);
      keysToTry.push(candidate.fallback_url);
    }

    for (const key of keysToTry) {
      const hit = mediaLookup.get(key);
      if (hit !== undefined && VALID_MEDIA_FILENAME_REGEX.test(hit)) {
        recordUsed(hit);
        return hit;
      }
    }

    return undefined;
  }

  return {
    resolveRef,
    getUsedMediaHashes: () => [...usedOrder],
  };
}

function deduplicateComments(
  comments: RawDoubanTopicBundle["comments"]
): DeduplicatedComments {
  const seenCids = new Set<string>();

  function filterBucket(list: RawComment[]): RawComment[] {
    const kept: RawComment[] = [];
    for (const item of list) {
      if (seenCids.has(item.cid)) {
        continue;
      }
      seenCids.add(item.cid);
      kept.push(item);
    }
    return kept;
  }

  return {
    popular: filterBucket(comments.popular),
    op_replies: filterBucket(comments.op_replies),
    high_like: filterBucket(comments.high_like),
  };
}

const LINE_TERMINATOR_SPLIT_REGEX = /\r\n|\r|\n|\u2028|\u2029/;

function escapeUserHtmlAttrLikeText(text: string): string {
  return text.replace(/(data-(?:author-id|cid))(\s*=)/gi, "$1\\$2");
}

function escapeHeaderLikeUserLine(line: string, willBeQuoted: boolean): string {
  const safeLine = escapeUserHtmlAttrLikeText(line);
  if (willBeQuoted) {
    if (/^\s*\*\*\[(?:#\d+|OP)\]\s+.+?\*\*/.test(safeLine)) {
      return safeLine.replace("**[", "**\\[");
    }
    if (/^\s*>\s*引用\s+\*\*.+?\*\*/.test(safeLine)) {
      return safeLine.replace(/^(\s*)>/, "$1\\>");
    }
    return safeLine;
  }

  if (/^>\s*\*\*\[(?:#\d+|OP)\]\s+.+?\*\*/.test(safeLine)) {
    return safeLine.replace("**[", "**\\[");
  }
  if (/^>\s*>\s*引用\s+\*\*.+?\*\*/.test(safeLine)) {
    return safeLine.replace(/^(>\s*)>/, "$1\\>");
  }
  return safeLine;
}

function renderBodyBlocks(
  blocks: RawBodyBlock[],
  resolveRef: (mediaRef: string) => string | undefined
): string {
  const parts: string[] = [];

  for (const block of blocks) {
    if (block.type === "paragraph") {
      const text = block.text.trim();
      if (text !== "") {
        const escapedLines = text
          .split(LINE_TERMINATOR_SPLIT_REGEX)
          .map((line) => escapeHeaderLikeUserLine(line, false));
        parts.push(escapedLines.join("\n"));
      }
      continue;
    }

    if (block.type === "image") {
      const resolved = resolveRef(block.media_ref);
      const cleanAlt = block.alt
        ? escapeUserHtmlAttrLikeText(
            block.alt.replace(/[\r\n\u2028\u2029\[\]]+/g, " ").trim()
          )
        : "";
      if (resolved !== undefined) {
        const altLabel = cleanAlt || "原帖配图";
        parts.push(`![${altLabel}](media://${resolved})`);
      } else {
        parts.push(
          cleanAlt ? `[图片未本地归档：${cleanAlt}]` : "[图片未本地归档]"
        );
      }
      continue;
    }

    // link_card
    const title = escapeUserHtmlAttrLikeText(
      block.title.replace(/[\r\n\u2028\u2029\[\]]+/g, " ").trim() || "外链卡片"
    );
    const cardUrl = block.url
      .replace(/[\r\n\u2028\u2029]+/g, "")
      .trim()
      .replace(/(data-(?:author-id|cid))\s*=/gi, "$1%3D");
    const lines = [`> **[外链卡片] [${title}](${cardUrl})**`];
    const desc = block.desc?.replace(/[\r\n\u2028\u2029]+/g, " ").trim();
    const source = block.source?.replace(/[\r\n\u2028\u2029]+/g, " ").trim();
    if (desc && source) {
      lines.push(`> ${escapeHeaderLikeUserLine(`${desc} — *${source}*`, true)}`);
    } else if (desc) {
      lines.push(`> ${escapeHeaderLikeUserLine(desc, true)}`);
    } else if (source) {
      lines.push(`> ${escapeHeaderLikeUserLine(`*${source}*`, true)}`);
    }
    parts.push(lines.join("\n"));
  }

  if (parts.length === 0) {
    return "（无正文内容）";
  }
  return parts.join("\n\n");
}

function formatCommentDisplayTime(rawTime: string): string {
  const trimmed = escapeUserHtmlAttrLikeText(
    rawTime.replace(/[\r\n\u2028\u2029`]+/g, " ").trim()
  );
  if (!trimmed) {
    return "未知时间";
  }
  return trimmed;
}

function renderCommentSection(
  comments: AnonymizedComment[],
  resolveRef: (mediaRef: string) => string | undefined
): string {
  if (comments.length === 0) {
    return "暂无";
  }

  const blocks: string[] = [];
  comments.forEach((comment, index) => {
    const seq = index + 1;
    const labelPrefix = comment.authorAlias === "OP" ? "[OP]" : `[#${seq}]`;
    const pubTime = formatCommentDisplayTime(comment.publishedAt);
    const cleanIp = comment.ipLocation
      ? escapeUserHtmlAttrLikeText(
          comment.ipLocation.replace(/[\r\n\u2028\u2029`]+/g, " ").trim()
        )
      : undefined;
    const ipPart = cleanIp ? ` · ${cleanIp}` : "";
    const opLikedPart = comment.opLiked ? " · `楼主赞过`" : "";

    const lines: string[] = [
      `> **${labelPrefix} ${comment.authorAlias}** · \`${pubTime}\`${ipPart} · 👍 ${comment.likeCount}${opLikedPart}`,
    ];

    if (comment.quote !== undefined) {
      const cleanQuoteText = escapeUserHtmlAttrLikeText(
        comment.quote.text.replace(/[\r\n\u2028\u2029]+/g, " ").trim()
      );
      lines.push(">");
      lines.push(`> > 引用 **${comment.quote.authorAlias}**：${cleanQuoteText}`);
    }

    lines.push(">");
    const bodyLines = comment.text.split(LINE_TERMINATOR_SPLIT_REGEX);
    for (const bodyLine of bodyLines) {
      lines.push(
        bodyLine === ""
          ? ">"
          : `> ${escapeHeaderLikeUserLine(bodyLine, true)}`
      );
    }

    for (const ref of comment.mediaRefs) {
      const resolved = resolveRef(ref);
      if (resolved !== undefined) {
        lines.push(`> ![评论配图](media://${resolved})`);
      } else {
        lines.push("> [评论图片未本地归档]");
      }
    }

    blocks.push(lines.join("\n"));
  });

  return blocks.join("\n\n");
}

interface DiscoveredSnapshot {
  filePath: string;
  fileName: string;
  bundle: RawDoubanTopicBundle;
  capturedAtMs: number;
}

function discoverTopicSnapshots(
  rawDir: string,
  topicId: string,
  extraFile?: { filePath: string; bundle: RawDoubanTopicBundle }
): DiscoveredSnapshot[] {
  const snapshotsByPath = new Map<string, DiscoveredSnapshot>();
  const topicRawDir = path.join(rawDir, topicId);

  if (fs.existsSync(topicRawDir)) {
    const entries = fs
      .readdirSync(topicRawDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith(".raw.json"))
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const absPath = path.resolve(topicRawDir, entry.name);
      try {
        const raw = JSON.parse(fs.readFileSync(absPath, "utf8")) as unknown;
        const parsed = RawDoubanTopicBundleSchema.safeParse(raw);
        if (!parsed.success) {
          continue;
        }
        const capturedMs = Date.parse(parsed.data.captured_at);
        snapshotsByPath.set(absPath, {
          filePath: absPath,
          fileName: entry.name,
          bundle: parsed.data,
          capturedAtMs: Number.isNaN(capturedMs) ? 0 : capturedMs,
        });
      } catch {
        // Ignore corrupt/unreadable snapshot files during discovery
      }
    }
  }

  if (extraFile !== undefined) {
    const absExtra = path.resolve(extraFile.filePath);
    if (!snapshotsByPath.has(absExtra)) {
      const capturedMs = Date.parse(extraFile.bundle.captured_at);
      snapshotsByPath.set(absExtra, {
        filePath: absExtra,
        fileName: path.basename(absExtra),
        bundle: extraFile.bundle,
        capturedAtMs: Number.isNaN(capturedMs) ? 0 : capturedMs,
      });
    }
  }

  return Array.from(snapshotsByPath.values()).sort((a, b) => {
    if (a.capturedAtMs !== b.capturedAtMs) {
      return a.capturedAtMs - b.capturedAtMs;
    }
    return a.fileName.localeCompare(b.fileName);
  });
}

function readExistingManifestIndex(indexFile: string): ManifestIndex {
  if (!fs.existsSync(indexFile)) {
    return { schema_version: "1.0", updated_at: "", items: {} };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(indexFile, "utf8")) as unknown;
    const parsed = ManifestIndexSchema.safeParse(raw);
    if (parsed.success) {
      return parsed.data;
    }
  } catch {
    // Fall back to empty manifest if unreadable/corrupt
  }
  return { schema_version: "1.0", updated_at: "", items: {} };
}

function sortRecordKeys<T>(record: Record<string, T>): Record<string, T> {
  const sorted: Record<string, T> = {};
  for (const key of Object.keys(record).sort()) {
    const val = record[key];
    if (val !== undefined) {
      sorted[key] = val;
    }
  }
  return sorted;
}

function areIndexEntriesEqual(
  a: ManifestIndexEntry | undefined,
  b: ManifestIndexEntry
): boolean {
  if (a === undefined) {
    return false;
  }
  return (
    a.doc_code === b.doc_code &&
    a.file === b.file &&
    a.source_url === b.source_url &&
    a.title === b.title &&
    a.status === b.status &&
    a.first_archived_at === b.first_archived_at &&
    a.last_archived_at === b.last_archived_at &&
    a.capture_count === b.capture_count
  );
}

function writeManifestIndexIfChanged(
  indexFile: string,
  nextItems: Record<string, ManifestIndexEntry>,
  existing: ManifestIndex
): void {
  const sortedNext = sortRecordKeys(nextItems);
  const sortedExisting = sortRecordKeys(existing.items);

  const itemsEqual =
    JSON.stringify(sortedExisting) === JSON.stringify(sortedNext);
  const hasItems = Object.keys(sortedNext).length > 0;

  if (
    itemsEqual &&
    (!hasItems || IsoDatetimeSchema.safeParse(existing.updated_at).success)
  ) {
    if (fs.existsSync(indexFile)) {
      return;
    }
  }

  const nextIndex: ManifestIndex = {
    schema_version: "1.0",
    updated_at: hasItems ? formatDateInPlus08(new Date()) : "",
    items: sortedNext,
  };

  ManifestIndexSchema.parse(nextIndex);
  fs.mkdirSync(path.dirname(indexFile), { recursive: true });
  fs.writeFileSync(
    indexFile,
    `${JSON.stringify(nextIndex, null, 2)}\n`,
    "utf8"
  );
}

function renderAndWriteTopic(
  bundle: RawDoubanTopicBundle,
  resolved: PipelinePaths,
  mediaLookup: Map<string, string>
): { result: CleanTopicResult; cleanTitle: string; archivedAt: string } {
  const deduped = deduplicateComments(bundle.comments);
  const anonymizer = createTopicAnonymizer(bundle, deduped);
  const mediaResolver = createMediaResolver(bundle.media_candidates, mediaLookup);

  const cleanTitle =
    anonymizer
      .sanitizeTopicTitle(bundle.topic.title)
      .replace(/[\r\n\u2028\u2029]+/g, " ")
      .trim() || "无标题";
  const cleanGroupName =
    bundle.group.name.replace(/[\r\n\u2028\u2029]+/g, " ").trim() ||
    bundle.group.id;
  const cleanSourceUrl =
    bundle.topic.url.replace(/[\r\n\u2028\u2029]+/g, "").trim() ||
    bundle.topic.url;
  const anonymizedBlocks = anonymizer.anonymizeBodyBlocks(bundle.topic.body_blocks);
  const bodyMarkdown = renderBodyBlocks(anonymizedBlocks, mediaResolver.resolveRef);

  const popularAnon = deduped.popular.map((c) => anonymizer.anonymizeComment(c));
  const opAnon = deduped.op_replies.map((c) => anonymizer.anonymizeComment(c));
  const highLikeAnon = deduped.high_like.map((c) =>
    anonymizer.anonymizeComment(c)
  );

  const popularSection = renderCommentSection(popularAnon, mediaResolver.resolveRef);
  const opSection = renderCommentSection(opAnon, mediaResolver.resolveRef);
  const highLikeSection = renderCommentSection(
    highLikeAnon,
    mediaResolver.resolveRef
  );

  const archivedAt =
    normalizeDoubanTimestampToIso08(bundle.captured_at) ??
    formatDateInPlus08(new Date());
  const publishedAt =
    normalizeDoubanTimestampToIso08(bundle.topic.published_at, archivedAt) ??
    archivedAt;
  const updatedAt = normalizeDoubanTimestampToIso08(bundle.topic.updated_at);

  const yearMonthMatch = publishedAt.match(/^(\d{4}-\d{2})/);
  const yearMonth = yearMonthMatch?.[1] ?? archivedAt.slice(0, 7);

  const category = resolveCategory(bundle.topic);
  const tags = category === "uncategorized" ? ["douban"] : ["douban", category];

  const bucketCounts = {
    popular: popularAnon.length,
    op: opAnon.length,
    high_like: highLikeAnon.length,
  };
  const archivedComments =
    bucketCounts.popular + bucketCounts.op + bucketCounts.high_like;
  const mediaHashes = mediaResolver.getUsedMediaHashes();

  const metrics: CorpusFrontmatter["metrics"] = {
    ...(bundle.topic.metrics.reply_count !== undefined
      ? { reply_count: bundle.topic.metrics.reply_count }
      : {}),
    ...(bundle.topic.metrics.like_count !== undefined
      ? { like_count: bundle.topic.metrics.like_count }
      : {}),
    archived_comments: archivedComments,
  };

  const docId = `douban_topic_${bundle.topic.id}`;
  const docCode = `DOC-DB-${bundle.topic.id}`;

  const sanitizedTopicIp =
    bundle.topic.ip_location !== undefined
      ? anonymizer.sanitizeIpLocation(bundle.topic.ip_location)
      : "";

  const frontmatter: CorpusFrontmatter = {
    id: docId,
    doc_code: docCode,
    title: cleanTitle,
    platform: "douban",
    source_group: {
      id: bundle.group.id,
      name: cleanGroupName,
    },
    source_url: cleanSourceUrl,
    published_at: publishedAt,
    ...(updatedAt !== undefined ? { updated_at: updatedAt } : {}),
    archived_at: archivedAt,
    status: "active",
    ...(sanitizedTopicIp !== "" ? { ip_location: sanitizedTopicIp } : {}),
    author_alias: "OP",
    category,
    tags,
    comment_strategy: "popular_and_op",
    metrics,
    media_hashes: mediaHashes,
    summary: "",
  };

  CorpusFrontmatterSchema.parse(frontmatter);

  const yamlFrontmatter = stringifyYaml(frontmatter, {
    lineWidth: 0,
    defaultStringType: "QUOTE_DOUBLE",
    defaultKeyType: "PLAIN",
  }).trimEnd();

  const markdown = [
    "---",
    yamlFrontmatter,
    "---",
    "",
    "## 正文",
    "",
    bodyMarkdown,
    "",
    "---",
    "",
    "## 精选评论归档",
    "",
    "### 最赞回复",
    "",
    popularSection,
    "",
    "### 楼主回应（只看楼主）",
    "",
    opSection,
    "",
    "### 其他高赞热评",
    "",
    highLikeSection,
    "",
  ].join("\n");

  const absOutputPath = path.join(
    resolved.corpusDir,
    yearMonth,
    `db-${bundle.topic.id}.md`
  );
  const relOutputFile = toPosixPath(
    path.relative(resolved.rootDir, absOutputPath)
  );

  const candidateEntry: ManifestIndexEntry = {
    doc_code: docCode,
    file: relOutputFile,
    source_url: cleanSourceUrl,
    title: cleanTitle,
    status: "active",
    first_archived_at: archivedAt,
    last_archived_at: archivedAt,
    capture_count: 1,
  };

  assertNoPrivacyLeaks(markdown, bundle, JSON.stringify(candidateEntry));

  fs.mkdirSync(path.dirname(absOutputPath), { recursive: true });
  const existingMd = fs.existsSync(absOutputPath)
    ? fs.readFileSync(absOutputPath, "utf8")
    : undefined;
  if (existingMd !== markdown) {
    fs.writeFileSync(absOutputPath, markdown, "utf8");
  }

  return {
    result: {
      topicId: bundle.topic.id,
      docCode,
      outputFile: relOutputFile,
      archivedComments,
      bucketCounts,
      mediaHashes,
    },
    cleanTitle,
    archivedAt,
  };
}

export async function cleanTopicSnapshot(
  rawFilePath: string,
  paths?: Partial<PipelinePaths>
): Promise<CleanTopicResult> {
  const resolved = resolvePipelinePaths(paths);
  const rawContent = fs.readFileSync(rawFilePath, "utf8");
  const parsedJson = JSON.parse(rawContent) as unknown;
  const bundle = RawDoubanTopicBundleSchema.parse(parsedJson);

  const mediaLookup = loadMediaLookup(resolved.mediaMapFile);
  const { result, cleanTitle, archivedAt } = renderAndWriteTopic(
    bundle,
    resolved,
    mediaLookup
  );

  const snapshots = discoverTopicSnapshots(resolved.rawDir, bundle.topic.id, {
    filePath: rawFilePath,
    bundle,
  });

  const firstArchivedAt =
    snapshots[0]?.bundle.captured_at ?? archivedAt;
  const lastArchivedAt =
    snapshots[snapshots.length - 1]?.bundle.captured_at ?? archivedAt;
  const captureCount = snapshots.length > 0 ? snapshots.length : 1;

  const existingIndex = readExistingManifestIndex(resolved.indexFile);
  const docId = `douban_topic_${bundle.topic.id}`;
  const nextEntry: ManifestIndexEntry = {
    doc_code: result.docCode,
    file: result.outputFile,
    source_url: bundle.topic.url.replace(/[\r\n\u2028\u2029]+/g, "").trim() || bundle.topic.url,
    title: cleanTitle,
    status: "active",
    first_archived_at: firstArchivedAt,
    last_archived_at: lastArchivedAt,
    capture_count: captureCount,
  };

  const existingEntry = existingIndex.items[docId];
  if (
    !areIndexEntriesEqual(existingEntry, nextEntry) ||
    !IsoDatetimeSchema.safeParse(existingIndex.updated_at).success
  ) {
    const nextItems: Record<string, ManifestIndexEntry> = {
      ...existingIndex.items,
      [docId]: nextEntry,
    };
    writeManifestIndexIfChanged(resolved.indexFile, nextItems, existingIndex);
  }

  return result;
}

export async function cleanAllTopics(
  paths?: Partial<PipelinePaths>
): Promise<{ cleaned: CleanTopicResult[]; indexPath: string }> {
  const resolved = resolvePipelinePaths(paths);
  const existingIndex = readExistingManifestIndex(resolved.indexFile);

  if (!fs.existsSync(resolved.rawDir)) {
    if (!fs.existsSync(resolved.indexFile)) {
      writeManifestIndexIfChanged(resolved.indexFile, {}, existingIndex);
    }
    return { cleaned: [], indexPath: resolved.indexFile };
  }

  const topicDirs = fs
    .readdirSync(resolved.rawDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^\d+$/.test(d.name))
    .map((d) => d.name)
    .sort((a, b) => a.localeCompare(b));

  if (topicDirs.length === 0) {
    if (!fs.existsSync(resolved.indexFile)) {
      writeManifestIndexIfChanged(resolved.indexFile, {}, existingIndex);
    }
    return { cleaned: [], indexPath: resolved.indexFile };
  }

  const mediaLookup = loadMediaLookup(resolved.mediaMapFile);
  const cleaned: CleanTopicResult[] = [];
  const nextItems: Record<string, ManifestIndexEntry> = {
    ...existingIndex.items,
  };

  for (const topicId of topicDirs) {
    const snapshots = discoverTopicSnapshots(resolved.rawDir, topicId);
    const latest = snapshots[snapshots.length - 1];
    if (latest === undefined) {
      continue;
    }

    const { result, cleanTitle, archivedAt } = renderAndWriteTopic(
      latest.bundle,
      resolved,
      mediaLookup
    );
    cleaned.push(result);

    const docId = `douban_topic_${topicId}`;
    const firstArchivedAt = snapshots[0]?.bundle.captured_at ?? archivedAt;
    const lastArchivedAt = latest.bundle.captured_at;

    nextItems[docId] = {
      doc_code: result.docCode,
      file: result.outputFile,
      source_url:
        latest.bundle.topic.url.replace(/[\r\n\u2028\u2029]+/g, "").trim() ||
        latest.bundle.topic.url,
      title: cleanTitle,
      status: "active",
      first_archived_at: firstArchivedAt,
      last_archived_at: lastArchivedAt,
      capture_count: snapshots.length,
    };
  }

  writeManifestIndexIfChanged(resolved.indexFile, nextItems, existingIndex);

  return {
    cleaned,
    indexPath: resolved.indexFile,
  };
}
