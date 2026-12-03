import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "astro/config";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const LOCAL_MEDIA_DIR = path.join(REPO_ROOT, "local-media");
const MANIFEST_INDEX_PATH = path.join(REPO_ROOT, "data/manifest/index.json");
const SITE_URL = process.env.SITE_URL || "https://feiology.github.io";
const RAW_BASE = (process.env.SITE_BASE || "/").trim();
const BASE_PREFIX =
  RAW_BASE === "/" || RAW_BASE === ""
    ? ""
    : `/${RAW_BASE.replace(/^\/+|\/+$/g, "")}`;
const ASTRO_BASE = BASE_PREFIX || "/";
const MEDIA_BASE_URL = (
  process.env.MEDIA_BASE_URL || `${BASE_PREFIX}/local-media`
).replace(/\/+$/, "");

function withBasePrefix(pathname) {
  if (!pathname || typeof pathname !== "string") return pathname;
  if (!pathname.startsWith("/") || pathname.startsWith("//")) return pathname;
  if (!BASE_PREFIX) return pathname;
  if (pathname === BASE_PREFIX || pathname.startsWith(`${BASE_PREFIX}/`)) {
    return pathname;
  }
  return `${BASE_PREFIX}${pathname}`;
}

const MIME_BY_EXT = {
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
};

function loadArchivedTopicIdSet() {
  try {
    if (!fs.existsSync(MANIFEST_INDEX_PATH)) return new Set();
    const raw = JSON.parse(fs.readFileSync(MANIFEST_INDEX_PATH, "utf8"));
    const ids = new Set();
    for (const key of Object.keys(raw.items || {})) {
      const m = key.match(/^douban_topic_(\d+)$/);
      if (m && m[1]) ids.add(m[1]);
    }
    return ids;
  } catch {
    return new Set();
  }
}

function resolveMediaUrl(url) {
  if (typeof url === "string" && url.startsWith("media://")) {
    const filename = url.slice("media://".length).replace(/^\/+/, "");
    return `${MEDIA_BASE_URL}/${filename}`;
  }
  return url;
}

function extractPlainText(node) {
  if (!node || typeof node !== "object") return "";
  if (typeof node.value === "string") return node.value;
  if (Array.isArray(node.children)) {
    return node.children.map(extractPlainText).join("");
  }
  return "";
}

function getStandaloneImage(node) {
  if (!node || node.type !== "paragraph" || !Array.isArray(node.children)) {
    return null;
  }
  const meaningful = node.children.filter(
    (c) => !(c.type === "text" && String(c.value || "").trim() === "")
  );
  if (meaningful.length === 1 && meaningful[0].type === "image") {
    return meaningful[0];
  }
  return null;
}

function makeEl(hName, hProperties, children = []) {
  return {
    type: "feiologyElement",
    data: { hName, hProperties },
    children,
  };
}

function makeGalleryNode(images) {
  const isSingle = images.length === 1;
  const tiles = images.map((img, idx) => {
    const src = resolveMediaUrl(img.url);
    const alt = img.alt || `归档配图 ${idx + 1}`;
    return makeEl("figure", { className: ["media-tile"] }, [
      makeEl("img", {
        src,
        alt,
        loading: "lazy",
        decoding: "async",
        "data-lightbox": "true",
      }),
      makeEl("span", { className: ["media-zoom-hint"] }, [
        { type: "text", value: isSingle ? "点击查看大图" : `${idx + 1}/${images.length}` },
      ]),
    ]);
  });

  if (isSingle) {
    return makeEl("div", { className: ["media-single-wrap"] }, tiles);
  }
  return makeEl(
    "div",
    { className: ["media-gallery"], "data-count": String(images.length) },
    tiles
  );
}

function groupConsecutiveImages(nodes) {
  const out = [];
  let i = 0;
  while (i < nodes.length) {
    const img = getStandaloneImage(nodes[i]);
    if (!img) {
      out.push(nodes[i]);
      i += 1;
      continue;
    }
    const run = [img];
    let j = i + 1;
    while (j < nodes.length) {
      const nextImg = getStandaloneImage(nodes[j]);
      if (!nextImg) break;
      run.push(nextImg);
      j += 1;
    }
    out.push(makeGalleryNode(run));
    i = j;
  }
  return out;
}

function isEmbedLinkCardBlockquote(node) {
  if (!node || node.type !== "blockquote" || !Array.isArray(node.children)) {
    return false;
  }
  const firstText = extractPlainText(node.children[0]).trim();
  return firstText.startsWith("[外链卡片]");
}

function makeEmbedLinkCardNode(node, archivedTopicIds) {
  const firstPara = node.children[0];
  let linkNode = null;
  function findLink(n) {
    if (!n || typeof n !== "object" || linkNode) return;
    if (n.type === "link") {
      linkNode = n;
      return;
    }
    if (Array.isArray(n.children)) {
      for (const c of n.children) findLink(c);
    }
  }
  findLink(firstPara);

  const rawHref = linkNode?.url || "";
  const titleText = linkNode
    ? extractPlainText(linkNode).trim()
    : extractPlainText(firstPara).replace(/^\[外链卡片\]\s*/, "").trim();

  const topicMatch = rawHref.match(/(?:\/group\/topic\/|%2Fgroup%2Ftopic%2F)(\d+)/);
  const archivedId =
    topicMatch && topicMatch[1] && archivedTopicIds.has(topicMatch[1])
      ? topicMatch[1]
      : null;

  const href = archivedId ? withBasePrefix(`/corpus/db-${archivedId}`) : rawHref;
  const isInternal = Boolean(archivedId);

  const descLines = node.children
    .slice(1)
    .map((c) => extractPlainText(c).trim())
    .filter(Boolean);
  const firstParaText = extractPlainText(firstPara);
  const afterTitle = firstParaText.includes("\n")
    ? firstParaText.split("\n").slice(1).join(" ").trim()
    : "";
  const combinedDesc = [afterTitle, ...descLines]
    .filter(Boolean)
    .join(" ")
    .replace(/\s*—\s*\*?转载自：[^*]+\*?\s*$/, "")
    .trim();

  const cardChildren = [
    makeEl("div", { className: ["embed-card-title"] }, [
      { type: "text", value: titleText || href },
    ]),
  ];

  if (combinedDesc && !/^https?:\/\//.test(combinedDesc)) {
    cardChildren.push(
      makeEl("p", { className: ["embed-card-desc"] }, [
        { type: "text", value: combinedDesc },
      ])
    );
  }

  cardChildren.push(
    makeEl("span", { className: ["embed-card-meta"] }, [
      {
        type: "text",
        value: isInternal
          ? `站内已归档 · DOC-DB-${archivedId} →`
          : "外部引用链接 ↗",
      },
    ])
  );

  const props = isInternal
    ? { className: ["embed-card", "is-internal"], href }
    : {
        className: ["embed-card"],
        href,
        target: "_blank",
        rel: "noopener noreferrer",
      };

  return makeEl("a", props, cardChildren);
}

/**
 * Remark plugin (pure MDAST hName/hProperties nodes — never stripped by rehype):
 * 1. Rewrites all `media://<filename>` URLs to `${MEDIA_BASE_URL}/<filename>`.
 * 2. Splits corpus posts into clean `body` and `comments` tab panels.
 * 3. Groups consecutive screenshots into responsive grids and upgrades Douban embed cards.
 */
function remarkFeiologyEditorial() {
  return (tree) => {
    const archivedTopicIds = loadArchivedTopicIdSet();

    function visitMediaAndLinks(node) {
      if (!node || typeof node !== "object") return;
      if (node.type === "image" && typeof node.url === "string") {
        node.url = resolveMediaUrl(node.url);
      }
      if (node.type === "link" && typeof node.url === "string") {
        if (/^\/(?:corpus|topics|glossary|essays|timeline|search)(?:\/|$)/.test(node.url)) {
          node.url = withBasePrefix(node.url);
        }
      }
      if (Array.isArray(node.children)) {
        for (const child of node.children) visitMediaAndLinks(child);
      }
    }
    visitMediaAndLinks(tree);

    if (!Array.isArray(tree.children)) return;

    const commentsHeadingIdx = tree.children.findIndex(
      (n) =>
        n.type === "heading" &&
        n.depth === 2 &&
        extractPlainText(n).trim() === "精选评论归档"
    );

    if (commentsHeadingIdx === -1) {
      tree.children = groupConsecutiveImages(tree.children);
      return;
    }

    let bodyNodes = tree.children.slice(0, commentsHeadingIdx);
    const commentNodes = tree.children.slice(commentsHeadingIdx + 1);

    if (
      bodyNodes.length > 0 &&
      bodyNodes[0].type === "heading" &&
      bodyNodes[0].depth === 2 &&
      extractPlainText(bodyNodes[0]).trim() === "正文"
    ) {
      bodyNodes = bodyNodes.slice(1);
    }
    if (
      bodyNodes.length > 0 &&
      bodyNodes[bodyNodes.length - 1].type === "thematicBreak"
    ) {
      bodyNodes = bodyNodes.slice(0, -1);
    }

    const transformedBody = groupConsecutiveImages(
      bodyNodes.map((n) =>
        isEmbedLinkCardBlockquote(n)
          ? makeEmbedLinkCardNode(n, archivedTopicIds)
          : n
      )
    );

    tree.children = [
      makeEl(
        "div",
        { className: ["tab-panel", "is-active"], "data-tab-panel": "body" },
        transformedBody
      ),
      makeEl(
        "div",
        { className: ["tab-panel", "comments-stream"], "data-tab-panel": "comments" },
        commentNodes
      ),
    ];
  };
}

/**
 * Vite plugin: serves `../local-media/*` at `/local-media/*` during `astro dev` & `astro preview`.
 */
function serveLocalMediaPlugin() {
  const middleware = (req, res, next) => {
    const reqUrl = req.url || "";
    if (!reqUrl.startsWith("/local-media/")) {
      return next();
    }
    const rawName = decodeURIComponent(
      reqUrl.slice("/local-media/".length).split("?")[0] || ""
    );
    if (!/^[a-f0-9]{12}\.[a-z0-9]+$/i.test(rawName)) {
      res.statusCode = 400;
      res.end("Invalid media filename");
      return;
    }
    const filePath = path.join(LOCAL_MEDIA_DIR, rawName);
    if (!fs.existsSync(filePath)) {
      res.statusCode = 404;
      res.end("Media not found");
      return;
    }
    const ext = path.extname(rawName).toLowerCase();
    res.setHeader("Content-Type", MIME_BY_EXT[ext] || "application/octet-stream");
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    res.end(fs.readFileSync(filePath));
  };

  return {
    name: "feiology-local-media",
    configureServer(server) {
      server.middlewares.use(middleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use(middleware);
    },
  };
}

export default defineConfig({
  site: SITE_URL,
  base: ASTRO_BASE,
  markdown: {
    remarkPlugins: [remarkFeiologyEditorial],
  },
  vite: {
    plugins: [serveLocalMediaPlugin()],
    server: {
      fs: {
        allow: [REPO_ROOT],
      },
    },
  },
});
