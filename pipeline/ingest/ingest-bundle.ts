import fs from "node:fs";
import path from "node:path";
import { cleanTopicSnapshot } from "../cleaner/cleaner.js";
import { processMediaCandidates, withFileMutex } from "../receiver/media.js";
import { resolvePipelinePaths, type PipelinePaths } from "../shared/paths.js";
import {
  CorpusCategorySchema,
  RawDoubanTopicBundleSchema,
} from "../shared/schemas.js";
import type {
  CorpusCategory,
  RawBodyBlock,
  RawComment,
  RawDoubanTopicBundle,
  RawMediaCandidate,
} from "../shared/types.js";

export interface BrowserCaptureImage {
  url: string;
  alt?: string;
}

export interface BrowserCaptureComment {
  comment_id?: string;
  author_name?: string;
  author_url?: string;
  published_at?: string;
  ip_location?: string;
  like_count?: number | string;
  is_op?: boolean;
  is_popular?: boolean;
  text?: string;
  quote_text?: string;
  images?: BrowserCaptureImage[];
}

export interface BrowserCaptureTopic {
  bundle_type?: string;
  status?: string;
  topic_id: string | number;
  source_url?: string;
  group_id?: string | number;
  group_name?: string;
  title?: string;
  author_name?: string;
  author_url?: string;
  published_at?: string;
  ip_location?: string;
  like_count?: number | string;
  body_paragraphs?: string[];
  body_images?: BrowserCaptureImage[];
  comments?: BrowserCaptureComment[];
}

export interface ArchivedBaseline {
  count: number;
  max_topic_id: string | null;
  topic_ids: string[];
}

export interface DirectIngestResult {
  ok: true;
  topic_id: string;
  doc_code: string;
  output_file: string;
  raw_file: string;
  title: string;
  category: CorpusCategory;
  media: {
    total: number;
    downloaded: number;
    deduplicated: number;
    failed: number;
  };
  comments: {
    popular: number;
    op: number;
    high_like: number;
  };
}

export function formatIsoPlus08(date: Date = new Date()): string {
  const shifted = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  return shifted
    .toISOString()
    .replace("Z", "+08:00")
    .replace(/\.\d{3}/, "");
}

function formatTimestampCompactPlus08(date: Date = new Date()): string {
  const shifted = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const day = String(shifted.getUTCDate()).padStart(2, "0");
  const hour = String(shifted.getUTCHours()).padStart(2, "0");
  const minute = String(shifted.getUTCMinutes()).padStart(2, "0");
  const second = String(shifted.getUTCSeconds()).padStart(2, "0");
  return `${year}${month}${day}-${hour}${minute}${second}`;
}

function normalizeText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function extractUserId(url: unknown, fallback: string): string {
  if (typeof url === "string") {
    const match = url.match(/\/people\/([^/?#]+)/);
    if (match?.[1]) {
      return match[1];
    }
  }
  return fallback;
}

export function parseCategoryHint(input?: string): CorpusCategory {
  const parsed = CorpusCategorySchema.safeParse(input);
  return parsed.success ? parsed.data : "evidence";
}

export function listArchivedTopicIds(
  partialPaths?: Partial<PipelinePaths>
): ArchivedBaseline {
  const paths = resolvePipelinePaths(partialPaths);
  const idSet = new Set<string>();

  if (fs.existsSync(paths.indexFile)) {
    const rawIndex = JSON.parse(
      fs.readFileSync(paths.indexFile, "utf8")
    ) as { items?: Record<string, unknown> };
    for (const key of Object.keys(rawIndex.items ?? {})) {
      const m = key.match(/^douban_topic_(\d+)$/);
      if (m?.[1]) {
        idSet.add(m[1]);
      }
    }
  }

  if (fs.existsSync(paths.rawDir)) {
    for (const entry of fs.readdirSync(paths.rawDir)) {
      if (/^\d+$/.test(entry)) {
        idSet.add(entry);
      }
    }
  }

  const topicIds = [...idSet].sort((a, b) => Number(a) - Number(b));
  const lastId = topicIds.length > 0 ? topicIds[topicIds.length - 1] ?? null : null;
  return {
    count: topicIds.length,
    max_topic_id: lastId,
    topic_ids: topicIds,
  };
}

export function unwrapCapturePayload(parsed: unknown): unknown {
  if (
    parsed &&
    typeof parsed === "object" &&
    "value" in parsed &&
    (parsed as { value?: unknown }).value &&
    typeof (parsed as { value?: unknown }).value === "object"
  ) {
    return (parsed as { value: unknown }).value;
  }
  return parsed;
}

export function isNormalizedBundle(value: unknown): value is RawDoubanTopicBundle {
  return RawDoubanTopicBundleSchema.safeParse(value).success;
}

export function mergeBrowserCaptures(
  slices: BrowserCaptureTopic[]
): BrowserCaptureTopic {
  if (slices.length === 0) {
    throw new Error("Cannot merge empty capture slice list");
  }
  const base = slices[0];
  if (!base) {
    throw new Error("Cannot merge empty capture slice list");
  }
  const mergedParagraphs: string[] = [];
  const seenPara = new Set<string>();
  const mergedBodyImages: BrowserCaptureImage[] = [];
  const seenBodyImg = new Set<string>();
  const mergedComments: BrowserCaptureComment[] = [];
  const seenCid = new Set<string>();

  for (const slice of slices) {
    for (const p of slice.body_paragraphs ?? []) {
      const text = normalizeText(p);
      if (text && !seenPara.has(text)) {
        seenPara.add(text);
        mergedParagraphs.push(text);
      }
    }
    for (const img of slice.body_images ?? []) {
      const url = normalizeText(img?.url);
      if (url && !seenBodyImg.has(url)) {
        seenBodyImg.add(url);
        mergedBodyImages.push({
          url,
          ...(normalizeText(img.alt) ? { alt: normalizeText(img.alt) } : {}),
        });
      }
    }
    for (const comment of slice.comments ?? []) {
      const cid = normalizeText(comment?.comment_id);
      if (!cid || seenCid.has(cid)) {
        continue;
      }
      seenCid.add(cid);
      mergedComments.push(comment);
    }
  }

  return {
    ...base,
    body_paragraphs: mergedParagraphs,
    body_images: mergedBodyImages,
    comments: mergedComments,
  };
}

export function normalizeBrowserCaptureToBundle(
  raw: BrowserCaptureTopic,
  categoryHint: CorpusCategory = "evidence",
  now: Date = new Date()
): RawDoubanTopicBundle {
  const topicId = String(raw.topic_id ?? "").trim();
  if (!/^\d+$/.test(topicId)) {
    throw new Error(`Invalid topic_id "${topicId}"`);
  }

  const capturedAt = formatIsoPlus08(now);
  const opAuthorId = extractUserId(raw.author_url, `op_${topicId}`);
  const mediaCandidates: RawMediaCandidate[] = [];
  let mediaSeq = 0;

  const addMedia = (
    url: unknown,
    context: "topic_body" | "comment"
  ): string | null => {
    const cleanUrl = normalizeText(url);
    if (!cleanUrl || !/^https?:\/\//i.test(cleanUrl)) {
      return null;
    }
    mediaSeq += 1;
    const mediaId = `m_${topicId}_${String(mediaSeq).padStart(3, "0")}`;
    mediaCandidates.push({
      media_id: mediaId,
      url: cleanUrl,
      context,
      is_gif_hint: /\.gif(?:\?|$)/i.test(cleanUrl),
    });
    return mediaId;
  };

  const bodyBlocks: RawBodyBlock[] = [];
  for (const para of raw.body_paragraphs ?? []) {
    const lines = String(para ?? "")
      .split(/\n{2,}/)
      .map((line) => line.trim())
      .filter(Boolean);
    for (const line of lines) {
      bodyBlocks.push({ type: "paragraph", text: line });
    }
  }
  for (const img of raw.body_images ?? []) {
    const ref = addMedia(img.url, "topic_body");
    if (ref) {
      bodyBlocks.push({
        type: "image",
        media_ref: ref,
        ...(normalizeText(img.alt) ? { alt: normalizeText(img.alt) } : {}),
      });
    }
  }

  const popular: RawComment[] = [];
  const opReplies: RawComment[] = [];
  const highLike: RawComment[] = [];
  const seenCid = new Set<string>();

  for (const c of raw.comments ?? []) {
    const cid = normalizeText(c.comment_id);
    if (!cid || seenCid.has(cid)) {
      continue;
    }
    seenCid.add(cid);

    const mediaRefs: string[] = [];
    for (const img of c.images ?? []) {
      const ref = addMedia(img.url, "comment");
      if (ref) {
        mediaRefs.push(ref);
      }
    }

    const authorId = extractUserId(c.author_url, `user_${cid}`);
    const isOp = Boolean(c.is_op) || authorId === opAuthorId;
    const likeNum = Number(c.like_count);
    const likeCount = Number.isFinite(likeNum)
      ? Math.max(0, Math.floor(likeNum))
      : 0;
    const text = normalizeText(c.text) || (mediaRefs.length > 0 ? "[图片回复]" : "");
    if (!text && mediaRefs.length === 0) {
      continue;
    }

    const bucket: RawComment["bucket"] = c.is_popular
      ? "popular"
      : isOp
        ? "op"
        : "high_like";

    const quoteText = normalizeText(c.quote_text);
    const commentObj: RawComment = {
      cid,
      author: {
        id: authorId,
        name: normalizeText(c.author_name) || "匿名用户",
        ...(normalizeText(c.author_url) ? { url: normalizeText(c.author_url) } : {}),
        is_op: isOp,
      },
      published_at:
        normalizeText(c.published_at) || normalizeText(raw.published_at) || capturedAt,
      ...(normalizeText(c.ip_location) ? { ip_location: normalizeText(c.ip_location) } : {}),
      like_count: likeCount,
      op_liked: false,
      text,
      ...(quoteText ? { quote: { text: quoteText } } : {}),
      media_refs: mediaRefs,
      bucket,
    };

    if (bucket === "popular") {
      popular.push(commentObj);
    } else if (bucket === "op") {
      opReplies.push(commentObj);
    } else {
      highLike.push(commentObj);
    }
  }

  const topicLikesNum = Number(raw.like_count);
  const topicLikes = Number.isFinite(topicLikesNum)
    ? Math.max(0, Math.floor(topicLikesNum))
    : 0;

  const groupId = String(raw.group_id ?? "766393").trim() || "766393";
  const groupName = normalizeText(raw.group_name) || "一直下小雪";

  return RawDoubanTopicBundleSchema.parse({
    schema_version: "1.0",
    platform: "douban",
    captured_at: capturedAt,
    capture_mode: "playwright",
    group: {
      id: groupId,
      name: groupName,
      url: `https://www.douban.com/group/${groupId}/`,
    },
    topic: {
      id: topicId,
      url:
        normalizeText(raw.source_url) ||
        `https://www.douban.com/group/topic/${topicId}/`,
      title: normalizeText(raw.title) || `豆瓣讨论 ${topicId}`,
      category_hint: categoryHint,
      author: {
        id: opAuthorId,
        name: normalizeText(raw.author_name) || "匿名楼主",
        ...(normalizeText(raw.author_url) ? { url: normalizeText(raw.author_url) } : {}),
        is_op: true,
      },
      published_at: normalizeText(raw.published_at) || capturedAt,
      ...(normalizeText(raw.ip_location) ? { ip_location: normalizeText(raw.ip_location) } : {}),
      body_html: "",
      body_blocks: bodyBlocks,
      metrics: {
        like_count: topicLikes,
      },
    },
    comments: {
      popular,
      op_replies: opReplies,
      high_like: highLike,
    },
    media_candidates: mediaCandidates,
  });
}

function writeRawSnapshotFile(
  rawDir: string,
  topicId: string,
  rawBodyText: string,
  now: Date = new Date()
): string {
  const resolvedRawRoot = path.resolve(rawDir);
  const topicRawDir = path.resolve(resolvedRawRoot, topicId);
  if (!topicRawDir.startsWith(`${resolvedRawRoot}${path.sep}`)) {
    throw new Error(`Refusing to write outside rawDir for topicId "${topicId}"`);
  }
  fs.mkdirSync(topicRawDir, { recursive: true });
  const stamp = formatTimestampCompactPlus08(now);
  const primaryPath = path.join(topicRawDir, `${stamp}.raw.json`);
  try {
    fs.writeFileSync(primaryPath, rawBodyText, { encoding: "utf8", flag: "wx" });
    return primaryPath;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
      throw err;
    }
  }
  for (let seq = 1; seq <= 99; seq += 1) {
    const candidate = path.join(
      topicRawDir,
      `${stamp}s${String(seq).padStart(2, "0")}.raw.json`
    );
    try {
      fs.writeFileSync(candidate, rawBodyText, { encoding: "utf8", flag: "wx" });
      return candidate;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        throw err;
      }
    }
  }
  throw new Error(`Exceeded snapshot collision limit for topic "${topicId}"`);
}

export interface DirectIngestOptions {
  paths?: Partial<PipelinePaths>;
  mediaProcessor?: typeof processMediaCandidates;
  cleanerFn?: typeof cleanTopicSnapshot;
  now?: Date;
}

export async function ingestBundleDirect(
  bundleInput: RawDoubanTopicBundle,
  options: DirectIngestOptions = {}
): Promise<DirectIngestResult> {
  const bundle = RawDoubanTopicBundleSchema.parse(bundleInput);
  const paths = resolvePipelinePaths(options.paths);
  const mediaProcessor = options.mediaProcessor ?? processMediaCandidates;
  const cleanerFn = options.cleanerFn ?? cleanTopicSnapshot;

  const rawBodyText = JSON.stringify(bundle);
  const rawFilePath = writeRawSnapshotFile(
    paths.rawDir,
    bundle.topic.id,
    rawBodyText,
    options.now
  );

  const mediaResult = await mediaProcessor(bundle.media_candidates, paths);
  const cleanResult = await withFileMutex(paths.indexFile, async () =>
    cleanerFn(rawFilePath, paths)
  );

  return {
    ok: true,
    topic_id: bundle.topic.id,
    doc_code: cleanResult.docCode,
    output_file: cleanResult.outputFile,
    raw_file: rawFilePath,
    title: bundle.topic.title,
    category: bundle.topic.category_hint ?? "evidence",
    media: {
      total: mediaResult.stats.total,
      downloaded: mediaResult.stats.downloaded,
      deduplicated: mediaResult.stats.deduplicated,
      failed: mediaResult.stats.failed,
    },
    comments: {
      popular: cleanResult.bucketCounts.popular,
      op: cleanResult.bucketCounts.op,
      high_like: cleanResult.bucketCounts.high_like,
    },
  };
}
