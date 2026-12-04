# FEIOLOGY (`feiology.github.io`) — Design System & Architecture Spec v2.0

> **Status**: Draft for Final Sign-Off (Freeze before implementing `site/` v2.0)  
> **Aesthetic**: Refined Pop Editorial × Full-Bleed Architectural Grid (*Bloomberg Businessweek × Gumroad Editorial × Studio Dumbar*)  
> **Editorial Voice**: 冷静幽默、正话反说、反讽学科手册（让原片字幕、公开报道与档案编号自己制造荒诞感；全站禁用滥用破折号 `——`）

---

## 1. Anti-AI Design Guardrails（强制去 AI 味铁律）

以下 5 条为全站不可突破的视觉底线，防止波普多巴胺风滑向「一眼 AI 模板」：

1. **零浮空套娃卡片与零滥用偏移阴影**：页面结构全部使用 **通栏 `1.5px solid #111111` 建筑分割线** 划分区块；布局容器禁止使用 `box-shadow: 5px 5px 0 #111` 或大圆角套娃（仅允许在极少数交互按钮 hover 时使用克制的位移反馈）。
2. **一卷一主色，严禁同屏打翻调色盘**：仅首页目录允许四卷并列展示四色色带；进入任意单课页 `/topics/[slug]` 时，**整页仅允许使用 黑 `#111111` + 纯白 `#FFFFFF` + 本卷 1 个主色**。
3. **字族绝对统一，禁止半宋半黑混搭**：全站中文统一使用 **锐利无衬线黑体**，靠极端字重（`800–900` vs `400`）与字号阶梯拉出层次；仅编号、时间、字数与档案码使用等宽字体。
4. **中文标点光学左对齐**：凡行首以全角书名号 `《` 或直角引号 `「` 开头的超大标题（`≥ 2rem`），统一应用 `text-indent: -0.45em;`（或等效负左移），确保汉字主干与上方英文/编号严格垂直对齐。
5. **拒绝 AI SaaS 仪表盘假件**：侧边栏不做带图标的数字 KPI 方块卡片，改用出版物式的「开放边注栏（Marginalia）」与极简表格编目行。

---

## 2. Color Tokens & Contrast Matrix（精确色票与对比度规范）

全站文字基于 `#111111` 深墨色在浅色/高明度多巴胺色块上渲染，所有组合均满足 **WCAG AA（≥ 7:1 优先）** 可读性标准。

### 2.1 Base Architectural Palette（建筑底色）
| Token | Hex | Usage |
|---|---|---|
| `--bg` | `#FFFFFF` | 正文阅读面、课程网格、档案表行主底色 |
| `--bg-paper` | `#FFFEF9` | Hero 主栏、侧边开放边注栏、极轻微暖纸呼吸感 |
| `--bg-subtle` | `#F4F4F5` | 表格悬停、次级筛选底、代码块 |
| `--ink` | `#111111` | 主文字、全部 `1.5px` 建筑网格分割线、反转徽章底色 |
| `--ink-secondary` | `#3F3F46` | 副标题、导语、卡片摘要 |
| `--ink-muted` | `#71717A` | 日期、阅读时长、次要元信息 |
| `--rule-strong` | `#111111` (`1.5px`) | 一级通栏建筑分割线（刊头、Hero、分卷带、两栏竖线） |
| `--rule-soft` | `#E4E4E7` (`1px`) | 二级列表内部行分割线 |
| `--signal-new` | `#FF4F2B` | 品牌原点、档案库「待编入新帖」醒目标识（全局唯一暖红信号色） |

### 2.2 Four-Volume Dopamine Tokens（四卷专属多巴胺色票）
| Volume | Theme | `--vol-accent` (主色带/高亮) | `--vol-soft` (次级浅色带/元信息) | `--vol-tint` (引用块微底色) | Text on Accent |
|---|---|---|---|---|---|
| **VOL. 01** | 飞学总论：百变人设与主体性 | `#FFE53B` (柠檬黄) | `#FFF3A8` | `#FFFCE8` | `#111111` |
| **VOL. 02** | 核心技法：向上社交与免责话术 | `#FF8AE2` (电光粉) | `#FFD4F5` | `#FFF4FC` | `#111111` |
| **VOL. 03** | 经典大案：二十年方法论复用 | `#4EE6B0` (薄荷青) | `#BFF7E2` | `#F1FDF8` | `#111111` |
| **VOL. 04** | 生态观察与清醒自测清单 | `#6BA3FF` (钴蓝) | `#D1E3FF` | `#F2F7FF` | `#111111` |

### 2.3 Functional Pages Palette（功能页克制配色）
- **`/corpus`（证据档案库）**：纯黑白建筑网格 + 4 分类紧凑色标（`实锤证据` `#FFE53B`、`公关舆情` `#FFD4F5`、`深度讨论` `#BFF7E2`、`节目切片` `#D1E3FF`）+ **`待编入新帖`** 珊瑚红点 `#FF4F2B`。
- **`/timeline`（编年时间线）**：纯白底黑线 + 关键里程碑节点使用柠檬黄 `#FFE53B` 实心圆点。
- **`/glossary`（飞学词典）**：纯白底黑线 + 分类首字母索引条使用浅薄荷/柠檬黄悬停高亮。

---

## 3. Typography System（1A 统一锐利黑体 + 等宽体系）

### 3.1 Font Stacks
- **Sans (Primary UI & Headings & Body)**:
  `"PingFang SC", "Hiragino Sans GB", "Noto Sans SC", -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif`
- **Mono (Indices, Codes, Dates, Counters)**:
  `"SF Mono", "JetBrains Mono", ui-monospace, Menlo, Monaco, monospace`

### 3.2 Type Scale
| Role | Size | Weight | Line-Height | Tracking | Font |
|---|---|---|---|---|---|
| Hero Display (`h1.hero-title`) | `clamp(2.25rem, 4.5vw, 3.5rem)` | `900` | `1.12` | `-0.03em` | Sans (`text-indent: -0.42em` when starting with `《`) |
| Lesson H1 (`h1.lesson-title`) | `clamp(1.75rem, 3.2vw, 2.45rem)` | `900` | `1.20` | `-0.025em` | Sans |
| Section / Volume H2 | `1.35rem` – `1.5rem` | `800` | `1.30` | `-0.015em` | Sans |
| Card / Row Title | `1.0625rem` (`17px`) | `800` | `1.38` | `-0.01em` | Sans |
| Reading Body (`p`) | `1rem` (`16px`) | `400` | `1.88` | `0` | Sans (`max-width: 72ch`) |
| Pull Quote (`blockquote`) | `1.03rem` | `500` | `1.82` | `0` | Sans (Left `4px` `#111` bar + `--vol-tint` fill) |
| Meta / Kicker / Doc Code | `0.75rem` – `0.8125rem` (`12–13px`) | `600–700` | `1.4` | `0.06em` | Mono (`font-variant-numeric: tabular-nums`) |

### 3.3 Inline Editorial Highlight (`<mark>`)
- 正文反讽金句支持使用 `<mark>`（或 Markdown 转换），在单课阅读页自动继承当前卷的 `--vol-accent`（如卷一黄底黑字、卷二浅粉底黑字），padding `1px 4px`，绝不加粗体乱跳行高。

---

## 4. Layout Grid & Breakpoints（通栏建筑网格与响应式规则）

- **Max Frame**: `1440px` 居中，宽屏超出 `1440px` 时左右保留 `1.5px solid #111111` 外框线，视觉上像一张精准裁切的展板。
- **Top Masthead（全站统一通栏 3 格）**:
  - Desktop (`≥ 960px`): `grid-template-columns: 240px 1fr 220px`（左：`● FEIOLOGY`｜中：`全书目录 · 时间线 · 证据档案库 125 · 黑话词典 21`｜右：`⌘K 全站检索`）。
  - Mobile (`< 960px`): 两行紧凑刊头（第 1 行：品牌 + `⌘K` 搜索图标按钮；第 2 行：4 项横向滚动主导航，无汉堡抽屉藏菜单）。
- **Sidebar / Reading Grid**:
  - Desktop (`≥ 1024px`): `grid-template-columns: 1fr 320px`（右侧 `320px` 开放边注栏 `position: sticky; top: 56px;`）。
  - Tablet/Mobile (`< 1024px`): 单栏堆叠，右侧目录自动折叠为文首可展开的 `<details class="mobile-toc">本课目录</details>`。

---

## 5. Page-by-Page Architectural Specifications（全站 6 核心页规格）

### 5.1 首页 `/`（通栏分卷叠排 · 零空洞）
1. **Hero 双栏带**（左 `1.45fr`：超粗黑体大标题 + 幽默反讽导论；右 `0.55fr` 柠檬黄编目卡：版次、4 卷 8 课 / 125 案卷 / 377 图 / 待编入新帖数 + `从第 01 课开始阅读 →` 反转黑按钮）。
2. **四卷通栏分卷目录（核心设计：解决 2 / 3 / 2 / 1 课不对称问题）**：
   - 每卷顶部一条全宽 `vol-banner`（左：`VOL.0X` 黑底标 + 卷名；右：本卷一句话导语 + 课数）。
   - 下方课程网格根据本卷实际课数自适应等分列：
     - **VOL. 01（2 课）** → `2` 列等宽网格（柠檬黄带）
     - **VOL. 02（3 课）** → `3` 列等宽网格（电光粉带）
     - **VOL. 03（2 课）** → `2` 列等宽网格（薄荷青带）
     - **VOL. 04（1 课）** → `1` 列宽幅收官特辑横条（钴蓝带，左侧标题与导语、右侧 4 枚核心知识点胶囊）
3. **高频词典速查带**：通栏 4 列 × 2 行网格（精选 8 条高频词条 + 右上 `全部 21 条词条 →`）。
4. **最近入库案卷流**：紧凑 5 行表格式列表（`编号 | 标题 | 分类色标 | 编纂状态（已引证 / 待编入） | 日期` + `进入全部 125 篇档案库 →`）。

### 5.2 课程阅读页 `/topics/[slug]`（一页一主色 + Sticky TOC）
1. **顶部阅读进度条**：`3px` 吸顶黑条，随滚动实时推进 `0% → 100%`。
2. **单卷专属主色 Hero 带**（左：课程编号、大标题、副标题；右：本卷浅色带显示 `预计阅读时长 / 字数 / 引证案卷数 / 原图数 / 更新日期`）。
3. **本课关键时间轴**：紧凑横向/竖向编年条（折叠或轻量展示在正文上方，不喧宾夺主）。
4. **正文 + 右侧开放边注栏（Sticky TOC）**：
   - 正文内 `<h2>` 自动带本卷色编号方块（`01`、`02`...），构建时自动提取全部 `<h2>` 渲染右侧 Sticky TOC，前端 `IntersectionObserver` 随滚动高亮当前章节。
   - 右侧 TOC 下方顺延展示「本课核心词条」与「引用案卷快览」。
   - 正文配图升级为 **Evidence Plate（图版 01）** 样式：黑框 + 底部白底图注条，点击拉起全屏灯箱。
5. **文末防炸 References 编号列表 + 上/下一课通栏翻页带**。

### 5.3 证据档案库 `/corpus`（面向 500–1000+ 篇可扩展设计）
1. **纯黑白建筑顶栏 + 统计概览带**：总案卷数、已编入教材数、**待编入新帖数（`#FF4F2B` 高亮）**、总防炸原图数。
2. **多维组合筛选控制条（吸顶）**：
   - 行 1（状态与分类）：`全部` / `未编入新帖 (N)` / `实锤证据` / `公关舆情` / `深度讨论` / `节目切片`
   - 行 2（专题筛选 + 关键词输入框 + 排序下拉）：按 `最新发布` / `最多点赞` / `最多配图` / `最近归档` 排序。
3. **高密度表格式案卷清单（每页 30 条分页）**：
   - 每行清晰展示：`DOC-DB-* 编号` | `标题` + 所属专题微标（或珊瑚红 `待编入` 标） | `分类色标` | `图/评/赞` | `发布日期`。
   - 底部提供清晰的 `上一页 / 第 X / Y 页 / 下一页`（及 `显示全部` 选项），保证归档到 1,000 篇 DOM 依然轻快秒开。

### 5.4 档案详情页 `/corpus/[slug]`（双向反链闭环）
- 保留现有的「正文与证据 / 精选评论」双 Tab 切换与 A 级脱敏标识。
- **新增「被引用课程（Cited By）」通栏反链带**：自动反查所有 `evidence_docs` 包含本篇 `doc_code` 的教材课程，显示对应卷色徽章与课程直达卡片（若尚未被任何课程引用，显示清晰的 `待编入新案卷` 状态标）。

### 5.5 时间线 `/timeline` 与词典 `/glossary`
- 统一迁移至建筑网格视觉语言（通栏 `1.5px` 边框、统一 1A 锐利黑体、等宽时间/别名索引）；时间线支持按年份/专题快速跳转，词典详情页同步展示引用该词条的关联课程。

### 5.6 全局 `⌘K` 快捷检索弹层 + 索引瘦身 + 页脚
- **全站 `⌘K` / `/` 弹层**：点击顶栏右侧搜索格或按 `⌘K` / `/` 即时弹出居中建筑黑框检索层，支持上下方向键选择、回车直达任意课程 / 词条 / 案卷 / 时间线节点（独立 `/search` 页仍保留兼容）。
- **`search-index.json` 瘦身**：单篇 corpus 仅索引标题 + `doc_code` + 标签 + 前 `450` 字正文摘要，体积压缩 **80%+**，500+ 篇依然毫秒响应。
- **正式编目页脚**：彻底删除 `本地预览 · 防炸图床就绪`，改为专业数字档案馆编目行（`FEIOLOGY 飞学数字档案馆 · 公共文本观察研究 · A 级脱敏留存` ｜ `共 X 篇案卷 · Y 张防炸图 · 构建于 YYYY-MM-DD`）。

---

## 6. Archiving Pipeline Extension（面向持续归档的 `pnpm triage`）

在 `pipeline/` 新增轻量分诊命令 `pnpm triage`：
- 扫描 `data/corpus/` 与 `data/topics/`，输出：
  1. **待编入高赞新帖 TOP 20**（按点赞 / 配图排序，自动剔除已被 8 课引用的 `DOC-DB-*`）；
  2. **按分类与归档日期汇总的新增分布**；
  3. **异常自检**（未分类帖、缺失本地媒体文件、空摘要项）。
- 与站点 `/corpus` 的 `待编入新帖` 筛选器完全使用同一口径（`doc_code` 是否出现在任一 `data/topics/*.md` 的 `evidence_docs` 中），本地分诊与线上浏览 100% 同步。

---

## 7. Implementation Checklist（签字定稿后的执行顺序）

- [ ] **Step 1**：搭建 `site/src/styles/global.css` v2.0 Token 与建筑网格样式系统 + `BaseLayout.astro`（三格刊头、`⌘K` 弹层、正式编目页脚）。
- [ ] **Step 2**：升级 6 大页面（首页通栏分卷叠排、课程页单卷主色 + Sticky TOC + 阅读进度条、档案库多维筛选与 30 条分页、档案页 Cited-By 反链、时间线与词典统一视觉、`search-index.json` 瘦身）。
- [ ] **Step 3**：新增 `pipeline/triage/`（`pnpm triage` CLI + 单元测试），全量跑通 `pipeline` 测试与 `astro build` 验证。
- [ ] **Step 4**：先重写 **第 02 课 + 第 03 课** 幽默反讽样板给你本地验收笔调，确认后批量重写其余 6 课并 `pnpm publish:site` 上线。
