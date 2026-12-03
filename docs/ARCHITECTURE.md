# feiology（飞学）架构与技术决策

> 版本：v1.0 | 适用阶段：Phase 1 – Phase 4

---

## 1. 项目定位与设计原则

`feiology` 是一个围绕综艺《后会友期》及“飞学”相关公共讨论构建的**开放语料库 + 数字档案馆 + 话术拆解研究站**。

### 核心设计原则
1. **原始快照不可变（Immutable Raw）**：采集到的原始 JSON 完整留存在本地 `raw/`（不进公仓），任何时候升级清洗/脱敏/分析规则均可离线重跑，无需重新抓取原平台。
2. **内容与代码解耦（Content-First）**：`data/` 目录只存纯文本（Markdown + YAML Frontmatter + JSON/YAML），不绑死任何建站框架，同时方便未来接入 Python NLP / 文本挖掘分析。
3. **防失效优先（Anti-Link-Rot）**：鉴于目标豆瓣小组内容存在实时删帖/炸楼风险，且豆瓣图床使用带时效签名的 URL，**图片必须在采集当下即时下载并内容寻址存储**。
4. **低风险零对抗采集**：面向个人精选存档，不追求高并发爬虫；以“真实浏览器半自动一键归档”为主力，“低速接管式批处理”为补充，最大化保护账号安全。
5. **学术档案风与合规边界**：公开站点采用冷静、克制、重引证的数字人文风格；对普通网友严格执行 **A 级强脱敏**。

---

## 2. 端到端系统架构

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ 1. 采集层（本地浏览器真实登录态）                                        │
│    Tampermonkey 油猴脚本（豆瓣帖子页一键“归档到 feiology”）              │
│    提取：正文 + 签名图片 URL + 最赞回复 + 首页高赞 + ?author=1 楼主回应   │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ HTTP POST (127.0.0.1:43123)
                                ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ 2. 本地接收与防炸层（pipeline/receiver & media-sync）                    │
│    ① 原始快照落盘 -> raw/douban/<topic_id>/<ts>.raw.json (Git Ignored)  │
│    ② 即时带 Referer 下载签名原图 -> sharp 转 WebP -> SHA-256 哈希去重    │
│       落盘 -> local-media/webp/<sha256-12>.webp (Git Ignored)           │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ 触发 / 独立重跑
                                ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ 3. 结构化清洗与校验层（pipeline/cleaner）                                │
│    ① A 级强脱敏（OP / 评论者 #001）                                      │
│    ② 生成标准 Markdown + YAML Frontmatter -> data/corpus/douban/        │
│    ③ 更新去重索引 data/manifest/index.json & media-map.json             │
│    ④ Zod Schema 严格校验                                                 │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ git push（纯文本） + media:sync（图片）
                                ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ 4. 存储与静态发布层（GitHub + Cloudflare Pages + Cloudflare R2）         │
│    • GitHub 主仓：纯文本语料、词典、长文、时间线、脚本与建站代码          │
│    • Cloudflare R2（media.feiology.org）：哈希 WebP 图片 + 长效 CDN 缓存 │
│    • Cloudflare Pages（feiology.org）：Astro 静态构建 + Pagefind 中文搜索 │
└─────────────────────────────────────────────────────────────────────────┘
```

---

## 3. 技术栈选型

全项目统一采用 **Node.js (v20+, 当前本地 v24) + pnpm + TypeScript** 一体化栈：

| 模块 | 选型 | 理由 |
| :--- | :--- | :--- |
| **浏览器一键采集** | Tampermonkey 油猴脚本（ES2020+） | 零封号风险、100% 复用当前已登录小组权限、天然人工精选降噪 |
| **本地接收服务** | Node.js 原生 `http` + `fetch`（零重型框架依赖） | 轻量稳定，收到采集请求后当场下载带签名防盗链图片 |
| **图片压缩与去重** | `sharp` + Node `crypto`（SHA-256） | 极速转 WebP、控制长边/体积、相同表情包与节目截图全局只存一份 |
| **清洗与 Schema 校验** | TypeScript + `zod` + `yaml` | 采集、清洗、建站共享类型定义，CI 可自动拦截脏数据 |
| **批量采集（Phase 2 可选）** | Playwright（CDP 接管本地 Chrome） | 仅针对整理好的精华 URL 清单低速批处理，遇验证码暂停等待人工 |
| **静态建站（Phase 3）** | **Astro** + Tailwind CSS + **Pagefind** | Content Collections 原生强类型管理多频道内容；Pagefind 纯静态中文全文检索 |
| **托管与媒体存储** | **Cloudflare Pages** + **Cloudflare R2** | 静态站免费无限流量；R2 10GB 免费存储 + 零出口流量费；抗国内删帖审查 |

---

## 4. 隐私与合规规范（A 级强脱敏）

为降低法律与隐私风险，所有写入 `data/`（公开仓库）的豆瓣语料必须满足以下硬性规则：

1. **匿名代号映射（帖内确定性脱敏）**：
   - 发帖人统一记为 **`OP`**；
   - 评论者按在归档数据中首次出现的顺序，基于原始 `author_id` 映射为帖内匿名代号：**`评论者 #001`**、**`评论者 #002`**……（同一帖内同一人代号一致，保留对话连贯性；跨帖不关联身份，不暴露真实账号）；
   - 已注销账号统一记为 **`已注销用户`**；
   - 评论中引用的对象（`.reply-quote`）同步替换为对应的匿名代号。
2. **禁止入公仓的字段**：
   - 普通豆瓣用户的**原昵称**、**数字 ID / 个人主页 URL**、**用户头像 URL** 严禁写入 `data/corpus/`；
   - 这些原始信息仅留在本地被 `.gitignore` 忽略的 `raw/` 中。
3. **允许保留的上下文信息**：
   - 原帖 URL（用于档案溯源与学术引证）、发布/编辑时间、小组名称与分区、点赞/转发/收藏快照、IP 属地（省级属地不构成个人识别信息，可选展示）。
4. **撤稿机制**：
   - 在 `README.md` 与网站页脚明确标注研究存档属性，提供撤稿反馈入口；收到原作者合理删除请求时，在 Frontmatter 中标记 `status: removed` 并清除正文或删除对应文件。

---

## 5. 图片防炸与 Cloudflare 部署策略

### 5.1 豆瓣图片处理规范
- **即时下载**：实测发现豆瓣小组正文图与评论原图使用 `nenya*.doubanio.com` 带签名 URL（`sa_cv` / `sa_ct`），必须在抓帖瞬间携带 `Referer: https://www.douban.com/` 下载。
- **转码与尺寸上限**：
  - 静态图（JPG/PNG/WebP）统一转码为 **WebP（质量 82）**；
  - 普通横图/竖图：长边上限 `1920px`；
  - 聊天记录/文字长截图（高宽比 > 2.5）：保留宽度上限 `1200px`，**不裁切/不过度压缩高度**，保证文字清晰可读；
  - 动图（GIF / 动态 WebP）：保留原始动图格式（或转动态 WebP），不丢帧。
- **内容寻址命名**：按压缩后二进制内容的 `SHA-256` 前 12 位命名（如 `a1b2c3d4e5f6.webp`），相同图片跨帖自动去重。
- **Markdown 路径抽象**：清洗后的 Markdown 中统一使用逻辑路径 `media://<hash>.<ext>` 或相对占位符（或读取 `MEDIA_BASE_URL`），方便本地预览与生产 R2 域名一键切换。

### 5.2 Cloudflare 计费与大陆访问方案
- **计费评估**：
  - Cloudflare Pages：免费额度内无绑卡要求、无限带宽；
  - Cloudflare R2：需绑定信用卡/PayPal 开通，每月永久免费 **10 GB 存储 + 100 万 Class A + 1000 万 Class B + \$0 流量费**。
  - **防超额措施**：为 R2 自定义域名配置 `Cache-Control: public, max-age=31536000, immutable` 启用 Cloudflare 边缘缓存（命中缓存不计入 R2 读取），并在后台设置账单提醒与基础限流。
- **中国大陆访问策略**：
  - **禁止直接对外分享 `*.pages.dev` 或 `*.r2.dev`**（大陆长期受 GFW SNI 阻断）；
  - 对外发布前必须绑定**独立自定义域名**（首选海外注册商如 Cloudflare Registrar / Porkbun 注册 `feiology.org` + `media.feiology.org`，不走国内注册商与 ICP 备案，规避内容审查下架风险）；
  - 后续可按需零成本增配 GitHub Pages 镜像作为备用入口。

---

## 6. Git 账号与身份隔离规范

本项目采用 **方式 A（开发期不提交，推送前一次性隔离配置）**，确保与本机工作账号 100% 隔离：

1. **禁止在未配置隔离前执行 `git commit`**；
2. 首次初始化 `git init` 后，立即在本仓库目录执行仓库级（`--local`）配置：
   ```bash
   git config --local user.name "<独立账号用户名>"
   git config --local user.email "<ID>+<独立账号用户名>@users.noreply.github.com"
   git config --local commit.gpgsign false
   ```
3. 为独立账号生成专用 SSH Key（不覆盖默认 `~/.ssh/id_*`）：
   ```bash
   ssh-keygen -t ed25519 -C "feiology-archive" -f ~/.ssh/id_ed25519_feiology
   git config --local core.sshCommand "ssh -i ~/.ssh/id_ed25519_feiology -o IdentitiesOnly=yes"
   ```
4. 推送前务必执行一次自检：
   ```bash
   git config --local --list
   git log -n 5 --format="%h %an <%ae> %s"
   ```
   确认输出中不含任何工作姓名或工作邮箱后再 `git push`。
