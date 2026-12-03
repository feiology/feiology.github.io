# feiology 数据结构契约（Data Schema）

> 本文档是采集脚本、本地接收服务、清洗管线与静态建站的**唯一数据契约**。所有对应 TypeScript 类型同步定义在 `pipeline/shared/types.ts`。

---

## 1. 原始采集包：`RawDoubanTopicBundle`

- **产生方**：`pipeline/userscript/`（豆瓣油猴脚本）或 Phase 2 批量采集器
- **消费方**：`pipeline/receiver/` -> 落盘至 `raw/douban/<topic_id>/<YYYYMMDD-HHmmss>.raw.json`（Git Ignored）
- **设计原则**：保留完整原始字段，不做脱敏，不做删减，方便未来离线重跑清洗。

| 字段 | 类型 | 必填 | 说明 |
| :--- | :--- | :---: | :--- |
| `schema_version` | `"1.0"` | 是 | 原始包协议版本 |
| `platform` | `"douban"` | 是 | 来源平台标识（预留 `weibo` / `xiaohongshu` 等扩展） |
| `captured_at` | `string` (ISO 8601) | 是 | 采集时间戳，如 `2026-12-02T22:30:00+08:00` |
| `capture_mode` | `"userscript" \| "playwright"` | 是 | 采集方式 |
| `group` | `object` | 是 | `{ id: "766393", name: "一直下小雪", url: "..." }` |
| `topic` | `object` | 是 | 帖子本体信息（见下表） |
| `comments` | `object` | 是 | 评论集合（区分 `popular` 最赞、`op_replies` 楼主回应、`high_like` 额外高赞） |
| `media_candidates` | `RawMediaCandidate[]` | 是 | 本帖及评论中提取到的所有图片/动图清单（供 receiver 即时下载） |

### `topic` 核心子字段
- `id`: 豆瓣帖子数字 ID（字符串，如 `"507464478"`）
- `url`: 规范化原帖 URL（去除 `?_spm_id=...` 等追踪参数，如 `"https://www.douban.com/group/topic/507464478/"`）
- `title`: 帖子标题
- `tab_hint`: 采集时可选传入的分类提示（如 `"不得不看"` / `"飞学王道"` / `"碟言碟语"`，留空则清洗时设为 `"uncategorized"`）
- `author`: `{ id: string, name: string, url?: string }`（仅存 `raw/`）
- `published_at`: 原帖发布时间字符串（如 `"2026-12-02 15:10:22"`）
- `updated_at`: 可选，编辑时间
- `ip_location`: 可选，发帖 IP 属地（如 `"上海"`）
- `body_html`: 原始正文 HTML（`#link-report .rich-content.topic-richtext`）
- `body_blocks`: 结构化正文块数组（按顺序保留段落文本、图片占位 `media_ref`、引用卡片 `link_card`）
- `metrics`: `{ reply_count?: number, like_count?: number, collect_count?: number, repost_count?: number }`

### `RawComment` 核心子字段
- `cid`: 评论 ID（`data-cid`）
- `author`: `{ id: string, name: string, is_op: boolean, is_deactivated?: boolean }`
- `published_at`: 发布时间
- `ip_location`: 可选，IP 属地
- `like_count`: 点赞数（整数）
- `op_liked`: `boolean`（是否含 `楼主赞过` 标记）
- `text`: 评论纯文本
- `quote`: 可选，引用楼层 `{ ref_cid?: string, author_id?: string, author_name?: string, text: string }`
- `media_refs`: `string[]`（评论附带图片的 `media_id` 引用列表）
- `bucket`: `"popular" | "op" | "high_like"`（归属来源桶，同一 `cid` 在清洗时去重并合并标记）

---

## 2. 清洗后公开语料：`data/corpus/douban/YYYY-MM/db-<topic_id>.md`

- **产生方**：`pipeline/cleaner/`
- **消费方**：Git 主仓存储 + Phase 3 Astro Content Collections + Pagefind 搜索
- **文件命名**：按**原帖发布年月**分目录，如 `data/corpus/douban/2026-12/db-507464478.md`。

### YAML Frontmatter 契约

```yaml
---
id: "douban_topic_507464478"
doc_code: "DOC-DB-507464478"
title: "帖子标题"
platform: "douban"
source_group:
  id: "766393"
  name: "一直下小雪"
source_url: "https://www.douban.com/group/topic/507464478/"
published_at: "2026-12-02T15:10:22+08:00"
updated_at: "2026-12-02T16:05:00+08:00"   # 可选
archived_at: "2026-12-02T22:30:00+08:00"
status: "active"                          # active | deleted | locked | removed
ip_location: "上海"                       # 可选
author_alias: "OP"                        # 强制强脱敏，固定为 OP
category: "evidence"                      # evidence | discourse | show_clip | pr_watch | uncategorized
tags:
  - "后会友期"
  - "飞学"
comment_strategy: "popular_and_op"        # 固定反映 2-A 策略：最赞 + 高赞 + 楼主
metrics:
  reply_count: 553
  like_count: 120
  archived_comments: 28
media_hashes:                             # 本帖实际引用的去重媒体哈希列表
  - "a1b2c3d4e5f6.webp"
summary: ""                               # 人工或后续补充的一句话摘要
---
```

### Markdown 正文结构规范

```markdown
## 正文

（按原帖顺序渲染段落文本、引用的外链卡片，以及归档后的稳定图片引用：）

![原帖配图 1](media://a1b2c3d4e5f6.webp)

---

## 精选评论归档

### 最赞回复

> **[#1] 评论者 #001** · `2026-12-02 16:51` · 广东 · 👍 625 · `楼主赞过`
>
> > 引用 **评论者 #004**：被引用楼层的简短上下文...
>
> 评论正文内容...

### 楼主回应（只看楼主）

> **[OP] OP** · `2026-12-02 17:10` · 上海 · 👍 48
>
> 楼主补充说明...

### 其他高赞热评

> **[#2] 评论者 #012** · `2026-12-02 17:30` · 北京 · 👍 89
>
> 高赞评论正文...
```

> **图片路径说明**：Markdown 中统一写入 `media://<filename>`（例如 `media://a1b2c3d4e5f6.webp`）。Phase 3 Astro 构建时由自定义 remark 插件统一替换为 `MEDIA_BASE_URL/<filename>`（本地预览指向本地目录，生产指向 `https://media.feiology.org/<filename>`），确保语料本身与具体图床域名完全解耦。

---

## 3. 去重与媒体索引：`data/manifest/`

### 3.1 `data/manifest/index.json`（语料去重与增量索引）
用于防止重复归档、追踪帖子状态演变（如 `active` -> `deleted`）：

```json
{
  "schema_version": "1.0",
  "updated_at": "2026-12-02T22:35:00+08:00",
  "items": {
    "douban_topic_507464478": {
      "doc_code": "DOC-DB-507464478",
      "file": "data/corpus/douban/2026-12/db-507464478.md",
      "source_url": "https://www.douban.com/group/topic/507464478/",
      "title": "帖子标题",
      "status": "active",
      "first_archived_at": "2026-12-02T22:30:00+08:00",
      "last_archived_at": "2026-12-02T22:30:00+08:00",
      "capture_count": 1
    }
  }
}
```

### 3.2 `data/manifest/media-map.json`（媒体防炸与去重映射）
以**规范化后的原图标识**（如豆瓣图片路径 `p123456789`，剥离会过期的 `sa_cv`/`sa_ct` 查询参数）或内容哈希作为索引：

```json
{
  "schema_version": "1.0",
  "updated_at": "2026-12-02T22:35:00+08:00",
  "assets": {
    "a1b2c3d4e5f6.webp": {
      "sha256_12": "a1b2c3d4e5f6",
      "ext": "webp",
      "mime": "image/webp",
      "width": 1080,
      "height": 1440,
      "bytes": 142310,
      "is_animated": false,
      "source_keys": [
        "douban:group_topic:p123456789"
      ],
      "synced_to_r2": false,
      "first_seen_at": "2026-12-02T22:30:00+08:00"
    }
  }
}
```

---

## 4. 研究与编辑类内容契约（Phase 3 启用，预留定义）

### 4.1 飞学词典：`data/glossary/<slug>.md`
```yaml
---
id: "feixue-term-slug"
term: "词条主名称"
aliases:
  - "同义词或组内代称"
kind: "rhetoric"              # rhetoric（话术范式）| slang（语境黑话/代称）| concept（核心概念）
short_def: "一句话释义（用于正文内链悬浮预览）"
first_seen: "2026-11"
related_docs:
  - "DOC-DB-507464478"
tags:
  - "话术拆解"
---
```

### 4.2 事件时间线：`data/timeline/events.yaml`
```yaml
events:
  - id: "evt-2026-11-18-group-created"
    date: "2026-11-18"
    date_precision: "day"     # year | month | day
    track: "hhyq"             # history（历史考据线）| hhyq（《后会友期》与场外舆情线）
    title: "事件节点标题"
    summary: "客观中立的事件摘要。"
    evidence_docs:
      - "DOC-DB-507464478"
    tags:
      - "舆情节点"
```

### 4.3 深度分析长文：`data/essays/<slug>.md`
```yaml
---
id: "essay-slug"
title: "深度分析标题"
subtitle: "副标题（可选）"
published_at: "2026-12-10"
updated_at: "2026-12-10"
author: "feiology 编辑部"
summary: "文章核心论点摘要"
cited_docs:
  - "DOC-DB-507464478"
related_terms:
  - "feixue-term-slug"
tags:
  - "话术分析"
---
```
