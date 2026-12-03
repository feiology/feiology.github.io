# feiology（飞学）

> 开放语料库 · 数字档案馆 · 话术拆解研究站

`feiology` 是一个围绕综艺节目《后会友期》及相关公共讨论（“飞学”现象）建立的本地采集、结构化清洗、开源存档与静态站点发布项目。核心目标是对易挥发的公共讨论进行**防失效留存、强脱敏归档、时间线梳理与话术文本研究**。

---

## 核心设计文档

开发与多智能体协作（Teamwork）均以 `docs/` 为唯一事实来源（Single Source of Truth）：

- [架构与技术决策](docs/ARCHITECTURE.md) — 技术栈、脱敏规范、图片防炸与 Cloudflare 方案、Git 账号隔离规范
- [数据结构契约](docs/DATA_SCHEMA.md) — 原始包、清洗语料 Markdown、评论、媒体索引、词典与时间线 Schema
- [分阶段路线图](docs/ROADMAP.md) — Phase 1–4 里程碑清单与验收标准
- [Phase 1 详细设计](docs/phases/phase-1-pipeline.md) — 豆瓣「一直下小雪」DOM 实测、油猴脚本与本地接收服务协议

---

## 目录结构

```text
feiology/
├── docs/                  # 架构、数据契约、路线图与阶段详细设计
├── data/                  # 【公开核心资产】清洗后语料、词典、深度分析、时间线与去重索引
│   ├── corpus/douban/     # 清洗并强脱敏后的豆瓣归档 Markdown
│   ├── glossary/          # 飞学词典 / Wiki 词条
│   ├── essays/            # 深度话术拆解与长文研究
│   ├── timeline/          # 事件时间线结构化数据
│   └── manifest/          # 去重索引（index.json）与媒体映射（media-map.json）
├── pipeline/              # 本地采集、接收、清洗、校验与媒体同步工具链（TypeScript）
│   ├── shared/            # 共享数据契约类型与常量
│   ├── userscript/        # 豆瓣浏览器油猴一键归档脚本
│   ├── receiver/          # 本地 HTTP 接收服务（即时下载签名图片并落盘 raw）
│   ├── cleaner/           # 强脱敏、Markdown 生成与 Zod 校验
│   └── media-sync/        # WebP 压缩、内容哈希重命名与 Cloudflare R2 同步
├── site/                  # Astro + Tailwind + Pagefind 静态研究站（Phase 3 启动）
├── raw/                   # [Git Ignored] 本地原始抓取快照（严禁提交到公仓）
└── local-media/           # [Git Ignored] 本地原图与压缩缓存（同步至 R2，不入 Git）
```

---

## 合规与隐私声明

1. **研究与存档用途**：本项目仅收录公开公共讨论文本，用于语言学、传播学与网络文化现象研究存档。
2. **A 级强脱敏**：所有公开语料中的普通发帖人及评论者均做去标识化处理（`OP`、`评论者 #A01` 等），不公开普通网友原昵称、个人主页链接及头像。
3. **撤稿通道**：若原始内容作者希望移除对应归档记录，请通过 GitHub Issue 或仓库维护联系方式提出申请，核实后将及时隐藏或删除。

---

## 仓库初始化提醒（Git 身份隔离）

> 首次 `git init` 与推送前，请务必先配置**本仓库独立账号**的 `user.name` / `user.email`（推荐使用 GitHub noreply 邮箱）及专用 SSH Key，详见 [ARCHITECTURE.md 第 6 节](docs/ARCHITECTURE.md#6-git-账号与身份隔离规范)。
