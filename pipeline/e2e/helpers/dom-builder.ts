export interface DomAuthorSpec {
  id: string;
  name: string;
  isDeactivated?: boolean;
  deactivatedWithEmptyHref?: boolean;
}

export type DomBodyBlockSpec =
  | { type: "paragraph"; text: string }
  | {
      type: "image";
      src?: string;
      dataOriginalUrl?: string;
      dataPhotoUrl?: string;
      alt?: string;
      omitUrls?: boolean;
    }
  | {
      type: "link_card";
      title: string;
      url: string;
      desc?: string;
      source?: string;
      coverUrl?: string;
    };

export interface DomCommentPhotoSpec {
  src?: string;
  dataOriginalUrl?: string;
  dataPhotoUrl?: string;
  isGifHint?: boolean;
  omitUrls?: boolean;
}

export interface DomCommentQuoteSpec {
  refCid?: string;
  authorId?: string;
  authorName?: string;
  isDeactivated?: boolean;
  shortText: string;
  expandedText?: string;
}

export interface DomCommentSpec {
  cid: string;
  author: DomAuthorSpec;
  isOp?: boolean;
  publishedAt: string;
  ipLocation?: string;
  likeCount: number;
  voted?: boolean;
  omitZeroCount?: boolean;
  opLiked?: boolean;
  paragraphs: string[];
  quote?: DomCommentQuoteSpec;
  photos?: DomCommentPhotoSpec[];
}

export interface DomTopicPageSpec {
  group?: {
    id: string;
    name: string;
    url?: string;
  };
  topicId: string;
  title: string;
  tabHint?: string;
  author: DomAuthorSpec;
  publishedAt: string;
  updatedAt?: string;
  ipLocation?: string;
  metrics?: {
    replyCount?: number;
    likeCount?: number;
    collectCount?: number;
    repostCount?: number;
  };
  bodyBlocks: DomBodyBlockSpec[];
  popularComments?: DomCommentSpec[];
  ordinaryComments?: DomCommentSpec[];
  nextPageHref?: string;
}

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderAuthorLink(author: DomAuthorSpec): string {
  if (author.isDeactivated) {
    if (author.deactivatedWithEmptyHref) {
      return `<a href="">该用户已注销</a>`;
    }
    return `<span>该用户已注销</span>`;
  }
  return `<a href="https://www.douban.com/people/${escapeHtml(author.id)}/">${escapeHtml(
    author.name
  )}</a>`;
}

function renderCommentItem(c: DomCommentSpec): string {
  const voteLabel =
    c.likeCount === 0 && c.omitZeroCount
      ? "赞"
      : `${c.voted ? "已赞" : "赞"} (${c.likeCount})`;

  const opIcon = c.isOp ? `<span class="topic-author-icon">楼主</span>` : "";
  const pubTimeStr = c.ipLocation
    ? `${c.publishedAt} ${c.ipLocation}`
    : c.publishedAt;

  const quoteHtml = c.quote
    ? `<div class="reply-quote">
        <div class="reply-quote-content"${
          c.quote.authorId !== undefined
            ? ` data-author-id="${escapeHtml(c.quote.authorId)}"`
            : ""
        }${
          c.quote.refCid !== undefined
            ? ` data-ref-cid="${escapeHtml(c.quote.refCid)}"`
            : ""
        }>
          <span class="short ref-content">${escapeHtml(c.quote.shortText)}</span>
          ${
            c.quote.expandedText
              ? `<span class="all ref-content">${escapeHtml(c.quote.expandedText)}</span>`
              : ""
          }
          <span class="pubdate">${
            c.quote.isDeactivated
              ? `<span>该用户已注销</span>`
              : c.quote.authorId
              ? `<a href="https://www.douban.com/people/${escapeHtml(
                  c.quote.authorId
                )}/">${escapeHtml(c.quote.authorName ?? "")}</a>`
              : `<span>${escapeHtml(c.quote.authorName ?? "")}</span>`
          }</span>
        </div>
      </div>`
    : "";

  const photosHtml =
    c.photos && c.photos.length > 0
      ? `<div class="comment-photos">${c.photos
          .map((p) => {
            const attrs: string[] = ['class="cmt-img"'];
            if (!p.omitUrls) {
              if (p.src) attrs.push(`src="${escapeHtml(p.src)}"`);
              if (p.dataOriginalUrl) {
                attrs.push(`data-original-url="${escapeHtml(p.dataOriginalUrl)}"`);
              }
              if (p.dataPhotoUrl) {
                attrs.push(`data-photo-url="${escapeHtml(p.dataPhotoUrl)}"`);
              }
            }
            const imgTag = `<img ${attrs.join(" ")} />`;
            return p.isGifHint
              ? `<div class="image-gif-container" data-render-type="video">${imgTag}</div>`
              : imgTag;
          })
          .join("")}</div>`
      : "";

  const opLikedHtml = c.opLiked
    ? `<span class="reaction-text">楼主赞过</span>`
    : "";

  return `<li class="clearfix comment-item reply-item" id="${escapeHtml(
    c.cid
  )}" data-cid="${escapeHtml(c.cid)}" data-author-id="${escapeHtml(
    c.author.id
  )}">
    <div class="user-face"><a href="https://www.douban.com/people/${escapeHtml(
      c.author.id
    )}/"><img src="https://img1.doubanio.com/icon/u${escapeHtml(
    c.author.id || "0"
  )}.jpg" /></a></div>
    <div class="reply-doc content">
      <div class="bg-img-green">
        <h4>
          ${renderAuthorLink(c.author)}
          ${opIcon}
          <span class="pubtime">${escapeHtml(pubTimeStr)}</span>
        </h4>
      </div>
      ${quoteHtml}
      <div class="reply-content">
        <div class="markdown">${c.paragraphs
          .map((p) => `<p>${escapeHtml(p)}</p>`)
          .join("")}</div>
      </div>
      ${photosHtml}
      <div class="operation_div">
        <a href="javascript:;" class="comment-vote lnk-fav">${escapeHtml(voteLabel)}</a>
        ${opLikedHtml}
      </div>
    </div>
  </li>`;
}

function renderBodyBlock(block: DomBodyBlockSpec): string {
  if (block.type === "paragraph") {
    return `<p>${escapeHtml(block.text)}</p>`;
  }
  if (block.type === "image") {
    const attrs: string[] = ['class="dou-preview-image"'];
    if (!block.omitUrls) {
      if (block.src) attrs.push(`src="${escapeHtml(block.src)}"`);
      if (block.dataOriginalUrl) {
        attrs.push(`data-original-url="${escapeHtml(block.dataOriginalUrl)}"`);
      }
      if (block.dataPhotoUrl) {
        attrs.push(`data-photo-url="${escapeHtml(block.dataPhotoUrl)}"`);
      }
    }
    if (block.alt !== undefined) {
      attrs.push(`alt="${escapeHtml(block.alt)}"`);
    }
    return `<div class="image-container"><div class="image-wrapper"><img ${attrs.join(
      " "
    )} /></div></div>`;
  }
  const coverHtml = block.coverUrl
    ? `<div class="link-card-cover"><img src="${escapeHtml(block.coverUrl)}" /></div>`
    : "";
  const descHtml = block.desc
    ? `<div class="link-card-desc">${escapeHtml(block.desc)}</div>`
    : "";
  const sourceHtml = block.source
    ? `<div class="link-card-source">${escapeHtml(block.source)}</div>`
    : "";
  return `<div class="link-card">
    <a href="${escapeHtml(block.url)}">
      ${coverHtml}
      <div class="link-card-info">
        <div class="link-card-title">${escapeHtml(block.title)}</div>
        ${descHtml}
        ${sourceHtml}
      </div>
    </a>
  </div>`;
}

export function buildDoubanTopicHtml(spec: DomTopicPageSpec): string {
  const group = spec.group ?? {
    id: "766393",
    name: "一直下小雪",
    url: "https://www.douban.com/group/766393/",
  };
  const groupUrl = group.url ?? `https://www.douban.com/group/${group.id}/`;

  const updateTimeHtml = spec.updatedAt
    ? `<span class="update-time">${escapeHtml(spec.updatedAt)}</span>`
    : "";
  const ipHtml = spec.ipLocation
    ? `<span class="ip-location">${escapeHtml(spec.ipLocation)}</span>`
    : "";

  const popularHtml =
    spec.popularComments !== undefined
      ? `<div class="popular-hd">最赞回复</div>
         <ul class="popular-bd">
           ${spec.popularComments.map(renderCommentItem).join("\n")}
         </ul>`
      : "";

  const ordinaryHtml = (spec.ordinaryComments ?? []).map(renderCommentItem).join("\n");

  const paginatorHtml = spec.nextPageHref
    ? `<div class="paginator">
         <span class="next"><a href="${escapeHtml(spec.nextPageHref)}">后页&gt;</a></span>
       </div>`
    : "";

  const tabHintHtml = spec.tabHint
    ? `<div class="topic-tab-tag"><span class="tab-label">${escapeHtml(
        spec.tabHint
      )}</span></div>`
    : "";

  const metricsHtml = spec.metrics
    ? `<div class="sns-bar">
         ${
           spec.metrics.likeCount !== undefined
             ? `<span class="react-num">${spec.metrics.likeCount}</span>`
             : ""
         }
         ${
           spec.metrics.collectCount !== undefined
             ? `<span class="fav-num">${spec.metrics.collectCount}</span>`
             : ""
         }
         ${
           spec.metrics.repostCount !== undefined
             ? `<span class="rec-num">${spec.metrics.repostCount}</span>`
             : ""
         }
       </div>`
    : "";

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>${escapeHtml(spec.title)} (豆瓣)</title></head>
<body>
  <div id="wrapper">
    <div id="content">
      <h1>\n  ${escapeHtml(spec.title)}\n</h1>
      <div class="grid-16-8 clearfix">
        <div class="article">
          <div class="topic-content clearfix">
            <div class="user-face">
              <a href="https://www.douban.com/people/${escapeHtml(spec.author.id)}/">
                <img src="https://img1.doubanio.com/icon/u${escapeHtml(
                  spec.author.id || "0"
                )}.jpg" />
              </a>
            </div>
            <div class="topic-doc">
              <h3>
                <span class="from">来自: ${renderAuthorLink(spec.author)}</span>
              </h3>
              <div class="topic-meta">
                <span class="create-time color-green">${escapeHtml(spec.publishedAt)}</span>
                ${updateTimeHtml}
                ${ipHtml}
              </div>
              ${tabHintHtml}
            </div>
          </div>
          <div id="link-report">
            <div class="topic-content clearfix">
              <div class="rich-content topic-richtext">${spec.bodyBlocks
                .map(renderBodyBlock)
                .join("")}</div>
            </div>
          </div>
          ${metricsHtml}
          <div id="comments" data-reply-count="${spec.metrics?.replyCount ?? ""}">
            ${popularHtml}
            <ul class="topic-reply">
              ${ordinaryHtml}
            </ul>
            ${paginatorHtml}
          </div>
        </div>
        <div class="aside">
          <div class="group-item">
            <div class="title">
              <a href="${escapeHtml(groupUrl)}">${escapeHtml(group.name)}</a>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</body>
</html>`;
}

export function buildAuthorPaginationHtml(options: {
  topicId: string;
  title?: string;
  comments: DomCommentSpec[];
  nextPageHref?: string;
}): string {
  return buildDoubanTopicHtml({
    topicId: options.topicId,
    title: options.title ?? "只看楼主",
    author: { id: "op_100", name: "楼主" },
    publishedAt: "2026-12-02 12:00:00",
    bodyBlocks: [],
    ordinaryComments: options.comments,
    nextPageHref: options.nextPageHref,
  });
}

export function buildSecurityChallengeHtml(
  kind: "login" | "sec" | "sorry" | "captcha"
): string {
  if (kind === "login") {
    return `<!DOCTYPE html><html><head><title>登录豆瓣</title></head><body>
      <form action="https://www.douban.com/accounts/login" method="post">
        <input name="username" /><input name="password" type="password" />
      </form>
    </body></html>`;
  }
  if (kind === "sec") {
    return `<!DOCTYPE html><html><head><title>安全验证</title></head><body>
      <script>location.href="https://sec.douban.com/b?r=https://www.douban.com";</script>
      <div>请完成安全验证 (sec.douban.com)</div>
    </body></html>`;
  }
  if (kind === "sorry") {
    return `<!DOCTYPE html><html><head><title>请求异常</title></head><body>
      <div>检测到异常请求，请稍后再试 /misc/sorry</div>
    </body></html>`;
  }
  return `<!DOCTYPE html><html><head><title>验证码</title></head><body>
    <div id="captcha"><img src="/misc/captcha" /><input name="captcha-solution" placeholder="请输入验证码" /></div>
  </body></html>`;
}
