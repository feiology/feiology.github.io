# 每日豆瓣下雪组自动抢救与发布同步流程（SOP · 自动归档发布模式）

> **运行模式**：自动抢救入库 + 校验构建 + 自动同步图床并推送线上档案库（**仍不自动改写专题卷宗 `data/topics/*.md` 与时间线 `data/timeline/events.yaml`**）
> **定时计划**：每日 `08:00`（`Asia/Shanghai`）
> **目标小组**：豆瓣「一直下小雪」（`https://www.douban.com/group/766393/`）
> **仓库根目录**：`<repo_root>`（本地 `feiology` 工作区）
> **图床暂存仓库**：`<media_stage_dir>`（默认与 `<repo_root>` 同级的 `feiology-media-stage`）
> **每日简报路径（本地私有，已 gitignore）**：`exports/daily-digests/YYYY-MM-DD.md`
> **无头浏览器持久化 Profile（本机私有，严格位于仓库外）**：`~/.feiology-chrome-profile`（可通过 `FEIOLOGY_CHROME_PROFILE_DIR` 覆盖）

---

## 一、核心原则与硬边界

1. **抢救入库与自动发布并重，卷宗编辑审慎**：
   - 自动将高价值/高危新帖的正文、热评与全部原图落盘到本地仓库（`raw/douban/`、`local-media/`、`data/corpus/`、`data/manifest/`），防止原帖次日被删或清楼。
   - 当日新增语料完成白话摘要与主题标注、且 `pnpm validate` 与 `pnpm site:build` 全部通过后，自动同步新增原图至图床仓库 `feiology-media` 并推送，随后将公开语料与索引提交并 `git push` 至主档案库 `feiology.github.io` 触发线上站点刷新。
   - **严禁在定时任务中自动修改 `data/topics/*.md` 或 `data/timeline/events.yaml`**（专题卷宗与时间线仍由人工审阅后再更新，避免未经核验的单方陈述直接写入正式卷宗）。
2. **采集确定化 + 研判智能化（解耦 Hub 窗口）**：
   - 机械的页面扫描与 DOM 提取由仓库内 `playwright-core` 确定性 CLI（`douban:scout` / `douban:capture`）直驱本机 Google Chrome 配合独立持久化 Profile 无头完成，**不依赖 Antigravity Hub 桌面窗口**，可在后台 `08:00` 无人值守运行。
   - 大模型 Agent 仅负责高价值的编辑研判：按分级规则挑选 ≤ 12 篇候选、判定分类、精读语料补齐客观白话 `summary` 与主题标签、核验构建并撰写当日简报。
3. **反爬与合规红线**：
   - 单次定时运行最多抓取 **12 篇**未归档帖子（`douban:capture` 代码层硬上限），相邻页面抓取保持 **600–1200ms** 礼貌随机间隔。
   - 若豆瓣要求重新登录（缺少 `dbcl2` Cookie 或跳转登录页）、弹出验证码、进入 `sec.douban.com` / `/misc/sorry` 或返回 `401/403/429`，CLI 立即触发熔断停止并在当日简报中标记 `BLOCKED_LOGIN_OR_CAPTCHA`，严禁任何绕过或硬撞行为。
4. **隐私与仓库隔离**：
   - 持久化 Chrome Profile 仅存放于 `~/.feiology-chrome-profile`，严禁放入仓库；
   - 严禁提交 `exports/`、`local-media/`、`raw/`、`.env*` 到公开仓库；
   - 两个公开仓库提交与推送均须严格校验隔离 git 作者 `feiology <364242123+feiology@users.noreply.github.com>` 与独立 SSH 密钥 `id_ed25519_feiology`；
   - 若定时运行开始前工作区已存在与当日语料无关的本地未提交草稿，仅精确暂存并提交 `data/corpus/` 与 `data/manifest/`，避免误推未完成的个人草稿。

---

## 二、首次初始化（一次性登录）

在首次启用无人值守同步前（或豆瓣登录态过期后），在终端运行一次：

```bash
pnpm --dir <repo_root> douban:login
```

该命令会拉起独立 Profile（`~/.feiology-chrome-profile`）的 Google Chrome 窗口；在窗口中正常完成一次豆瓣登录后，命令会自动检测 `dbcl2` 登录态并保存退出。可用以下命令无头检查登录态：

```bash
pnpm --dir <repo_root> douban:login --check
```

---

## 三、标准执行步骤（每日 08:00 自动运行）

### Step 1：获取基线并无头扫描下雪组三视图

先记录工作区初始状态（`git status --short`），再运行仓库内确定性扫描命令（自动比对本地已归档 `topic_ids` 基线，礼貌扫描最新最多 4 页、活跃前 2 页、精华前 2 页，并顺带核查近期高危归档帖存活状态）：

```bash
pnpm --dir <repo_root> douban:scout
```

- 若返回 `status: "BLOCKED_LOGIN_OR_CAPTCHA"`（退出码 `2`）：**立刻停止**，不重试、不绕过，不执行推送，直接跳转 Step 6 在当日简报写入 `BLOCKED_LOGIN_OR_CAPTCHA` 及原因（如登录过期，提示人工重跑一次 `pnpm douban:login`）。
- 如本机环境偶发需要有头窗口模式，可设置环境变量 `FEIOLOGY_DOUBAN_HEADED=1` 或传 `--headed`。

### Step 2：按分级规则筛选待抓清单（单次上限 12 篇）

由 Agent 审阅 `douban:scout` 输出的 `unarchived_candidates` 与 `archived_survival`，按优先级选出最多 **12 篇**候选并映射 `category`：

| 优先级 | 纳入标准 | 分类映射（`category`） |
| :---: | :--- | :--- |
| **一档（必抢救）** | 标题/内容含「存档/补档/抢救/被删/时间线/汇总」的高危楼；含一手原图、裁判文书、权威媒体原稿、涉军/出境/学历/政治立场实证的新帖 | `evidence` |
| **二档（精华/重要脉络）** | 新晋 `精华` 帖（**排除日常闲聊水楼/直播楼**）；高回复（≥ 80 回）且含截图证据的公关/平台/水军复盘帖或精品索引帖 | `pr_watch` 或 `discourse` |
| **跳过** | 纯情绪吐槽、日常打卡水楼、无新图新证的重复讨论、未经核实的私生活传闻 | 不抓取 |

### Step 3：确定性抓取并离线入库（无须开启 HTTP Receiver）

将选出的 ≤ 12 个帖子 ID 及分类一次性传入仓库抓取命令（内置 600–1200ms 礼貌间隔、正文与 `#horizontal-root` 全原图提取、严格按 `author_url` 识别楼主防 `momo` 同名误判、`?author=1` 楼主回应翻页、高赞与带图评论收集，并直接调用 `ingestBundleDirect()` 完成原图下载去重、脱敏清洗与 `data/manifest/` 更新）：

```bash
pnpm --dir <repo_root> douban:capture <id1>:evidence <id2>:pr_watch <id3>:discourse ...
```

- 若中途触发 `BLOCKED_LOGIN_OR_CAPTCHA`（退出码 `2`）：立刻停止抓取；如已有部分帖子成功落盘，先完成该部分校验与简报记录。
- *人工兜底*：在交互式 Hub 窗口中仍可随时使用 `pnpm ingest:bundle <capture.json>:<category>` 导入外部抓取 JSON。

### Step 4：补齐白话摘要、主题标签、全量校验与站点构建

1. 逐篇读取本次新增的 `data/corpus/douban/YYYY-MM/db-<id>.md`（必要时查看关键配图确认事实细节），补齐：
   - 一句客观克制的白话 `summary`（避免黑话缩写，面向首次访问者）；
   - 对应的主题标签（从七大主题中选取：`公共言行与立场` / `未成年人与公序良俗` / `履历与服役核查` / `司法与契约` / `舆情与水军` / `二十年时间线考据` / `节目文本与叙事分析`）。
2. 执行严格校验与全站构建，确认零报错：

```bash
pnpm --dir <repo_root> validate && pnpm --dir <repo_root> site:build
```

- 若 `validate` 或 `site:build` 任一失败：**中止推送**，修复或如实写入简报等待人工处理。

### Step 5：同步图床并推送主档案库（自动上线）

仅在 Step 4 全量校验与站点构建双双通过、且本轮确有新增语料或原图时执行：

1. **当工作区无其他未提交草稿时（常规无人值守场景）**：直接运行仓库内置一键发布命令（自动核验双仓隔离作者 `feiology` 与 `id_ed25519_feiology` 密钥、增量复制新原图至 `<media_stage_dir>` 并推送 `feiology-media`、拒绝隐私/原始目录、提交并推送主仓 `feiology.github.io`）：

```bash
pnpm --dir <repo_root> publish:site -m "corpus: daily Douban rescue sync YYYY-MM-DD"
```

2. **当工作区在运行前已存在与本次语料无关的本地草稿时**：
   - 将新增原图增量同步至 `<media_stage_dir>`，校验隔离作者后在图床仓提交并 `git push`；
   - 在主仓**仅暂存 `data/corpus/` 与 `data/manifest/`**（严禁混入未审阅的卷宗草稿或任何私有目录），校验隔离作者 `feiology` 后提交并 `git push`。

### Step 6：生成当日增量简报（本地私有）

在 `exports/daily-digests/YYYY-MM-DD.md` 写入结构化简报，包含：
- 运行时间、状态（`OK` / `NO_NEW_HIGH_VALUE` / `BLOCKED_LOGIN_OR_CAPTCHA`）、抓取前/后总篇数与新增独立原图数；
- 本次抢救入库清单（表格：ID、标题、分类、图数、1–2 句核心增量事实、是否建议写入专题卷宗）；
- 发布与推送结果（`feiology-media` 与 `feiology.github.io` 提交哈希、推送状态、未顺带提交的本地草稿提示）；
- 已跳过或留待观察的次要热帖、以及已归档原帖的删帖/清楼预警；
- 明确的「待人工研判动作」（仅提示是否需要据此增补专题卷宗或时间线）。
