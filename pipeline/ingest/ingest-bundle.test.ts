import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ingestBundleDirect,
  listArchivedTopicIds,
  mergeBrowserCaptures,
  normalizeBrowserCaptureToBundle,
  unwrapCapturePayload,
  type BrowserCaptureTopic,
} from "./ingest-bundle.js";

describe("ingest-bundle", () => {
  it("unwraps browser_sandbox output wrappers and merges multi-slice topic captures cleanly", () => {
    const slice1: BrowserCaptureTopic = {
      status: "ok",
      topic_id: "508854223",
      title: "入5时间线有人存档吗",
      author_name: "楼主",
      author_url: "https://www.douban.com/people/10001/",
      published_at: "2026-12-16 03:09:42",
      body_paragraphs: ["隔壁楼没了"],
      body_images: [],
      comments: [
        {
          comment_id: "c1",
          author_name: "甲",
          author_url: "https://www.douban.com/people/20001/",
          like_count: 10,
          text: "第一张图",
          images: [{ url: "https://img9.doubanio.com/view/richtext/large/public/p1.webp" }],
        },
        {
          comment_id: "c2",
          author_name: "楼主",
          author_url: "https://www.douban.com/people/10001/",
          is_op: true,
          like_count: 5,
          text: "楼主补图",
          images: [{ url: "https://img9.doubanio.com/view/richtext/large/public/p2.webp" }],
        },
      ],
    };

    const slice2: BrowserCaptureTopic = {
      ...slice1,
      comments: [
        ...(slice1.comments?.[0] ? [slice1.comments[0]] : []), // duplicate across slices
        {
          comment_id: "c3",
          author_name: "乙",
          author_url: "https://www.douban.com/people/30001/",
          is_popular: true,
          like_count: 42,
          text: "高赞补档",
          images: [{ url: "https://img9.doubanio.com/view/richtext/large/public/p3.webp" }],
        },
      ],
    };

    const unwrapped = unwrapCapturePayload({ ok: true, value: slice1 });
    expect(unwrapped).toEqual(slice1);

    const merged = mergeBrowserCaptures([slice1, slice2]);
    expect(merged.comments).toHaveLength(3);

    const bundle = normalizeBrowserCaptureToBundle(merged, "evidence");
    expect(bundle.topic.id).toBe("508854223");
    expect(bundle.comments.popular).toHaveLength(1);
    expect(bundle.comments.op_replies).toHaveLength(1);
    expect(bundle.comments.high_like).toHaveLength(1);
    expect(bundle.media_candidates).toHaveLength(3);
  });

  it("ingests directly into an isolated workspace and lists archived IDs", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "feiology-ingest-"));
    try {
      const bundle = normalizeBrowserCaptureToBundle(
        {
          status: "ok",
          topic_id: "509000001",
          title: "测试抢救存档帖",
          author_name: "测试楼主",
          author_url: "https://www.douban.com/people/12345/",
          published_at: "2026-12-16 08:00:00",
          body_paragraphs: ["第一段客观记录。"],
          body_images: [],
          comments: [],
        },
        "evidence"
      );

      const res = await ingestBundleDirect(bundle, {
        paths: { rootDir: tmpRoot },
        mediaProcessor: async () => ({
          resolvedKeys: {},
          mediaMap: { schema_version: "1.0", updated_at: "2026-12-16T08:00:00+08:00", assets: {} },
          stats: { total: 0, downloaded: 0, deduplicated: 0, failed: 0 },
        }),
      });

      expect(res.ok).toBe(true);
      expect(res.doc_code).toBe("DOC-DB-509000001");
      const outputAbs = path.isAbsolute(res.output_file)
        ? res.output_file
        : path.join(tmpRoot, res.output_file);
      expect(fs.existsSync(outputAbs)).toBe(true);
      expect(fs.existsSync(res.raw_file)).toBe(true);

      const baseline = listArchivedTopicIds({ rootDir: tmpRoot });
      expect(baseline.count).toBe(1);
      expect(baseline.max_topic_id).toBe("509000001");
      expect(baseline.topic_ids).toEqual(["509000001"]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
