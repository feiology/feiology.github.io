# feiology 执行路线图（Roadmap）

> 工作模式：Phase 1 起采用 **Teamwork 多智能体协作模式**，所有角色均以 `docs/ARCHITECTURE.md`、`docs/DATA_SCHEMA.md` 及对应阶段设计文档为准。
> Git 策略：**方式 A** — Phase 1 开发与验收期暂不执行 `git commit`，待独立 GitHub 账号与专用 SSH Key 就绪后统一初始化提交。

---

## Phase 0：架构定型与文档骨架（已完成）
- [x] 豆瓣「一直下小雪」小组（`group/766393`）实地结构与 DOM 调研
- [x] Cloudflare Pages + R2 计费及大陆访问调研
- [x] 确立全栈 TypeScript / A 级强脱敏 / 2-A 评论策略 / 方式 A Git 隔离规范
- [x] 落盘核心设计文档与 Monorepo 基础骨架

---

## Phase 1：单帖采集、防炸下载与强脱敏清洗闭环（MVP）

**详细设计**：参见 [`docs/phases/phase-1-pipeline.md`](phases/phase-1-pipeline.md)

### 输入
- 豆瓣「一直下小雪」小组中 1–2 篇代表性图文精华帖（含最赞回复、楼主回应、评论区图片/引用）

### 交付清单
- [ ] **角色 A（采集端）**：实现 Tampermonkey 油猴脚本 `pipeline/userscript/douban-feiology.user.js`
  - 页面悬浮按钮「归档到 feiology」与状态反馈面板
  - 精准解析正文、签名图片 URL、最赞回复、首页高赞回复，并低速自动拉取 `?author=1` 全部楼主回应
  - POST 发送至本地接收服务（本地未启动时支持降级导出 `.raw.json`）
- [ ] **角色 B（接收与媒体防炸）**：实现本地服务 `pipeline/receiver/`
  - 监听 `127.0.0.1:43123`，提供 `/health` 与 `/api/ingest/douban`
  - 落盘原始快照至 `raw/douban/<topic_id>/`
  - 携带 `Referer` 即时下载 `nenya*.doubanio.com` 签名图片，`sharp` 转 WebP（长截图保清、动图保帧），按 `SHA-256` 前 12 位去重存入 `local-media/` 并更新 `data/manifest/media-map.json`
- [ ] **角色 C（清洗、脱敏与校验）**：实现 `pipeline/cleaner/` 与测试套件
  - 实现 A 级强脱敏（`OP`、`评论者 #001`、`已注销用户`、引用楼层同步脱敏）
  - 生成标准 `data/corpus/douban/YYYY-MM/db-<topic_id>.md` 并更新 `data/manifest/index.json`
  - 实现 `zod` Schema 校验命令 `pnpm validate` 及单元测试（含脱敏泄露断言：确保不含任何原始昵称/用户 ID）
- [ ] **端到端实测**：使用小组真实帖子跑通一键采集 -> 本地清洗 -> 断网校验全链路

### 验收标准（DoD）
1. 在豆瓣帖子页点击一次按钮即可完成归档，无需手工复制粘贴；
2. 原始图片（含带签名的 `nenya*.doubanio.com` 图和评论区图片）均成功落盘压缩为 WebP，无 403/裂图；
3. 对同一帖子重复采集与重跑 `pnpm clean` 具备**幂等性**（不产生重复文件、不重复生成媒体）；
4. `pnpm validate` 通过，且自动化检查确认 `data/` 中**零泄露**普通用户真实昵称与主页链接。

---

## Phase 2：批量归档、增量更新与 Cloudflare R2 同步

### 输入
- 从「一直下小雪」`精华讨论`、`不得不看`、`飞学王道` 整理的 20–50 篇首批核心 URL 清单
- 独立 GitHub 账号 + 专用 SSH Key（首次建仓推送）
- Cloudflare R2 存储桶配置（开通后填入 `.env`）

### 交付清单
- [ ] 支持同一帖子增量重采（合并新增最赞/楼主回应、更新 `metrics` 与 `status`）
- [ ] 可选：基于 Playwright 接管本地 Chrome 的低速批量采集脚本（单线程、随机 5–15 秒延迟、遇验证码暂停、断点续传）
- [ ] 实现 `pipeline/media-sync/`：一键将 `local-media/` 增量同步至 Cloudflare R2 并回写 `synced_to_r2: true`
- [ ] 配置仓库级独立 Git 身份与专用 SSH Key，完成首次干净推送及 `.github/workflows/validate-data.yml` CI 校验
- [ ] 完成首批 20–50 篇高质量语料归档与分类打标

### 验收标准（DoD）
1. Git 公开仓库体积仅包含纯文本（极轻量），`raw/` 与 `local-media/` 均未进入版本历史；
2. Git 提交历史经校验 100% 仅显示独立账号与 noreply 邮箱；
3. 图片通过 R2 域名稳定访问，响应头包含长效缓存策略。

---

## Phase 3：学术档案风静态网站（V1 上线）

### 输入
- Phase 2 积累的语料库 + 首批手工整理的事件时间线（`data/timeline/events.yaml`）、5–10 个飞学词典词条（`data/glossary/`）、1–2 篇深度拆解长文（`data/essays/`）
- 独立自定义域名（推荐 `feiology.org` + `media.feiology.org`）

### 交付清单
- [ ] 初始化 `site/`（Astro + Tailwind CSS + Content Collections）
- [ ] 实现四大核心频道：首页概览、语料档案库（多维标签筛选）、飞学词典 Wiki（双向链接与悬浮释义）、双线事件时间线、深度拆解长文
- [ ] 集成 `remark` 插件将 `media://` 自动解析为 `MEDIA_BASE_URL` 并支持图片灯箱放大（适配长截图阅读）
- [ ] 集成 **Pagefind** 实现纯静态中文全文检索
- [ ] 配置 GitHub Actions 自动构建并部署至 **Cloudflare Pages**，绑定自定义域名

### 验收标准（DoD）
1. `git push` 后自动构建并发布上线，桌面端与移动端排版克制清晰；
2. 中文关键词全文检索准确命中语料、词条与长文；
3. 自定义域名在中国大陆常规网络环境下可直接打开且图片无裂图。

---

## Phase 4：多源扩展与开放研究协作（演进期）

### 交付清单
- [ ] 沿用统一 Schema 扩展其他平台适配器（微博、小红书、节目逐字稿）
- [ ] 构建期静态统计看板（话术分类统计、时间分布热度、高频词索引）
- [ ] 完善 GitHub Issue 贡献模板（语料投稿、词条修订、内容撤稿通道）
