/**
 * feiology shared data contracts.
 * Single Source of Truth synced with docs/DATA_SCHEMA.md.
 */

export type Platform = "douban";

export type CaptureMode = "userscript" | "playwright";

export type CorpusCategory =
  | "evidence"
  | "discourse"
  | "show_clip"
  | "pr_watch"
  | "uncategorized";

export type CorpusStatus = "active" | "deleted" | "locked" | "removed";

export type CommentBucket = "popular" | "op" | "high_like";

// ============================================================================
// 1. Raw Scrape Bundle (Userscript / Collector -> Receiver -> raw/)
// ============================================================================

export interface RawAuthor {
  id: string;
  name: string;
  url?: string;
  is_op?: boolean;
  is_deactivated?: boolean;
}

export interface RawBodyTextBlock {
  type: "paragraph";
  text: string;
}

export interface RawBodyImageBlock {
  type: "image";
  media_ref: string;
  alt?: string;
}

export interface RawBodyLinkCardBlock {
  type: "link_card";
  title: string;
  url: string;
  desc?: string;
  source?: string;
}

export type RawBodyBlock =
  | RawBodyTextBlock
  | RawBodyImageBlock
  | RawBodyLinkCardBlock;

export interface RawMediaCandidate {
  /** Local reference id within this bundle (e.g. "m1", "m2") */
  media_id: string;
  /** Preferred high-res / signed URL (e.g. nenya*.doubanio.com) */
  url: string;
  /** Optional fallback URL (e.g. thumbnail src) */
  fallback_url?: string;
  /** Stable normalized key stripped of expiring signature params */
  source_key?: string;
  /** Context where this media appeared */
  context: "topic_body" | "comment";
  /** Hint when Douban renders a GIF overlay container */
  is_gif_hint?: boolean;
}

export interface RawCommentQuote {
  ref_cid?: string;
  author_id?: string;
  author_name?: string;
  is_deactivated?: boolean;
  text: string;
}

export interface RawComment {
  cid: string;
  author: RawAuthor;
  published_at: string;
  ip_location?: string;
  like_count: number;
  op_liked: boolean;
  text: string;
  quote?: RawCommentQuote;
  media_refs: string[];
  bucket: CommentBucket;
}

export interface RawTopicMetrics {
  reply_count?: number;
  like_count?: number;
  collect_count?: number;
  repost_count?: number;
}

export interface RawDoubanTopicBundle {
  schema_version: "1.0";
  platform: "douban";
  captured_at: string;
  capture_mode: CaptureMode;
  group: {
    id: string;
    name: string;
    url: string;
  };
  topic: {
    id: string;
    url: string;
    title: string;
    tab_hint?: string;
    category_hint?: CorpusCategory;
    author: RawAuthor;
    published_at: string;
    updated_at?: string;
    ip_location?: string;
    body_html: string;
    body_blocks: RawBodyBlock[];
    metrics: RawTopicMetrics;
  };
  comments: {
    popular: RawComment[];
    op_replies: RawComment[];
    high_like: RawComment[];
  };
  media_candidates: RawMediaCandidate[];
}

// ============================================================================
// 2. Cleaned Public Corpus Frontmatter (data/corpus/douban/YYYY-MM/*.md)
// ============================================================================

export interface CorpusFrontmatter {
  id: string;
  doc_code: string;
  title: string;
  platform: Platform;
  source_group: {
    id: string;
    name: string;
  };
  source_url: string;
  published_at: string;
  updated_at?: string;
  archived_at: string;
  status: CorpusStatus;
  ip_location?: string;
  author_alias: "OP";
  category: CorpusCategory;
  tags: string[];
  comment_strategy: "popular_and_op";
  metrics: {
    reply_count?: number;
    like_count?: number;
    archived_comments: number;
  };
  media_hashes: string[];
  summary: string;
}

// ============================================================================
// 3. Manifests (data/manifest/)
// ============================================================================

export interface ManifestIndexEntry {
  doc_code: string;
  file: string;
  source_url: string;
  title: string;
  status: CorpusStatus;
  first_archived_at: string;
  last_archived_at: string;
  capture_count: number;
}

export interface ManifestIndex {
  schema_version: "1.0";
  updated_at: string;
  items: Record<string, ManifestIndexEntry>;
}

export interface MediaAssetRecord {
  sha256_12: string;
  ext: string;
  mime: string;
  width?: number;
  height?: number;
  bytes: number;
  is_animated: boolean;
  source_keys: string[];
  synced_to_r2: boolean;
  first_seen_at: string;
}

export interface MediaMap {
  schema_version: "1.0";
  updated_at: string;
  assets: Record<string, MediaAssetRecord>;
}

// ============================================================================
// 4. Receiver HTTP Response Contract
// ============================================================================

export interface IngestResponse {
  ok: boolean;
  doc_code?: string;
  output_file?: string;
  media?: {
    total: number;
    downloaded: number;
    deduplicated: number;
    failed: number;
  };
  comments?: {
    popular: number;
    op: number;
    high_like: number;
  };
  error?: string;
}
