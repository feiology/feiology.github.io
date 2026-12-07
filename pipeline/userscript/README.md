# feiology 豆瓣小组采集油猴脚本（Userscript）

`pipeline/userscript/douban-feiology.user.js`（当前 `v0.3.0`）是 feiology 的浏览器端采集脚本，支持**单帖归档**与**小组/精华/组内搜索结果页低速批量归档**两种模式：

- **单帖模式**（`https://www.douban.com/group/topic/*`）：直接解析当前帖子正文、签名原图、最赞/高赞评论及 `?author=1` 楼主回应，投递至本地接收服务（支持离线下载 `.raw.json` 降级）。
- **批量模式**（`https://www.douban.com/group/<id>/`、`?type=elite` 精华页、`/discussion` 翻页列表，以及 `/group/search?cat=1013&group=<id>&q=...` 组内搜索结果页）：自动查询本地 `GET /api/archived-ids` 标记「已归档」帖子，为每行注入复选框；内置**暗语/关键词多词过滤器（`|` 分隔）、最低回应数门槛**与一键快选胶囊（`💧水军/公关`、`⚖️文书/法学`），支持「勾选命中项」或「全选未归档」（自动跳过已归档及组务/闲聊/直播楼）并以 **6–12 秒随机间隔** 顺序低速归档，随时可点「停止」，触发风控（401/403/429/登录/验证码）立刻全局熔断。

---

## 1. 功能特性

- **零额外请求解析第 1 页**：直接读取当前页面的小组/帖子元数据、顺序正文块（段落、签名原图、`link_card` 链接卡片）、最赞回复（`ul.popular-bd > li`）与第 1 页高赞热评（`ul.topic-reply > li.comment-item.reply-item`）。
- **签名媒体 URL 与 `source_key` 规范化**：按 `data-original-url` > `data-photo-url` > `src` 优先采集原图，自动识别 `.image-gif-container[data-render-type="video"]` 动图提示，并生成剥离 `sa_cv`/`sa_ct` 等过期签名参数的稳定 `source_key`。
- **低速 `?author=1` 楼主回应采集 & 风控熔断**：
  - 使用同源 `fetch(..., { credentials: "include" })` 与 `DOMParser` 解析 `?author=1` 翻页（`.paginator .next a`）。
  - 第 2 页起每页随机延迟 **2000–4000ms**，单帖最多翻 **10 页**。
  - 若检测到 HTTP `401/403/429`、跳转 `/accounts/login` / `sec.douban.com` / `/misc/sorry` 或验证码 DOM/文案，**立即中止翻页并在面板提示警告**，绝不重试硬撞。
- **极简悬浮控制面板（学术灰白风格）**：
  - 分类快选：`uncategorized`（未分类）、`evidence`（事件考据）、`discourse`（飞学话术）、`show_clip`（节目切片）、`pr_watch`（场外舆情）。
  - 高赞评论阈值输入框：默认 `20`（点赞数 `>=` 阈值的第 1 页热评一并收录）。
  - `归档到 feiology` 主按钮（内置防重复点击锁）与实时状态栏。
- **离线 `.raw.json` 降级**：若本地接收服务未启动或返回错误，面板自动显示 **“下载原始 JSON 文件”** 按钮，将完整 `RawDoubanTopicBundle` 导出为 `<topic_id>-<YYYYMMDD-HHmmss>.raw.json`。

---

## 2. 安装与启动步骤

### 2.1 安装 Tampermonkey 与脚本

1. 在 Chrome / Edge / Firefox 安装 **Tampermonkey** 扩展。
2. 打开 Tampermonkey 管理面板 -> **添加新脚本**（或导入文件），将 `pipeline/userscript/douban-feiology.user.js` 的全部内容粘贴并保存。
3. 确认脚本头部包含以下权限声明：
   - `@match https://www.douban.com/group/topic/*`
   - `@grant GM_xmlhttpRequest`
   - `@connect 127.0.0.1`
   - `@connect localhost`

### 2.2 启动本地接收服务

在仓库根目录 `/Users/liyun/feiology` 执行：

```bash
pnpm receiver
```

服务默认监听 `http://127.0.0.1:43123`。可通过健康检查确认服务就绪：

```bash
curl http://127.0.0.1:43123/health
# 预期返回: {"ok":true,"service":"feiology-receiver","version":"0.1.0"}
```

> 若修改了 `.env` 中的 `RECEIVER_HOST` / `RECEIVER_PORT`，请同步确认 Tampermonkey 的 `@connect` 域名白名单与脚本内的 `DEFAULT_RECEIVER_URL`。

---

## 3. 页面使用说明

1. 在浏览器中登录豆瓣并打开任意小组帖子页，例如：
   `https://www.douban.com/group/topic/507464478/`
2. 页面右下角会出现 **feiology · 豆瓣归档** 悬浮控制条：
   - **分类标签**：选择帖子对应的研究分类（默认 `未分类 (uncategorized)`）。
   - **高赞评论阈值**：调整首页普通评论纳入 `high_like` 桶的最小点赞数（默认 `20`）。
3. 点击 **归档到 feiology**：
   - 状态栏依次提示：`解析正文与第 1 页评论...` -> `拉取只看楼主 (第 1/10 页)...` -> `发送至本地服务...` -> `已归档 DOC-DB-507464478`。
   - 采集过程中按钮处于禁用锁定状态，防止重复提交。

---

## 4. 离线降级与手动清洗流程

若未启动 `pnpm receiver`，点击归档后会弹出提示并展示 **下载原始 JSON 文件** 按钮：

1. 点击 **下载原始 JSON 文件**，浏览器将保存 `<topic_id>-<YYYYMMDD-HHmmss>.raw.json`。
2. 将该文件放入仓库的 `raw/douban/<topic_id>/` 目录中。
3. 待有网络或后续需要离线重跑时，在根目录执行：

```bash
pnpm clean
pnpm validate
```

即可在不重新访问豆瓣的情况下完成 Grade-A 强脱敏 Markdown 生成与校验。

---

## 5. 常见问题排查

| 现象 | 可能原因 | 解决方法 |
| :--- | :--- | :--- |
| Tampermonkey 弹出跨域授权提示 | 首次请求 `127.0.0.1` | 在 Tampermonkey 弹窗中选择 **始终允许（Always allow domain）**；确保脚本保留 `@connect 127.0.0.1` 与 `@connect localhost`。 |
| 提示“本地接收服务不可用” | `pnpm receiver` 未启动或端口冲突 | 在终端运行 `pnpm receiver` 并访问 `http://127.0.0.1:43123/health` 确认服务在线；或先点击“下载原始 JSON 文件”保存原始快照。 |
| 提示“安全熔断已中止翻页” | 豆瓣触发登录跳转、`/misc/sorry` 或验证码 | **请勿连续重试**。先在当前浏览器标签页正常完成豆瓣登录或人机验证，等待片刻后再重新打开帖子采集。 |
| 页面未出现悬浮面板 | URL 不匹配或存在旧版面板 | 确认页面地址以 `https://www.douban.com/group/topic/` 开头（不包含子 iframe），检查 Tampermonkey 脚本是否已启用。 |
