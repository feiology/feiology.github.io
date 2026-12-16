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

export interface ArchiveThemeMeta {
  key: string;
  label: string;
  code: string;
  summary: string;
  topicId: string;
  volume: number;
}

export const ARCHIVE_THEMES: ArchiveThemeMeta[] = [
  {
    key: "公共言行与立场",
    label: "公共言行与立场",
    code: "TH-01",
    summary: "2020-07-01 建党日配文乌龙、关注方方、2024 邱晨同游与年会合影、2012-05-20 现役拉萨边防精准定位，及 2016-08-22 IG 摘发龙应台《不相信》留档。",
    topicId: "public-stance-and-boundaries",
    volume: 1,
  },
  {
    key: "未成年人与公序良俗",
    label: "未成年人与公序良俗",
    code: "TH-02",
    summary: "《1219》2012 中新网/网易娱乐采访与 2015 公众号追更原件、早年无证驾驶自述及「公安大学名额」公开采访。",
    topicId: "public-stance-and-boundaries",
    volume: 1,
  },
  {
    key: "履历与服役核查",
    label: "履历与服役核查",
    code: "TH-03",
    summary: "2004 军校委培政策对照、北大非学历研修班、2011 入伍与退役口径冲突、2012–2017 海外出境记录、「209 场全团总场次」核验及多版本家境/生日。",
    topicId: "schrodinger-bio",
    volume: 1,
  },
  {
    key: "司法与契约",
    label: "司法与契约",
    code: "TH-04",
    summary: "中国裁判文书网 29 起公开诉讼索引、2017 三起欠款败诉与「禁止反言」判决，及 2022 署名异常/挂断法院电话裁定。",
    topicId: "court-records-and-persona",
    volume: 2,
  },
  {
    key: "舆情与水军",
    label: "舆情与水军",
    code: "TH-05",
    summary: "AI 批量控评群记录、B 站同分钟矩阵与双 UP 共用商务号、飞瓜四等分受众、误入漫画超话、路人连签 2 天及「自晒照称 AI」。",
    topicId: "pr-and-public-opinion",
    volume: 2,
  },
  {
    key: "二十年时间线考据",
    label: "二十年时间线考据",
    code: "TH-06",
    summary: "2006–2011 贴吧与媒体原档还原「如日中天」时间账本、2011-08-28 当日互取关，及 2020《王牌对王牌》跨年对照。",
    topicId: "rurizhongtian",
    volume: 3,
  },
  {
    key: "节目文本与叙事分析",
    label: "节目文本与叙事分析",
    code: "TH-07",
    summary: "《后会友期》剪辑花字对照、公开对话中的话术结构与叙事机制分析，及小组深度长文留存。",
    topicId: "hhyq-rhetoric-suppression",
    volume: 4,
  },
];

export const ARCHIVE_THEME_KEYS = ARCHIVE_THEMES.map((t) => t.key);

export const TOPIC_AUTO_THEMES: Record<string, string[]> = {
  "public-stance-and-boundaries": ["公共言行与立场", "未成年人与公序良俗"],
  "schrodinger-bio": ["履历与服役核查"],
  "court-records-and-persona": ["司法与契约"],
  "pr-and-public-opinion": ["舆情与水军"],
  rurizhongtian: ["二十年时间线考据"],
  "from-swj-to-lina": ["二十年时间线考据"],
  "hhyq-rhetoric-suppression": ["节目文本与叙事分析"],
  "upward-social-climbing": ["节目文本与叙事分析"],
  "male-gaze-power-play": ["节目文本与叙事分析"],
};

export const VOLUME_META: Record<number, VolumeMeta> = {
  1: {
    num: 1,
    code: "VOL. 01",
    cn: "卷一",
    title: "公共底线与履历核查",
    subtitle: "公共言行、服役纪律、未成年人保护导向与学历/履历公开留档对照",
    accent: "#1E3A5F",
    soft: "#DCE6F2",
    tint: "#F4F7FB",
  },
  2: {
    num: 2,
    code: "VOL. 02",
    cn: "卷二",
    title: "司法记录与舆情生态",
    subtitle: "中国裁判文书网 29 起公开诉讼、契约履约记录与跨平台异常舆情观察",
    accent: "#1B5E5A",
    soft: "#D7EAE8",
    tint: "#F3F9F8",
  },
  3: {
    num: 3,
    code: "VOL. 03",
    cn: "卷三",
    title: "二十年时间线与跨年对照",
    subtitle: "2006–2026 公开旧帖、媒体原稿与跨年同类争议时间轴核验",
    accent: "#8A5A2B",
    soft: "#EFE3D4",
    tint: "#FBF8F3",
  },
  4: {
    num: 4,
    code: "VOL. 04",
    cn: "卷四",
    title: "节目文本与公共话术分析",
    subtitle: "公开节目原片逐帧对照、叙事机制与互动边界分析",
    accent: "#475569",
    soft: "#E2E8F0",
    tint: "#F8FAFC",
  },
};

export const TOPIC_DIMENSION_LABELS: Record<string, string> = {
  rhetoric: "文本与话术",
  fact_check: "事实与合规核查",
  history: "时间线考据",
  pr_watch: "舆情与生态",
};

export const CATEGORY_LABELS: Record<string, string> = {
  evidence: "一手实证",
  discourse: "深度分析",
  show_clip: "节目原片",
  pr_watch: "舆情观察",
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
  concept: "分析概念",
  slang: "社区术语解码",
};

export const TRACK_LABELS: Record<string, string> = {
  history: "2004–2024 历史公开留档线",
  hhyq: "2026 节目播出与全网舆情线",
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
