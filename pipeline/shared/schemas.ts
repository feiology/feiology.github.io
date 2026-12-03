import { z } from "zod";
import type {
  CorpusFrontmatter,
  IngestResponse,
  ManifestIndex,
  MediaMap,
  RawDoubanTopicBundle,
} from "./types.js";

export const ISO_DATETIME_REGEX =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export const IsoDatetimeSchema = z.iso.datetime({
  offset: true,
  error: "Expected ISO 8601 datetime with timezone",
});

export const PlatformSchema = z.literal("douban");
export const CaptureModeSchema = z.enum(["userscript", "playwright"]);
export const CorpusCategorySchema = z.enum([
  "evidence",
  "discourse",
  "show_clip",
  "pr_watch",
  "uncategorized",
]);
export const CorpusStatusSchema = z.enum([
  "active",
  "deleted",
  "locked",
  "removed",
]);
export const CommentBucketSchema = z.enum(["popular", "op", "high_like"]);

// ============================================================================
// 1. Raw Scrape Bundle Schema
// ============================================================================

export const RawAuthorSchema = z.object({
  id: z.string(),
  name: z.string(),
  url: z.string().optional(),
  is_op: z.boolean().optional(),
  is_deactivated: z.boolean().optional(),
});

export const RawBodyTextBlockSchema = z.object({
  type: z.literal("paragraph"),
  text: z.string(),
});

export const RawBodyImageBlockSchema = z.object({
  type: z.literal("image"),
  media_ref: z.string().min(1),
  alt: z.string().optional(),
});

export const RawBodyLinkCardBlockSchema = z.object({
  type: z.literal("link_card"),
  title: z.string(),
  url: z.string().min(1),
  desc: z.string().optional(),
  source: z.string().optional(),
});

export const RawBodyBlockSchema = z.discriminatedUnion("type", [
  RawBodyTextBlockSchema,
  RawBodyImageBlockSchema,
  RawBodyLinkCardBlockSchema,
]);

export const RawMediaCandidateSchema = z.object({
  media_id: z.string().min(1),
  url: z.string().min(1),
  fallback_url: z.string().optional(),
  source_key: z.string().optional(),
  context: z.enum(["topic_body", "comment"]),
  is_gif_hint: z.boolean().optional(),
});

export const RawCommentQuoteSchema = z.object({
  ref_cid: z.string().optional(),
  author_id: z.string().optional(),
  author_name: z.string().optional(),
  is_deactivated: z.boolean().optional(),
  text: z.string(),
});

export const RawCommentSchema = z.object({
  cid: z.string().min(1),
  author: RawAuthorSchema,
  published_at: z.string(),
  ip_location: z.string().optional(),
  like_count: z.number().int().nonnegative(),
  op_liked: z.boolean(),
  text: z.string(),
  quote: RawCommentQuoteSchema.optional(),
  media_refs: z.array(z.string().min(1)),
  bucket: CommentBucketSchema,
});

export const RawTopicMetricsSchema = z.object({
  reply_count: z.number().int().nonnegative().optional(),
  like_count: z.number().int().nonnegative().optional(),
  collect_count: z.number().int().nonnegative().optional(),
  repost_count: z.number().int().nonnegative().optional(),
});

export const RawDoubanTopicBundleSchema = z.object({
  schema_version: z.literal("1.0"),
  platform: PlatformSchema,
  captured_at: IsoDatetimeSchema,
  capture_mode: CaptureModeSchema,
  group: z.object({
    id: z.string().regex(/^[a-zA-Z0-9_-]+$/, "Invalid group.id"),
    name: z.string().min(1),
    url: z.string().min(1),
  }),
  topic: z.object({
    id: z.string().regex(/^\d+$/, "Invalid topic.id"),
    url: z.string().min(1),
    title: z
      .string()
      .min(1)
      .refine(
        (val) => val.trim().length > 0,
        "topic.title must not be empty or whitespace-only"
      ),
    tab_hint: z.string().optional(),
    category_hint: CorpusCategorySchema.optional(),
    author: RawAuthorSchema,
    published_at: z.string().min(1),
    updated_at: z.string().optional(),
    ip_location: z.string().optional(),
    body_html: z.string(),
    body_blocks: z.array(RawBodyBlockSchema),
    metrics: RawTopicMetricsSchema,
  }),
  comments: z.object({
    popular: z.array(RawCommentSchema),
    op_replies: z.array(RawCommentSchema),
    high_like: z.array(RawCommentSchema),
  }),
  media_candidates: z.array(RawMediaCandidateSchema),
}) satisfies z.ZodType<RawDoubanTopicBundle>;

// ============================================================================
// 2. Cleaned Public Corpus Frontmatter Schema
// ============================================================================

export const CorpusFrontmatterSchema = z.object({
  id: z.string().regex(/^douban_topic_\d+$/, "Invalid corpus id"),
  doc_code: z.string().regex(/^DOC-DB-\d+$/, "Invalid doc_code"),
  title: z.string().min(1),
  platform: PlatformSchema,
  source_group: z.object({
    id: z.string().regex(/^[a-zA-Z0-9_-]+$/, "Invalid source_group.id"),
    name: z.string().min(1),
  }),
  source_url: z.string().min(1),
  published_at: IsoDatetimeSchema,
  updated_at: IsoDatetimeSchema.optional(),
  archived_at: IsoDatetimeSchema,
  status: CorpusStatusSchema,
  ip_location: z.string().optional(),
  author_alias: z.literal("OP"),
  category: CorpusCategorySchema,
  tags: z.array(z.string()),
  comment_strategy: z.literal("popular_and_op"),
  metrics: z.object({
    reply_count: z.number().int().nonnegative().optional(),
    like_count: z.number().int().nonnegative().optional(),
    archived_comments: z.number().int().nonnegative(),
  }),
  media_hashes: z.array(
    z.string().regex(/^[a-f0-9]{12}\.[a-z0-9]+$/, "Invalid media hash")
  ),
  summary: z.string(),
}) satisfies z.ZodType<CorpusFrontmatter>;

// ============================================================================
// 3. Manifest Schemas
// ============================================================================

export const ManifestIndexEntrySchema = z.object({
  doc_code: z.string().regex(/^DOC-DB-\d+$/, "Invalid doc_code"),
  file: z.string().min(1),
  source_url: z.string().min(1),
  title: z.string().min(1),
  status: CorpusStatusSchema,
  first_archived_at: IsoDatetimeSchema,
  last_archived_at: IsoDatetimeSchema,
  capture_count: z.number().int().positive(),
});

export const ManifestIndexSchema = z
  .object({
    schema_version: z.literal("1.0"),
    updated_at: z.string(),
    items: z.record(z.string(), ManifestIndexEntrySchema),
  })
  .superRefine((data, ctx) => {
    const isEmpty = Object.keys(data.items).length === 0;
    if (data.updated_at === "") {
      if (!isEmpty) {
        ctx.addIssue({
          code: "custom",
          path: ["updated_at"],
          message:
            "updated_at must be an ISO 8601 datetime when items is non-empty",
        });
      }
      return;
    }
    if (!IsoDatetimeSchema.safeParse(data.updated_at).success) {
      ctx.addIssue({
        code: "custom",
        path: ["updated_at"],
        message: "Expected ISO 8601 datetime with timezone",
      });
    }
  }) satisfies z.ZodType<ManifestIndex>;

export const MediaAssetRecordSchema = z.object({
  sha256_12: z.string().regex(/^[a-f0-9]{12}$/, "Invalid sha256_12"),
  ext: z.string().regex(/^[a-z0-9]+$/, "Invalid extension"),
  mime: z.string().min(1),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  bytes: z.number().int().nonnegative(),
  is_animated: z.boolean(),
  source_keys: z.array(z.string().min(1)),
  synced_to_r2: z.boolean(),
  first_seen_at: IsoDatetimeSchema,
});

export const MediaMapSchema = z
  .object({
    schema_version: z.literal("1.0"),
    updated_at: z.string(),
    assets: z.record(z.string(), MediaAssetRecordSchema),
  })
  .superRefine((data, ctx) => {
    const isEmpty = Object.keys(data.assets).length === 0;
    if (data.updated_at === "") {
      if (!isEmpty) {
        ctx.addIssue({
          code: "custom",
          path: ["updated_at"],
          message:
            "updated_at must be an ISO 8601 datetime when assets is non-empty",
        });
      }
      return;
    }
    if (!IsoDatetimeSchema.safeParse(data.updated_at).success) {
      ctx.addIssue({
        code: "custom",
        path: ["updated_at"],
        message: "Expected ISO 8601 datetime with timezone",
      });
    }
  }) satisfies z.ZodType<MediaMap>;

// ============================================================================
// 4. Receiver HTTP Response Schema
// ============================================================================

export const IngestResponseSchema = z
  .object({
    ok: z.boolean(),
    doc_code: z.string().regex(/^DOC-DB-\d+$/).optional(),
    output_file: z.string().min(1).optional(),
    media: z
      .object({
        total: z.number().int().nonnegative(),
        downloaded: z.number().int().nonnegative(),
        deduplicated: z.number().int().nonnegative(),
        failed: z.number().int().nonnegative(),
      })
      .optional(),
    comments: z
      .object({
        popular: z.number().int().nonnegative(),
        op: z.number().int().nonnegative(),
        high_like: z.number().int().nonnegative(),
      })
      .optional(),
    error: z.string().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.ok) {
      if (data.doc_code === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["doc_code"],
          message: "doc_code is required when ok is true",
        });
      }
      if (data.output_file === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["output_file"],
          message: "output_file is required when ok is true",
        });
      }
      if (data.media === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["media"],
          message: "media is required when ok is true",
        });
      }
      if (data.comments === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["comments"],
          message: "comments is required when ok is true",
        });
      }
    } else {
      if (!data.error || data.error.trim().length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["error"],
          message: "Non-empty error is required when ok is false",
        });
      }
    }
  }) satisfies z.ZodType<IngestResponse>;
