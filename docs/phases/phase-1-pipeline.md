# Phase 1 详细设计：豆瓣一键归档与本地清洗管线

> 适用目标：豆瓣「一直下小雪」小组（`https://www.douban.com/group/766393/`）及通用豆瓣小组帖子
> 对应数据契约：[`docs/DATA_SCHEMA.md`](../DATA_SCHEMA.md) & [`pipeline/shared/types.ts`](../../pipeline/shared/types.ts)

---

## 1. 目标小组实测 DOM 契约（2026-12-02 实地验证）

油猴脚本解析豆瓣帖子页（`https://www.douban.com/group/topic/<topic_id>/`）时，严格参照以下已验证的 DOM 结构：

| 信息项 | DOM 选择器 / 获取方式 | 关键注意事项 |
| :--- | :--- | :--- |
| **小组信息** | 侧边栏 `.group-item .title a` 或页面面包屑 | 提取小组 ID（如 `766393`）与名称 |
| **帖子标题** | `#content h1` | 去除首尾空白 |
| **发帖人** | `.topic-doc .from a` | 提取 `href` 中的用户标识与文本昵称（仅存 `raw/`） |
| **发布/编辑/IP** | `.topic-doc .topic-meta` | `span.create-time`、`span.update-time`（可选）、`span.ip-location` |
| **帖子正文** | `#link-report .rich-content.topic-richtext` | 按顺序遍历段落、图片与链接卡片 |
| **正文图片** | `img.dou-preview-image` | **实测为签名 URL**（`nenya*.doubanio.com/...?sa_cv=...&sa_ct=...`），优先取 `data-original-url` / `src`，必须即时下载 |
| **内嵌链接卡片** | `.link-card-cover` / `.link-card-title` / `.link-card-desc` / `.link-card-source` | 转为结构化 `link_card` 块保留标题与目标链接 |
| **最赞回复** | `ul.popular-bd > li` | 标题为 `.popular-hd`；无最赞回复时此节点不存在 |
| **普通评论** | `ul.topic-reply > li.comment-item.reply-item` | **严禁**只选 `#comments li`（会与 `ul.popular-bd` 重复计数） |
| **评论元数据** | `li[data-cid][data-author-id]` | 作者 `.bg-img-green > h4 a`；OP 标记 `span.topic-author-icon`；时间与 IP 合在 `span.pubtime`（需正则拆分时间与末尾属地） |
| **评论正文** | `.reply-content .markdown` | 保留段落换行 |
| **引用楼层** | `.reply-quote > .reply-quote-content[data-author-id][data-ref-cid]` | 文本取 `span.short.ref-content`（如有展开全文节点优先取完整文本）；被引用作者取 `span.pubdate a` |
| **评论图片/GIF** | `.comment-photos .cmt-img` | 优先取 `data-original-url` / `data-photo-url`（签名 `nenya*.doubanio.com` 原图），降级取 `src`；含 `.image-gif-container[data-render-type="video"]` 时标记 `is_gif_hint: true` |
| **点赞与楼主赞过** | `a.comment-vote` + `.reaction-text` | 从 `赞 (625)` / `已赞 (552)` 正则提取数字；存在 `.reaction-text` 含 `楼主赞过` 时 `op_liked = true` |
| **只看楼主视图** | `https://www.douban.com/group/topic/<id>/?author=1` | 若楼主回复超过 100 条，继续按 `?author=1&start=100` 翻页 |
| **已注销用户** | 作者文本为 `该用户已注销` 或缺失主页链接 | 标记 `is_deactivated: true`，清洗后统一展示为 `已注销用户` |

---

## 2. 油猴脚本行为规范（`pipeline/userscript/douban-feiology.user.js`）

### 2.1 匹配与 UI
- `@match https://www.douban.com/group/topic/*`
- `@grant GM_xmlhttpRequest`、`@connect 127.0.0.1`、`@connect localhost`
- 在页面右下角/右上角注入极简悬浮控制条（学术灰白风格，不遮挡阅读）：
  - **分类快选下拉框**：`未分类` / `事件考据 (evidence)` / `飞学话术 (discourse)` / `节目切片 (show_clip)` / `场外舆情 (pr_watch)`
  - **高赞阈值微调**：默认 `20`（除“最赞回复”与“楼主回应”外，第 1 页中点赞数 ≥ 阈值的热评也一并收录）
  - **主按钮**：`归档到 feiology`
  - **状态提示**：实时展示进度（`解析正文 -> 拉取只看楼主 (1/1) -> 发送至本地服务 -> 已归档 DOC-DB-xxxx`）。

### 2.2 采集节拍与安全风控
1. **第 1 步（零额外请求）**：直接解析当前已打开的第 1 页 DOM，拿到正文、图片、`ul.popular-bd` 最赞回复、第 1 页高赞热评；
2. **第 2 步（拉取只看楼主）**：
   - 使用页面同源 `fetch('/group/topic/<id>/?author=1', { credentials: 'include' })` 抓取 HTML 并用 `DOMParser` 解析；
   - 若 `?author=1` 存在下一页（`.paginator .next a`），**每页随机延迟 2000–4000ms** 后再请求，单帖最多翻 10 页（安全熔断）；
   - 如检测到返回页包含验证码或登录跳转，立即中止翻页并提示用户，不重试硬撞。
3. **第 3 步（数据投递与离线降级）**：
   - 通过 `GM_xmlhttpRequest` POST 完整 `RawDoubanTopicBundle` 到 `http://127.0.0.1:43123/api/ingest/douban`；
   - 若本地服务未启动（连接拒绝），自动弹出提示并提供**“下载原始 JSON 文件”**降级按钮，避免白抓。

---

## 3. 本地接收与媒体即时下载服务（`pipeline/receiver/`）

### 3.1 HTTP 接口协议
监听 `127.0.0.1:43123`（可通过 `.env` 配置），仅接受本机请求；CORS `Access-Control-Allow-Origin` 仅放行 `https://www.douban.com`：

- **`GET /health`**
  - 返回 `200 OK`：`{ "ok": true, "service": "feiology-receiver", "version": "0.1.0" }`
- **`POST /api/ingest/douban`**
  - Request Body：`RawDoubanTopicBundle`（JSON，体积上限放宽至 `20MB`）
  - 处理流水线（串行可靠执行）：
    1. 用 `zod` 校验请求体基本结构；
    2. 原样写入 `raw/douban/<topic_id>/<YYYYMMDD-HHmmss>.raw.json`；
    3. 遍历 `media_candidates`，并发度限制为 **3**，携带请求头：
       - `Referer: https://www.douban.com/`
       - `User-Agent: <常规桌面 Chrome UA>`
       下载图片二进制数据；
    4. 调用媒体处理器（`sharp`）：
       - 动图（GIF / animated WebP）：直接保留原格式；
       - 静态图：检测宽高，若 `height / width > 2.5`（长截图）则 `resize({ width: 1200, withoutEnlargement: true })`，否则 `resize({ width: 1920, height: 1920, fit: 'inside', withoutEnlargement: true })`，转码为 `webp({ quality: 82 })`；
       - 计算输出 Buffer 的 `SHA-256` 前 12 位作为文件名，若 `local-media/<hash>.<ext>` 已存在则跳过写入（幂等去重）；
       - 更新 `data/manifest/media-map.json`；
    5. 自动调用清洗器（`pipeline/cleaner`）生成/更新 `data/corpus/douban/YYYY-MM/db-<topic_id>.md` 与 `data/manifest/index.json`；
  - Response `200 OK`：
    ```json
    {
      "ok": true,
      "doc_code": "DOC-DB-507464478",
      "output_file": "data/corpus/douban/2026-12/db-507464478.md",
      "media": { "total": 6, "downloaded": 6, "deduplicated": 0, "failed": 0 },
      "comments": { "popular": 5, "op": 8, "high_like": 12 }
    }
    ```

---

## 4. 清洗器、脱敏与校验规范（`pipeline/cleaner/`）

1. **支持离线重跑**：`pnpm clean` 可扫描 `raw/douban/` 下每个帖子的最新快照重新生成所有 Markdown（复用 `data/manifest/media-map.json`，不触发网络请求）。
2. **A 级强脱敏算法**：
   - 维护当前帖子内的 `Map<rawAuthorId, alias>`：
     - 若 `author_id === topic.author.id` -> `"OP"`；
     - 若 `is_deactivated === true` -> `"已注销用户"`；
     - 其余按首次出现顺序（依次遍历 `popular` -> `op_replies` -> `high_like` 及其 `quote.author_id`）分配 `"评论者 #001"`, `"评论者 #002"`...
   - 额外安全扫描：清洗完 Markdown 后检查是否意外残留 `douban.com/people/` 链接或非 OP 原作者的原始昵称（单元测试强制断言）。
3. **评论去重与分组规则**：
   - 同一 `cid` 同时出现在“最赞回复”和“楼主回应/首页高赞”时，优先保留在 **最赞回复**（并标注 `OP` 徽章）或 **楼主回应** 中，不重复渲染同一条评论。
4. **校验命令（`pnpm validate`）**：
   - 遍历 `data/corpus/**/*.md`，解析 YAML Frontmatter 并通过 `zod` 严格校验；
   - 校验每篇 Markdown 中引用的 `media://<file>` 均已在 `data/manifest/media-map.json` 中登记；
   - 校验无 `douban.com/people/` 隐私链接泄露。

---

## 5. Teamwork 并行分工建议（Phase 1）

启动 `/teamwork` 时，可按以下 3 个低耦合边界并行推进，共享 `pipeline/shared/types.ts`：

| 角色 | 负责目录 | 独立交付物 |
| :--- | :--- | :--- |
| **Worker 1：采集端开发** | `pipeline/userscript/` | `douban-feiology.user.js` + 安装使用说明 |
| **Worker 2：本地接收与媒体管线** | `pipeline/receiver/` | HTTP 服务 + 签名图即时下载 + `sharp` WebP/去重 + `media-map.json` 维护 |
| **Worker 3：清洗、脱敏与校验测试** | `pipeline/cleaner/` | 强脱敏 Markdown 生成器 + `index.json` 维护 + `pnpm validate` + 单元测试与真实样本 fixture |
