# feiology 上线部署实操手册

本手册提供 **0 元免费起步（推荐）** 与 **未来自定义域名 + Cloudflare 升级** 两条平滑演进路线。两条路线共用同一份纯文本仓库，切换只需改一个 `MEDIA_BASE_URL` 环境变量。

---

## 第一步：独立 GitHub 账号隔离准备（100% 不碰工作账号）

### 1. 准备独立 GitHub 账号与专用 SSH Key
- 用非工作邮箱注册/登录你的独立 GitHub 账号（如果直接把用户名起成 `feiology` 或类似好记的名字，免费网址会非常干净）。
- 在该账号 **Settings → Emails** 勾选 **Keep my email addresses private**，记下匿名 noreply 邮箱（形如 `12345678+<小号用户名>@users.noreply.github.com`）。
- 在终端为本项目单独生成一把 SSH Key（绝不覆盖默认工作 Key）：
  ```bash
  ssh-keygen -t ed25519 -C "feiology-archive" -f ~/.ssh/id_ed25519_feiology
  pbcopy < ~/.ssh/id_ed25519_feiology.pub
  ```
- 将复制的公钥添加到独立 GitHub 账号的 **Settings → SSH and GPG keys → New SSH key**。

### 2. 在独立账号下新建 2 个空仓库（均不要勾选 Initialize README）
1. **主仓库**：`feiology`（或者直接命名为 `<小号用户名>.github.io`，这样主站地址没有 `/feiology` 后缀，例如 `https://feiology.github.io/`）
2. **独立媒体仓库**（0 元防炸图床）：`feiology-media`（专门存放 `local-media/` 里的压缩 WebP/GIF，让主仓库永远保持极轻量纯文本）

---

## 方案 A：0 元免费上线（GitHub Pages 主站 + GitHub Pages 独立媒体仓，推荐起步）

无需买域名、无需绑信用卡，且 `*.github.io` 在中国大陆的直连可用性远优于 `*.pages.dev` / `*.vercel.app`。

### 1. 推送图片到独立媒体仓库 `feiology-media`
在一个临时本地目录（例如 `~/feiology-media-stage`，不要建在 `feiology` 里面）同步 `local-media/`：
```bash
mkdir -p ~/feiology-media-stage && cd ~/feiology-media-stage
git init -b main
git config --local user.name "<小号用户名>"
git config --local user.email "<noreply邮箱>"
git config --local commit.gpgsign false
git config --local core.sshCommand "ssh -i ~/.ssh/id_ed25519_feiology -o IdentitiesOnly=yes"

# 禁用 Jekyll 加速静态文件发布
touch .nojekyll
cp /Users/liyun/feiology/local-media/* ./

git add .
git commit -m "media: initial archive assets"
git remote add origin git@github.com:<小号用户名>/feiology-media.git
git push -u origin main
```
然后进入 GitHub 仓库 `feiology-media` → **Settings → Pages** → Source 选 **Deploy from a branch** → 分支选 **`main` / `(root)`** → **Save**。
等待 1 分钟后，打开 `https://<小号用户名>.github.io/feiology-media/ce7d4d792e27.webp` 看到图片即图床生效！

### 2. 初始化主仓库 `feiology` 并首次干净推送
```bash
cd /Users/liyun/feiology
git init -b main

# 仅作用于当前仓库，绝不影响本机全局工作配置
git config --local user.name "<小号用户名>"
git config --local user.email "<noreply邮箱>"
git config --local commit.gpgsign false
git config --local core.sshCommand "ssh -i ~/.ssh/id_ed25519_feiology -o IdentitiesOnly=yes"

# 推送前强制自检：确认无工作身份、无 raw/ 与 local-media/、语料校验通过
git config --local --list
git status
pnpm validate

git add .
git commit -m "chore: initial feiology archive, pipeline, and static site"
git log -n 1 --format="%h %an <%ae> %s"

git remote add origin git@github.com:<小号用户名>/feiology.git
git push -u origin main
```

### 3. 开启主仓库 GitHub Pages 自动部署
进入主仓库 `feiology` → **Settings → Pages** → **Build and deployment → Source** 选择 **`GitHub Actions`**。

之后只需在 **Actions** 页签手动触发一次 `Deploy to GitHub Pages`（或以后每次 `git push` 自动触发）：
- `.github/workflows/deploy-pages.yml` 会自动检测站点根路径（无论是 `/` 还是 `/feiology/`）并自动将图片地址指向 `https://<小号用户名>.github.io/feiology-media`；
- 约 1 分钟即可在 `https://<小号用户名>.github.io/feiology/`（或 `https://<小号用户名>.github.io/`）直接手机/电脑打开访问！

### 日常发新帖更新流程（0 元方案）
```bash
# 1. Chrome 油猴脚本一键归档新帖（pnpm receiver 自动下载防炸图并清洗脱敏）
# 2. 拷贝新增图片到独立媒体仓并推送
cp -n /Users/liyun/feiology/local-media/* ~/feiology-media-stage/
cd ~/feiology-media-stage && git add . && git commit -m "media: sync new assets" && git push

# 3. 主仓校验并推送（GitHub Actions 约 1 分钟自动部署上线）
cd /Users/liyun/feiology && pnpm validate && git add data/ && git commit -m "archive: update corpus/topics" && git push
```

---

## 方案 B：未来无缝升级（独立域名 + Cloudflare R2 + Cloudflare Pages）

当图片量超过几百 MB 或希望使用独立品牌域名（如 `feiology.org`）时，无需改任何文章正文：

1. **注册海外域名**：推荐在 Cloudflare Registrar 或 Porkbun 注册（不走国内注册商，规避备案与审查风险）。
2. **开通 Cloudflare R2**：建桶 `feiology-media`，绑定自定义域名 `media.<你的域名>`，在本地 `.env` 填入 `R2_ACCOUNT_ID` / `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` / `R2_BUCKET_NAME`，执行：
   ```bash
   pnpm media:sync -- --dry-run
   pnpm media:sync
   ```
   （上传自动附带 `Cache-Control: public, max-age=31536000, immutable` 长效边缘缓存头，零出口流量费）。
3. **切换站点图床域名**：
   - 若继续用 GitHub Pages：在仓库 **Settings → Secrets and variables → Actions → Variables** 添加 `MEDIA_BASE_URL` = `https://media.<你的域名>`；
   - 若切到 Cloudflare Pages：连接该 GitHub 仓库，Build command 填 `pnpm site:build`，Output directory 填 `site/dist`，环境变量配 `NODE_VERSION=24` 与 `MEDIA_BASE_URL=https://media.<你的域名>`，绑定主域名即可。
