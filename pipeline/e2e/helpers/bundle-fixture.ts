import type { RawDoubanTopicBundle } from "../../shared/types.js";

export function createRawBundleFixture(
  overrides: Partial<RawDoubanTopicBundle> = {}
): RawDoubanTopicBundle {
  const topicId = overrides.topic?.id ?? "507464478";
  const base: RawDoubanTopicBundle = {
    schema_version: "1.0",
    platform: "douban",
    captured_at: "2026-12-02T22:30:00+08:00",
    capture_mode: "userscript",
    group: {
      id: "766393",
      name: "一直下小雪",
      url: "https://www.douban.com/group/766393/",
    },
    topic: {
      id: topicId,
      url: `https://www.douban.com/group/topic/${topicId}/`,
      title: "关于第一期节目剪辑时间线的考据",
      category_hint: "evidence",
      author: {
        id: "9001001",
        name: "发帖楼主原名",
        url: "https://www.douban.com/people/9001001/",
      },
      published_at: "2026-12-02 15:10:22",
      updated_at: "2026-12-02 16:05:00",
      ip_location: "上海",
      body_html: "<p>第一段正文考据。</p>",
      body_blocks: [{ type: "paragraph", text: "第一段正文考据。" }],
      metrics: {
        reply_count: 120,
        like_count: 85,
        collect_count: 40,
        repost_count: 12,
      },
    },
    comments: {
      popular: [],
      op_replies: [],
      high_like: [],
    },
    media_candidates: [],
  };

  return {
    ...base,
    ...overrides,
    group: { ...base.group, ...(overrides.group ?? {}) },
    topic: {
      ...base.topic,
      ...(overrides.topic ?? {}),
      author: { ...base.topic.author, ...(overrides.topic?.author ?? {}) },
      metrics: { ...base.topic.metrics, ...(overrides.topic?.metrics ?? {}) },
    },
    comments: {
      ...base.comments,
      ...(overrides.comments ?? {}),
    },
  };
}
