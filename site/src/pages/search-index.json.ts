import type { APIRoute } from "astro";
import { getCollection } from "astro:content";
import {
  TOPIC_DIMENSION_LABELS,
  corpusSlugFromId,
  loadTimelineEvents,
  withBase,
} from "../lib/archive";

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
      .map((entry) => ({
        type: "topic",
        badge: `专题 ${String(entry.data.order).padStart(2, "0")} · ${TOPIC_DIMENSION_LABELS[entry.data.dimension] || entry.data.dimension}`,
        title: entry.data.title,
        url: withBase(`/topics/${entry.data.id}`),
        date: entry.data.updated_at,
        text: `${entry.data.thesis}\n${entry.body || ""}`,
      })),
    ...corpus.map((entry) => ({
      type: "corpus",
      badge: entry.data.doc_code,
      title: entry.data.title,
      url: withBase(`/corpus/${corpusSlugFromId(entry.id)}`),
      date: entry.data.published_at.slice(0, 10),
      text: (entry.body || "").replace(/!\[[^\]]*\]\([^)]*\)/g, "").slice(0, 12000),
    })),
    ...glossary.map((entry) => ({
      type: "glossary",
      badge: "词典",
      title: `${entry.data.term}${entry.data.aliases.length ? `（${entry.data.aliases.join(" / ")}）` : ""}`,
      url: withBase(`/glossary/${entry.data.id}`),
      date: entry.data.first_seen || "",
      text: `${entry.data.short_def}\n${entry.body || ""}`,
    })),
    ...timeline.map((evt) => ({
      type: "timeline",
      badge: evt.date,
      title: evt.title,
      url: withBase("/timeline"),
      date: evt.date,
      text: `${evt.summary} ${evt.tags.join(" ")} ${evt.evidence_docs.join(" ")}`,
    })),
  ];

  return new Response(JSON.stringify(docs), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
    },
  });
};
