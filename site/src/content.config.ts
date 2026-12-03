import { defineCollection, z } from "astro:content";
import { glob } from "astro/loaders";

const topics = defineCollection({
  loader: glob({
    base: "../data/topics",
    pattern: "**/*.md",
  }),
  schema: z.object({
    id: z.string(),
    order: z.number().default(99),
    volume: z.number().default(1),
    volume_title: z.string().optional(),
    dimension: z.enum(["history", "rhetoric", "pr_watch", "fact_check"]),
    status: z.enum(["published", "collecting"]).default("published"),
    title: z.string(),
    subtitle: z.string().optional(),
    thesis: z.string(),
    updated_at: z.string(),
    evidence_docs: z.array(z.string()).default([]),
    related_terms: z.array(z.string()).default([]),
    key_beats: z
      .array(
        z.object({
          label: z.string(),
          text: z.string(),
        })
      )
      .default([]),
    story_timeline: z
      .array(
        z.object({
          date: z.string(),
          title: z.string(),
          note: z.string(),
          doc: z.string().optional(),
        })
      )
      .default([]),
  }),
});

const corpus = defineCollection({
  loader: glob({
    base: "../data/corpus",
    pattern: "**/*.md",
  }),
  schema: z.object({
    id: z.string(),
    doc_code: z.string(),
    title: z.string(),
    platform: z.string(),
    source_group: z.object({
      id: z.string(),
      name: z.string(),
    }),
    source_url: z.string().url(),
    published_at: z.string(),
    updated_at: z.string().optional(),
    archived_at: z.string(),
    status: z.enum(["active", "deleted", "locked", "removed"]),
    ip_location: z.string().optional(),
    author_alias: z.literal("OP"),
    category: z.enum([
      "evidence",
      "discourse",
      "show_clip",
      "pr_watch",
      "uncategorized",
    ]),
    tags: z.array(z.string()).default([]),
    comment_strategy: z.string(),
    metrics: z.object({
      reply_count: z.number().optional(),
      like_count: z.number().optional(),
      archived_comments: z.number(),
    }),
    media_hashes: z.array(z.string()).default([]),
    summary: z.string().default(""),
  }),
});

const glossary = defineCollection({
  loader: glob({
    base: "../data/glossary",
    pattern: "**/*.md",
  }),
  schema: z.object({
    id: z.string(),
    term: z.string(),
    aliases: z.array(z.string()).default([]),
    kind: z.enum(["rhetoric", "slang", "concept"]),
    short_def: z.string(),
    first_seen: z.string().optional(),
    related_docs: z.array(z.string()).default([]),
    tags: z.array(z.string()).default([]),
  }),
});

const essays = defineCollection({
  loader: glob({
    base: "../data/essays",
    pattern: "**/*.md",
  }),
  schema: z.object({
    id: z.string(),
    title: z.string(),
    subtitle: z.string().optional(),
    published_at: z.string(),
    updated_at: z.string().optional(),
    author: z.string(),
    summary: z.string(),
    cited_docs: z.array(z.string()).default([]),
    related_terms: z.array(z.string()).default([]),
    tags: z.array(z.string()).default([]),
  }),
});

export const collections = { topics, corpus, glossary, essays };
