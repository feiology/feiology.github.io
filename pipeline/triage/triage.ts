import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import type { PipelinePaths } from "../shared/paths.js";

export type TriageSortKey = "likes" | "media" | "published" | "archived";

export interface CorpusTriageDoc {
  docCode: string;
  title: string;
  category: string;
  publishedAt: string;
  archivedAt: string;
  likeCount: number;
  archivedComments: number;
  mediaCount: number;
  mediaHashes: string[];
  tags: string[];
  filePath: string;
  citedByTopics: string[];
}

export interface TopicSummary {
  id: string;
  order: number;
  volume: number;
  title: string;
  evidenceDocs: string[];
}

export interface OrphanTopicRef {
  topicId: string;
  docCode: string;
}

export interface MissingMediaRef {
  docCode: string;
  hash: string;
}

export interface TriageReport {
  totalCorpus: number;
  citedCount: number;
  unassignedCount: number;
  categoryCounts: Record<string, number>;
  topics: TopicSummary[];
  unassignedDocs: CorpusTriageDoc[];
  uncategorizedDocs: CorpusTriageDoc[];
  orphanTopicRefs: OrphanTopicRef[];
  missingMediaRefs: MissingMediaRef[];
}

export interface TriageOptions {
  topicsDir?: string;
  sort?: TriageSortKey;
}

function parseFrontmatter(markdown: string): Record<string, unknown> {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match || !match[1]) return {};
  const parsed = parseYaml(match[1]);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>;
  }
  return {};
}

function walkMarkdownFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkMarkdownFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      results.push(full);
    }
  }
  return results.sort();
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

function compareDocs(
  a: CorpusTriageDoc,
  b: CorpusTriageDoc,
  sort: TriageSortKey
): number {
  if (sort === "media") {
    if (b.mediaCount !== a.mediaCount) return b.mediaCount - a.mediaCount;
    if (b.likeCount !== a.likeCount) return b.likeCount - a.likeCount;
    return b.publishedAt.localeCompare(a.publishedAt);
  }
  if (sort === "published") {
    const cmp = b.publishedAt.localeCompare(a.publishedAt);
    if (cmp !== 0) return cmp;
    return b.likeCount - a.likeCount;
  }
  if (sort === "archived") {
    const cmp = b.archivedAt.localeCompare(a.archivedAt);
    if (cmp !== 0) return cmp;
    return b.publishedAt.localeCompare(a.publishedAt);
  }
  // default: likes desc -> media desc -> published desc
  if (b.likeCount !== a.likeCount) return b.likeCount - a.likeCount;
  if (b.mediaCount !== a.mediaCount) return b.mediaCount - a.mediaCount;
  return b.publishedAt.localeCompare(a.publishedAt);
}

export function buildTriageReport(
  paths: PipelinePaths,
  options?: TriageOptions
): TriageReport {
  const topicsDir =
    options?.topicsDir !== undefined
      ? path.resolve(paths.rootDir, options.topicsDir)
      : path.join(paths.rootDir, "data", "topics");
  const sort: TriageSortKey = options?.sort ?? "likes";

  const topicFiles = walkMarkdownFiles(topicsDir);
  const topics: TopicSummary[] = [];
  const docToTopics = new Map<string, string[]>();

  for (const file of topicFiles) {
    const fm = parseFrontmatter(fs.readFileSync(file, "utf8"));
    const id = asString(fm.id, path.basename(file, ".md"));
    const evidenceDocs = asStringArray(fm.evidence_docs);
    topics.push({
      id,
      order: asNumber(fm.order, 999),
      volume: asNumber(fm.volume, 1),
      title: asString(fm.title, id),
      evidenceDocs,
    });
    for (const code of evidenceDocs) {
      const list = docToTopics.get(code) ?? [];
      list.push(id);
      docToTopics.set(code, list);
    }
  }
  topics.sort((a, b) => a.order - b.order);

  const mediaMapHashes = new Set<string>();
  let hasMediaMap = false;
  if (fs.existsSync(paths.mediaMapFile)) {
    hasMediaMap = true;
    try {
      const rawMap = JSON.parse(
        fs.readFileSync(paths.mediaMapFile, "utf8")
      ) as { assets?: Record<string, unknown> };
      for (const hash of Object.keys(rawMap.assets ?? {})) {
        mediaMapHashes.add(hash);
      }
    } catch {
      hasMediaMap = false;
    }
  }

  const corpusFiles = walkMarkdownFiles(paths.corpusDir);
  const corpusDocs: CorpusTriageDoc[] = [];
  const corpusCodes = new Set<string>();
  const categoryCounts: Record<string, number> = {};
  const missingMediaRefs: MissingMediaRef[] = [];

  for (const file of corpusFiles) {
    const fm = parseFrontmatter(fs.readFileSync(file, "utf8"));
    const docCode = asString(fm.doc_code, path.basename(file, ".md"));
    const category = asString(fm.category, "uncategorized") || "uncategorized";
    const metrics =
      fm.metrics && typeof fm.metrics === "object" && !Array.isArray(fm.metrics)
        ? (fm.metrics as Record<string, unknown>)
        : {};
    const mediaHashes = asStringArray(fm.media_hashes);
    const citedByTopics = docToTopics.get(docCode) ?? [];

    corpusCodes.add(docCode);
    categoryCounts[category] = (categoryCounts[category] ?? 0) + 1;

    if (hasMediaMap) {
      for (const hash of mediaHashes) {
        if (!mediaMapHashes.has(hash)) {
          missingMediaRefs.push({ docCode, hash });
        }
      }
    }

    corpusDocs.push({
      docCode,
      title: asString(fm.title, "(无标题)"),
      category,
      publishedAt: asString(fm.published_at, ""),
      archivedAt: asString(fm.archived_at, ""),
      likeCount: asNumber(metrics.like_count, 0),
      archivedComments: asNumber(metrics.archived_comments, 0),
      mediaCount: mediaHashes.length,
      mediaHashes,
      tags: asStringArray(fm.tags),
      filePath: path.relative(paths.rootDir, file),
      citedByTopics,
    });
  }

  const orphanTopicRefs: OrphanTopicRef[] = [];
  for (const topic of topics) {
    for (const code of topic.evidenceDocs) {
      if (!corpusCodes.has(code)) {
        orphanTopicRefs.push({ topicId: topic.id, docCode: code });
      }
    }
  }

  const unassignedDocs = corpusDocs
    .filter((doc) => doc.citedByTopics.length === 0)
    .sort((a, b) => compareDocs(a, b, sort));

  const uncategorizedDocs = corpusDocs.filter(
    (doc) => doc.category === "uncategorized"
  );

  return {
    totalCorpus: corpusDocs.length,
    citedCount: corpusDocs.length - unassignedDocs.length,
    unassignedCount: unassignedDocs.length,
    categoryCounts,
    topics,
    unassignedDocs,
    uncategorizedDocs,
    orphanTopicRefs,
    missingMediaRefs,
  };
}

export function formatTriageReport(
  report: TriageReport,
  limit = 20
): string {
  const lines: string[] = [];
  lines.push("================================================================");
  lines.push("  FEIOLOGY CORPUS TRIAGE REPORT · 归档分拣与新帖编入巡检");
  lines.push("================================================================");
  lines.push(
    `Total archived: ${report.totalCorpus} | Cited in handbook: ${report.citedCount} | Unassigned (待编入新帖): ${report.unassignedCount}`
  );

  const catSummary = Object.entries(report.categoryCounts)
    .sort((a, b) => b[1] - a[1])
    .map(([cat, cnt]) => `${cat}=${cnt}`)
    .join(", ");
  if (catSummary) {
    lines.push(`Categories: ${catSummary}`);
  }

  lines.push("");
  lines.push("Handbook coverage by lesson:");
  for (const t of report.topics) {
    const num = String(t.order).padStart(2, "0");
    lines.push(
      `  [Vol.${t.volume} / L${num}] ${t.evidenceDocs.length} docs — ${t.title} (${t.id})`
    );
  }

  const shown = report.unassignedDocs.slice(0, Math.max(0, limit));
  lines.push("");
  lines.push(
    `Top ${shown.length} of ${report.unassignedCount} unassigned posts (待编入新帖):`
  );
  if (shown.length === 0) {
    lines.push("  (All archived posts are already cited in handbook lessons.)");
  } else {
    for (const [idx, doc] of shown.entries()) {
      const rank = String(idx + 1).padStart(2, "0");
      const date = doc.publishedAt ? doc.publishedAt.slice(0, 10) : "----------";
      lines.push(
        `  ${rank}. ${doc.docCode} | ${String(doc.likeCount).padStart(4, " ")} 赞 | ${String(doc.mediaCount).padStart(2, " ")} 图 | ${String(doc.archivedComments).padStart(3, " ")} 评 | ${date} | [${doc.category}] ${doc.title}`
      );
    }
  }

  lines.push("");
  lines.push("Health checks:");
  lines.push(`  - Orphan topic citations: ${report.orphanTopicRefs.length}`);
  for (const ref of report.orphanTopicRefs) {
    lines.push(`      * topic=${ref.topicId} cites missing ${ref.docCode}`);
  }
  lines.push(`  - Uncategorized corpus docs: ${report.uncategorizedDocs.length}`);
  lines.push(`  - Missing media-map refs: ${report.missingMediaRefs.length}`);
  lines.push("================================================================");

  return lines.join("\n");
}
