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

export interface VolumeMeta {
  num: number;
  code: string;
  cn: string;
  title: string;
  subtitle: string;
  accent: string;
  soft: string;
  tint: string;
}

export const VOLUME_META: Record<number, VolumeMeta> = {
  1: {
    num: 1,
    code: "VOL. 01",
    cn: "卷一",
    title: "飞学总论：百变人设与反内耗主体性",
    subtitle: "先认清研究对象：动态履历如何诞生，左位红利如何运转",
    accent: "#FFE53B",
    soft: "#FFF3A8",
    tint: "#FFFCE8",
  },
  2: {
    num: 2,
    code: "VOL. 02",
    cn: "卷二",
    title: "核心技法：向上社交、危机免责与契约边界",
    subtitle: "三堂可直接抄笔记的高频实战课",
    accent: "#FF8AE2",
    soft: "#FFD4F5",
    tint: "#FFF4FC",
  },
  3: {
    num: 3,
    code: "VOL. 03",
    cn: "卷三",
    title: "经典大案：二十年同一套方法论",
    subtitle: "把所有单点招式放回真实时间轴与跨年对照",
    accent: "#4EE6B0",
    soft: "#BFF7E2",
    tint: "#F1FDF8",
  },
  4: {
    num: 4,
    code: "VOL. 04",
    cn: "卷四",
    title: "生态观察与关系清醒自测",
    subtitle: "收官特辑 · 给普通人的随身清单",
    accent: "#6BA3FF",
    soft: "#D1E3FF",
    tint: "#F2F7FF",
  },
};

export const TOPIC_DIMENSION_LABELS: Record<string, string> = {
  rhetoric: "叙事与位次",
  fact_check: "契约与履历",
  history: "时间线考据",
  pr_watch: "生态观察",
};

export const CATEGORY_LABELS: Record<string, string> = {
  evidence: "实锤证据",
  discourse: "深度讨论",
  show_clip: "节目切片",
  pr_watch: "公关舆情",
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

export function countReadableChars(markdown: string): number {
  const stripped = (markdown || "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/[#>*`~_\-|[\]()]/g, "")
    .replace(/\s+/g, "");
  return stripped.length;
}

export function estimateReadingMinutes(markdown: string): number {
  const chars = countReadableChars(markdown);
  return Math.max(1, Math.ceil(chars / 420));
}

export function countEmbeddedImages(markdown: string): number {
  return ((markdown || "").match(/!\[[^\]]*\]\([^)]*\)/g) || []).length;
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
