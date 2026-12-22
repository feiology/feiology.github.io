import { describe, expect, it } from "vitest";
import {
  detectDeletedOrLockedTopic,
  detectDoubanCircuitBreaker,
  extractNextPaginatorUrl,
  mergeCommentsFromExtraPage,
  parseCaptureTargets,
  parseGroupListPage,
  parseTopicDocument,
} from "./parser.js";

describe("douban-browser parser", () => {
  it("parses group discussion list rows, elite badges, and non-content flags", () => {
    const html = `
      <html>
        <body>
          <div id="db-global-nav">
            <li class="nav-user-account"><a href="/people/123/">user</a></li>
          </div>
          <table class="olt">
            <tr>
              <td class="title">
                <a href="https://www.douban.com/group/topic/508949287/" title="飞学王道｜海外足迹">飞学王道｜海外足迹</a>
                <span class="elite-icon">精华</span>
              </td>
              <td><a href="https://www.douban.com/people/bow0085/">bow0085</a></td>
              <td class="r-count">59</td>
              <td class="time">12-17 04:54</td>
            </tr>
            <tr>
              <td class="title">
                <a href="https://www.douban.com/group/topic/508933731/">12.16闲聊楼</a>
              </td>
              <td><a href="https://www.douban.com/people/moon/">Moon</a></td>
              <td class="r-count">1293</td>
              <td class="time">12-17 09:48</td>
            </tr>
          </table>
          <div class="paginator"><span class="next"><a href="?start=25&type=new">后页</a></span></div>
        </body>
      </html>
    `;

    const parsed = parseGroupListPage(
      html,
      "https://www.douban.com/group/766393/discussion?start=0&type=new"
    );

    expect(parsed.logged_in_nav).toBe(true);
    expect(parsed.has_next_page).toBe(true);
    expect(parsed.rows).toHaveLength(2);

    expect(parsed.rows[0]).toMatchObject({
      topic_id: "508949287",
      title: "飞学王道｜海外足迹",
      author: "bow0085",
      reply_count: 59,
      is_elite: true,
      is_non_content: false,
    });
    expect(parsed.rows[1]).toMatchObject({
      topic_id: "508933731",
      reply_count: 1293,
      is_non_content: true,
    });
  });

  it("extracts topic body, #horizontal-root gallery images, 0-like image comments, and prevents momo OP collision", () => {
    const html = `
      <html>
        <body>
          <div id="content">
            <h1>飞学王道｜测试原图与防同名冲突</h1>
            <div class="group-item"><div class="title"><a href="/group/766393/">一直下小雪</a></div></div>
            <div class="topic-doc">
              <h3>
                <span class="from">来自: <a href="https://www.douban.com/people/111111/">momo</a></span>
                <span class="create-time">2026-12-17 08:30:00</span>
                <span class="create-ip">IP属地：江苏</span>
              </h3>
              <div id="link-report">
                <div class="rich-content topic-richtext">
                  <p>正文第一段。</p>
                  <div class="image-container">
                    <img src="https://img1.doubanio.com/view/group_topic/m/public/p1.webp" data-original-url="https://img1.doubanio.com/view/group_topic/l/public/p1.webp?sa_cv=123" alt="图一" />
                  </div>
                </div>
              </div>
              <div id="horizontal-root">
                <img src="https://img1.doubanio.com/view/group_topic/l/public/p1.webp?sa_cv=999" />
                <img src="https://img2.doubanio.com/view/group_topic/xl/public/p2.webp" />
              </div>
            </div>
            <ul class="topic-reply">
              <li class="comment-item reply-item" data-cid="c1">
                <div class="bg-img-green"><h4><a href="https://www.douban.com/people/222222/">momo</a> <span class="pubtime">2026-12-17 08:31:00 浙江</span></h4></div>
                <p class="reply-content">同名非楼主高赞</p>
                <a class="comment-vote">赞 (12)</a>
              </li>
              <li class="comment-item reply-item" data-cid="c2">
                <div class="bg-img-green"><h4><a href="https://www.douban.com/people/111111/">momo</a> <span class="pubtime">2026-12-17 08:32:00 江苏</span></h4></div>
                <p class="reply-content">真楼主补充</p>
                <a class="comment-vote">赞 (0)</a>
              </li>
              <li class="comment-item reply-item" data-cid="c3">
                <div class="bg-img-green"><h4><a href="https://www.douban.com/people/333333/">路人甲</a> <span class="pubtime">2026-12-17 08:33:00 广东</span></h4></div>
                <p class="reply-content"></p>
                <div class="comment-photos"><img class="cmt-img" src="https://img3.doubanio.com/view/group_topic/l/public/c3.webp" /></div>
                <a class="comment-vote">赞 (0)</a>
              </li>
              <li class="comment-item reply-item" data-cid="c4">
                <div class="bg-img-green"><h4><a href="https://www.douban.com/people/444444/">路人乙</a> <span class="pubtime">2026-12-17 08:34:00 北京</span></h4></div>
                <p class="reply-content">dd</p>
                <a class="comment-vote">赞 (0)</a>
              </li>
            </ul>
            <div class="paginator"><span class="next"><a href="?start=100">后页</a></span></div>
          </div>
        </body>
      </html>
    `;

    const parsed = parseTopicDocument(
      html,
      "https://www.douban.com/group/topic/508999999/",
      { categoryHint: "evidence" }
    );

    expect(parsed.bundle.capture_mode).toBe("playwright");
    expect(parsed.bundle.topic.id).toBe("508999999");
    expect(parsed.bundle.topic.author.id).toBe("111111");
    expect(parsed.bundle.topic.ip_location).toBe("江苏");
    expect(parsed.hasNextCommentPage).toBe(true);

    // 1 paragraph + 2 deduplicated body images (p1 deduped across inline & horizontal-root, plus p2)
    const imgBlocks = parsed.bundle.topic.body_blocks.filter(
      (b) => b.type === "image"
    );
    expect(imgBlocks).toHaveLength(2);

    // Only real OP (people/111111) goes to op_replies; non-OP momo (people/222222) stays in high_like
    expect(parsed.bundle.comments.op_replies).toHaveLength(1);
    expect(parsed.bundle.comments.op_replies[0]?.cid).toBe("c2");

    // c1 (12 likes) + c3 (0 likes but has image); c4 (0 likes, no image) skipped
    expect(parsed.bundle.comments.high_like.map((c) => c.cid)).toEqual(["c1", "c3"]);
    expect(parsed.bundle.comments.high_like[0]?.author.is_op).toBe(false);
    expect(parsed.bundle.comments.high_like[1]?.text).toBe("[图片回复]");
    expect(parsed.bundle.media_candidates).toHaveLength(3);

    // Extra page merge deduplicates existing cids
    const extraHtml = `
      <ul class="topic-reply">
        <li class="comment-item reply-item" data-cid="c2">
          <div class="bg-img-green"><h4><a href="https://www.douban.com/people/111111/">momo</a></h4></div>
          <p class="reply-content">重复</p>
        </li>
        <li class="comment-item reply-item" data-cid="c5">
          <div class="bg-img-green"><h4><a href="https://www.douban.com/people/111111/">momo</a></h4></div>
          <p class="reply-content">第二页楼主回复</p>
        </li>
      </ul>
    `;
    const seen = new Set(["c1", "c2", "c3"]);
    const extra = mergeCommentsFromExtraPage(
      extraHtml,
      "https://www.douban.com/group/topic/508999999/?author=1",
      "op",
      "111111",
      parsed.registry,
      seen
    );
    expect(extra).toHaveLength(1);
    expect(extra[0]?.cid).toBe("c5");

    expect(
      extractNextPaginatorUrl(html, "https://www.douban.com/group/topic/508999999/")
    ).toBe("https://www.douban.com/group/topic/508999999/?start=100");
  });

  it("triggers circuit breaker on 403/login/captcha and detects deleted topics", () => {
    expect(
      detectDoubanCircuitBreaker(403, "https://www.douban.com/group/766393/", "")
        .triggered
    ).toBe(true);
    expect(
      detectDoubanCircuitBreaker(
        200,
        "https://sec.douban.com/b?r=https%3A%2F%2Fwww.douban.com",
        "<html><title>安全验证</title></html>"
      ).triggered
    ).toBe(true);
    expect(
      detectDoubanCircuitBreaker(
        200,
        "https://www.douban.com/group/766393/",
        `<html><body><form action="/accounts/login"></form></body></html>`
      ).triggered
    ).toBe(true);
    expect(
      detectDoubanCircuitBreaker(
        200,
        "https://www.douban.com/group/766393/",
        `<html><body><table class="olt"><tr><td>登录豆瓣</td></tr></table></body></html>`
      ).triggered
    ).toBe(false);

    expect(
      detectDeletedOrLockedTopic(
        404,
        "<html><body>你访问的页面不存在</body></html>"
      ).unavailable
    ).toBe(true);
    expect(
      detectDeletedOrLockedTopic(
        200,
        "<html><body><p>该讨论已被删除</p></body></html>"
      ).unavailable
    ).toBe(true);
  });

  it("parses capture targets and enforces SOP 12-topic cap", () => {
    const parsed = parseCaptureTargets([
      "508949287:evidence",
      "https://www.douban.com/group/topic/508922530/:discourse",
      "508949287:pr_watch",
    ]);
    expect(parsed).toEqual([
      { topic_id: "508949287", category: "evidence" },
      { topic_id: "508922530", category: "discourse" },
    ]);

    const thirteen = Array.from({ length: 13 }, (_, i) => `${508900000 + i}:evidence`);
    expect(() => parseCaptureTargets(thirteen)).toThrow(/SOP cap is 12/);
  });

  it("extracts SSR window._CONFIG.topic['photos'] horizontal gallery images and wrapper <div class='cmt-img'><img> comment photos", () => {
    const html = `
      <html>
        <head>
          <script>
            window._CONFIG = window._CONFIG || {};
            window._CONFIG.topic = {"id": "508883702", "image_layout": "horizontal"};
            window._CONFIG.topic['photos'] = [
              {"id": "1", "image": {"is_animated": false, "large": {"url": "https://nenya.doubanio.com/view/group_topic/l/public/p1.webp?sa_cv=aaa"}, "raw": {"url": "https://nenya.doubanio.com/view/group_topic/xl/public/p1.webp?sa_cv=aaa"}}},
              {"id": "2", "image": {"is_animated": false, "large": {"url": "https://nenya.doubanio.com/view/group_topic/l/public/p2.webp?sa_cv=bbb"}, "raw": {"url": "https://nenya.doubanio.com/view/group_topic/xl/public/p2.webp?sa_cv=bbb"}}}
            ]
          </script>
        </head>
        <body>
          <div id="content">
            <h1>横版双图测试</h1>
            <div class="topic-doc">
              <h3><span class="from">来自: <a href="https://www.douban.com/people/999/">OP</a></span><span class="create-time">2026-12-16 14:03:31</span></h3>
              <div id="link-report"><div class="rich-content topic-richtext"><p>文字</p></div></div>
              <div id="horizontal-root"></div>
            </div>
            <ul class="topic-reply">
              <li class="comment-item reply-item" data-cid="c9">
                <div class="bg-img-green"><h4><a href="https://www.douban.com/people/888/">甲</a> <span class="pubtime">2026-12-16 15:54:08 江西</span></h4></div>
                <p class="reply-content">配图</p>
                <div class="cmt-img"><img data-orig="https://img9.doubanio.com/view/richtext/large/public/c9.webp" src="https://img9.doubanio.com/view/richtext/small/public/c9.webp" /></div>
                <a class="comment-vote">赞 (0)</a>
              </li>
            </ul>
          </div>
        </body>
      </html>
    `;

    const parsed = parseTopicDocument(
      html,
      "https://www.douban.com/group/topic/508883702/",
      { categoryHint: "evidence" }
    );

    const imgBlocks = parsed.bundle.topic.body_blocks.filter((b) => b.type === "image");
    expect(imgBlocks).toHaveLength(2);
    expect(parsed.bundle.comments.high_like).toHaveLength(1);
    expect(parsed.bundle.comments.high_like[0]?.media_refs).toHaveLength(1);
    expect(parsed.bundle.media_candidates).toHaveLength(3);
    expect(parsed.bundle.media_candidates[0]?.url).toContain("/xl/public/p1.webp");
    expect(parsed.bundle.media_candidates[2]?.url).toContain("/large/public/c9.webp");
  });
});
