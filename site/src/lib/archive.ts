import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");

export interface TimelineEvent {
  id: string;
  date: string;
  date_precision: "year" | "month" | "day";
  track: "history" | "hhyq";
  title: string;
  summary: string;
  evidence_docs: string[];
  tags: string[];
}

export interface MediaAssetStats {
  totalCount: number;
  totalBytes: number;
  animatedCount: number;
}

export const TOPIC_DIMENSION_LABELS: Record<string, string> = {
  history: "历史考据",
  rhetoric: "话术拆解",
  pr_watch: "场外舆情",
  fact_check: "人设打假",
};

export const CATEGORY_LABELS: Record<string, string> = {
  evidence: "事件考据",
  discourse: "飞学话术",
  show_clip: "节目切片",
  pr_watch: "场外舆情",
  uncategorized: "未分类",
};

export const STATUS_LABELS: Record<string, string> = {
  active: "原帖存活",
  deleted: "原帖已删",
  locked: "原帖已锁",
  removed: "应要求撤稿",
};

export const GLOSSARY_KIND_LABELS: Record<string, string> = {
  rhetoric: "话术范式",
  concept: "核心概念",
  slang: "语境代称 / 黑话",
};

export const TRACK_LABELS: Record<string, string> = {
  history: "2006–2011 过往考据线",
  hhyq: "2026《后会友期》与场外舆情线",
};

export function withBase(pathname: string): string {
  const baseRaw = import.meta.env.BASE_URL || "/";
  const basePrefix =
    baseRaw === "/" ? "" : `/${baseRaw.replace(/^\/+|\/+$/g, "")}`;
  if (!pathname || pathname === "/") {
    return basePrefix ? `${basePrefix}/` : "/";
  }
  const cleanPath = pathname.startsWith("/") ? pathname : `/${pathname}`;
  return `${basePrefix}${cleanPath}`;
}

/**
 * Convert an Astro corpus entry id (e.g. "douban/2026-12/db-507464478") or doc_code ("DOC-DB-507464478")
 * into a stable short URL slug ("db-507464478").
 */
export function corpusSlugFromId(entryId: string): string {
  const base = entryId.split("/").pop() || entryId;
  return base.replace(/\.md$/i, "");
}

export function corpusHrefFromDocCode(docCode: string): string {
  const m = docCode.match(/^DOC-DB-(\d+)$/i);
  if (m && m[1]) {
    return withBase(`/corpus/db-${m[1]}`);
  }
  return withBase(`/corpus/${docCode.toLowerCase()}`);
}

export function formatIsoDateShort(iso: string): string {
  if (!iso) return "";
  return iso.slice(0, 16).replace("T", " ");
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function loadTimelineEvents(): TimelineEvent[] {
  const filePath = path.join(REPO_ROOT, "data/timeline/events.yaml");
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, "utf8");
  const parsed = parseYaml(raw) as { events?: TimelineEvent[] } | null;
  return Array.isArray(parsed?.events) ? parsed.events : [];
}

export function loadMediaStats(): MediaAssetStats {
  const filePath = path.join(REPO_ROOT, "data/manifest/media-map.json");
  if (!fs.existsSync(filePath)) {
    return { totalCount: 0, totalBytes: 0, animatedCount: 0 };
  }
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as {
    assets?: Record<string, { bytes?: number; is_animated?: boolean }>;
  };
  const assets = Object.values(raw.assets || {});
  return {
    totalCount: assets.length,
    totalBytes: assets.reduce((sum, item) => sum + (item.bytes || 0), 0),
    animatedCount: assets.filter((item) => item.is_animated).length,
  };
}
