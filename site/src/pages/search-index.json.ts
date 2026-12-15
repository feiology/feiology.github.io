import type { APIRoute } from "astro";
import { getCollection } from "astro:content";
import {
  TOPIC_DIMENSION_LABELS,
  corpusSlugFromId,
  loadTimelineEvents,
  withBase,
} from "../lib/archive";

function cleanExcerpt(raw: string, maxLen: number): string {
  return (raw || "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/[#>*`~_\-|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

export const GET: APIRoute = async () => {
  const [topics, corpus, glossary] = await Promise.all([
    getCollection("topics"),
    getCollection("corpus"),
    getCollection("glossary"),
  ]);
  const timeline = loadTimelineEvents();

  const docs = [
    ...topics
      .filter((t) => t.data.status === "published")
      .sort((a, b) => a.data.order - b.data.order)
      .map((entry) => ({
        type: "topic",
        badge: `第 ${String(entry.data.order).padStart(2, "0")} 卷宗 · ${TOPIC_DIMENSION_LABELS[entry.data.dimension] || entry.data.dimension}`,
        title: entry.data.title,
        url: withBase(`/topics/${entry.data.id}`),
        date: entry.data.updated_at,
        text: `${entry.data.thesis} ${cleanExcerpt(entry.body || "", 1800)}`,
      })),
    ...glossary.map((entry) => ({
      type: "glossary",
      badge: "术语索引",
      title: `${entry.data.term}${entry.data.aliases.length ? `（${entry.data.aliases.join(" / ")}）` : ""}`,
      url: withBase(`/glossary/${entry.data.id}`),
      date: entry.data.first_seen || "",
      text: `${entry.data.short_def} ${cleanExcerpt(entry.body || "", 400)}`,
    })),
    ...timeline.map((evt) => ({
      type: "timeline",
      badge: `纪年 · ${evt.date}`,
      title: evt.title,
      url: withBase("/timeline"),
      date: evt.date,
      text: `${evt.summary} ${evt.tags.join(" ")} ${evt.evidence_docs.join(" ")}`,
    })),
    ...corpus.map((entry) => ({
      type: "corpus",
      badge: entry.data.doc_code,
      title: entry.data.title,
      url: withBase(`/corpus/${corpusSlugFromId(entry.id)}`),
      date: entry.data.published_at.slice(0, 10),
      text: `${entry.data.summary || ""} ${entry.data.tags.join(" ")} ${cleanExcerpt(entry.body || "", 450)}`.trim(),
    })),
  ];

  return new Response(JSON.stringify(docs), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
    },
  });
};
