# 每日豆瓣下雪组自动抢救同步流程（SOP · 方案 A）

> **运行模式**：方案 A（自动抢救落盘 + 当日简报；**不自动改写专题卷宗、不自动 `git push` 上线**）
> **定时计划**：每日 `08:00`（`Asia/Shanghai`）
> **目标小组**：豆瓣「一直下小雪」（`https://www.douban.com/group/766393/`）
> **仓库根目录**：`<repo_root>`（本地 `feiology` 工作区）
> **每日简报路径（本地私有，已 gitignore）**：`exports/daily-digests/YYYY-MM-DD.md`

---

## 一、核心原则与硬边界

1. **抢救优先，发布审慎**：
   - 自动将高价值/高危新帖的正文、热评与全部原图落盘到本地仓库（`raw/douban/`、`local-media/`、`data/corpus/`、`data/manifest/`），防止原帖次日被删或清楼。
   - **严禁在定时任务中自动修改 `data/topics/*.md` 或 `data/timeline/events.yaml`**（专题卷宗与时间线由人工审阅后再更新，避免未经证实的信息混入正式卷宗）。
   - **严禁在定时任务中自动执行 `git push`**（本地落盘并通过 `pnpm validate` 后即结束，等待人工审阅确认后再同步图床并推送线上站点）。
2. **反爬与合规红线**：
   - 单次定时运行最多抓取 **12 篇**未归档帖子，相邻页面抓取保持 **600–1200ms** 礼貌间隔。
   - 若豆瓣要求重新登录、弹出验证码或触发访问限制，**立刻停止**并在当日简报中标记 `BLOCKED_LOGIN_OR_CAPTCHA`，严禁任何绕过或硬撞行为。
3. **隐私与仓库隔离**：
   - 严禁提交 `exports/`、`local-media/`、`raw/` 到公开仓库；
   - 后续人工确认发布时，公开仓库均须使用隔离 git 作者 `feiology <364242123+feiology@users.noreply.github.com>`。

---

## 二、标准执行步骤

### Step 1：获取本地已归档基线

运行仓库内永久 CLI（无需启动后台接收服务）：

```bash
pnpm ingest:bundle --list-archived
```

记录当前已归档总数 `count`、最高帖子 ID `max_topic_id` 及完整 `topic_ids` 集合。

### Step 2：扫描下雪组三个视图

通过浏览器子代理（Model `flash`）以只读方式扫描 `https://www.douban.com/group/766393/`：
1. **最新发布**（`discussion?start=0&type=new`）：向前翻至已覆盖昨日最高 ID（最多 4 页）；
2. **最近回应**（`discussion?start=0`）：前 2 页；
3. **精华区**（`discussion?type=essence&start=0` / `type=elite`）：前 2 页。

将全部候选题 ID 与 Step 1 的 `topic_ids` 比对，过滤出未归档候选。

### Step 3：按分级规则筛选待抓清单（单次上限 12 篇）

| 优先级 | 纳入标准 | 分类映射（`category`） |
| :---: | :--- | :--- |
| **一档（必抢救）** | 标题/内容含「存档/补档/抢救/被删/时间线/汇总」的高危楼；含一手原图、裁判文书、权威媒体原稿、涉军/出境/学历/政治立场实证的新帖 | `evidence` |
| **二档（精华/重要脉络）** | 新晋 `精华` 帖（**排除日常闲聊水楼**）；高回复（≥ 80 回）且含截图证据的公关/平台/水军复盘帖或精品索引帖 | `pr_watch` 或 `discourse` |
| **跳过** | 纯情绪吐槽、日常打卡水楼、无新图新证的重复讨论、未经核实的私生活传闻 | 不抓取 |

*额外观察*：顺手检查昨日最近归档的高危帖是否被删帖或清楼，记录在简报「已归档原帖存活变化」中。

### Step 4：抓取并离线入库（无须开启 HTTP Receiver）

1. 浏览器子代理按「一档优先、二档次之」的顺序逐篇抓取候选帖完整正文、OP 配图、热评及高赞/带图评论（若单帖评论图过多超出单步输出上限，拆分为多切片 JSON 输出）。
2. 将浏览器输出的 JSON 文件直接传入仓库永久命令（自动去重合并多切片、下载原图至 `local-media/`、脱敏清洗写入 `data/corpus/douban/YYYY-MM/db-<id>.md` 并更新 `data/manifest/`）：

```bash
pnpm ingest:bundle <file1.json>:evidence <file2.json>:pr_watch ...
```

### Step 5：补齐白话摘要、主题标签与全量校验

1. 为本次新增的每篇 `data/corpus/douban/YYYY-MM/db-<id>.md` 补齐：
   - 一句客观克制的白话 `summary`（避免黑话缩写，面向首次访问者）；
   - 对应的主题标签（从七大主题中选取：`公共言行与立场` / `未成年人与公序良俗` / `履历与服役核查` / `司法与契约` / `舆情与水军` / `二十年时间线考据` / `节目文本与叙事分析`）。
2. 执行严格校验确认零报错：

```bash
pnpm validate
```

### Step 6：生成当日增量简报（本地私有）

在 `exports/daily-digests/YYYY-MM-DD.md` 写入结构化简报，包含：
- 运行时间、状态（`OK` / `NO_NEW_HIGH_VALUE` / `BLOCKED_LOGIN_OR_CAPTCHA`）、抓取前/后总篇数与新增独立原图数；
- 本次本地抢救入库清单（表格：ID、标题、分类、图数、1–2 句核心增量事实、是否建议写入专题卷宗）；
- 已跳过或留待观察的次要热帖、以及已归档原帖的删帖/清楼预警；
- 明确的「待人工确认动作」提示（确认后一键同步图床并推送上线，或按需更新对应专题卷宗）。
