import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod";
import { normalizeMediaSourceKey } from "./media-key.js";
import { resolvePipelinePaths } from "./paths.js";
import {
  CorpusFrontmatterSchema,
  ISO_DATETIME_REGEX,
  IngestResponseSchema,
  IsoDatetimeSchema,
  ManifestIndexSchema,
  MediaMapSchema,
  RawDoubanTopicBundleSchema,
} from "./schemas.js";
import type {
  CorpusFrontmatter,
  IngestResponse,
  ManifestIndex,
  MediaMap,
  RawDoubanTopicBundle,
} from "./types.js";

function createValidBundle(): RawDoubanTopicBundle {
  return {
    schema_version: "1.0",
    platform: "douban",
    captured_at: "2026-12-02T22:30:00+08:00",
    capture_mode: "userscript",
    group: {
      id: "766393",
      name: "豆瓣测试小组",
      url: "https://www.douban.com/group/766393/",
    },
    topic: {
      id: "507464478",
      url: "https://www.douban.com/group/topic/507464478/",
      title: "测试帖子标题",
      tab_hint: "证据",
      category_hint: "evidence",
      author: {
        id: "123456789",
        name: "楼主昵称",
        url: "https://www.douban.com/people/123456789/",
        is_op: true,
        is_deactivated: false,
      },
      published_at: "2026-12-02 15:10:22",
      updated_at: "2026-12-02 15:20:00",
      ip_location: "广东",
      body_html: "<p>正文内容</p>",
      body_blocks: [
        { type: "paragraph", text: "正文内容" },
        { type: "image", media_ref: "m1", alt: "附图" },
        {
          type: "link_card",
          title: "引用链接",
          url: "https://example.com/article",
          desc: "摘要",
          source: "example.com",
        },
      ],
      metrics: {
        reply_count: 42,
        like_count: 15,
        collect_count: 3,
        repost_count: 1,
      },
    },
    comments: {
      popular: [
        {
          cid: "c1001",
          author: {
            id: "987654",
            name: "热评用户",
            url: "https://www.douban.com/people/987654/",
            is_op: false,
          },
          published_at: "2026-12-02 15:15:00",
          ip_location: "上海",
          like_count: 88,
          op_liked: true,
          text: "赞同楼主",
          quote: {
            ref_cid: "c1000",
            author_id: "",
            author_name: "该用户已注销",
            is_deactivated: true,
            text: "原引用内容",
          },
          media_refs: ["m2"],
          bucket: "popular",
        },
      ],
      op_replies: [],
      high_like: [],
    },
    media_candidates: [
      {
        media_id: "m1",
        url: "https://nenya1.doubanio.com/view/group_topic/l/public/p123.jpg?sa_cv=1&sa_ct=999",
        fallback_url: "https://img1.doubanio.com/view/group_topic/l/public/p123.jpg",
        source_key: "https://nenya1.doubanio.com/view/group_topic/l/public/p123.jpg",
        context: "topic_body",
        is_gif_hint: false,
      },
      {
        media_id: "m2",
        url: "https://img2.doubanio.com/view/richtext/large/public/p456.gif",
        context: "comment",
        is_gif_hint: true,
      },
    ],
  };
}

function createValidFrontmatter(): CorpusFrontmatter {
  return {
    id: "douban_topic_507464478",
    doc_code: "DOC-DB-507464478",
    title: "测试帖子标题",
    platform: "douban",
    source_group: {
      id: "766393",
      name: "豆瓣测试小组",
    },
    source_url: "https://www.douban.com/group/topic/507464478/",
    published_at: "2026-12-02T15:10:22+08:00",
    updated_at: "2026-12-02T15:20:00+08:00",
    archived_at: "2026-12-02T22:30:00+08:00",
    status: "active",
    ip_location: "广东",
    author_alias: "OP",
    category: "evidence",
    tags: ["douban", "archive"],
    comment_strategy: "popular_and_op",
    metrics: {
      reply_count: 42,
      like_count: 15,
      archived_comments: 1,
    },
    media_hashes: ["a1b2c3d4e5f6.webp"],
    summary: "",
  };
}

describe("resolvePipelinePaths", () => {
  const originalEnvRoot = process.env.FEIOLOGY_ROOT_DIR;

  afterEach(() => {
    if (originalEnvRoot === undefined) {
      delete process.env.FEIOLOGY_ROOT_DIR;
    } else {
      process.env.FEIOLOGY_ROOT_DIR = originalEnvRoot;
    }
  });

  it("resolves default repo root containing pnpm-workspace.yaml regardless of cwd", () => {
    delete process.env.FEIOLOGY_ROOT_DIR;
    const paths = resolvePipelinePaths();
    expect(fs.existsSync(path.join(paths.rootDir, "pnpm-workspace.yaml"))).toBe(
      true
    );
    expect(paths.rawDir).toBe(path.join(paths.rootDir, "raw", "douban"));
    expect(paths.mediaDir).toBe(path.join(paths.rootDir, "local-media"));
    expect(paths.corpusDir).toBe(
      path.join(paths.rootDir, "data", "corpus", "douban")
    );
    expect(paths.manifestDir).toBe(
      path.join(paths.rootDir, "data", "manifest")
    );
    expect(paths.indexFile).toBe(path.join(paths.manifestDir, "index.json"));
    expect(paths.mediaMapFile).toBe(
      path.join(paths.manifestDir, "media-map.json")
    );
  });

  it("cascades rootDir override to all derived directories and manifest files", () => {
    const tmpRoot = path.resolve("/tmp/feiology-test-root");
    const paths = resolvePipelinePaths({ rootDir: tmpRoot });

    expect(paths.rootDir).toBe(tmpRoot);
    expect(paths.rawDir).toBe(path.join(tmpRoot, "raw", "douban"));
    expect(paths.mediaDir).toBe(path.join(tmpRoot, "local-media"));
    expect(paths.corpusDir).toBe(path.join(tmpRoot, "data", "corpus", "douban"));
    expect(paths.manifestDir).toBe(path.join(tmpRoot, "data", "manifest"));
    expect(paths.indexFile).toBe(
      path.join(tmpRoot, "data", "manifest", "index.json")
    );
    expect(paths.mediaMapFile).toBe(
      path.join(tmpRoot, "data", "manifest", "media-map.json")
    );
  });

  it("cascades manifestDir override to indexFile and mediaMapFile unless explicitly overridden", () => {
    const customRoot = path.resolve("/tmp/feiology-custom");
    const customManifest = path.resolve("/tmp/feiology-custom-manifest");
    const customIndex = path.resolve("/tmp/feiology-explicit-index.json");

    const cascaded = resolvePipelinePaths({
      rootDir: customRoot,
      manifestDir: customManifest,
    });
    expect(cascaded.manifestDir).toBe(customManifest);
    expect(cascaded.indexFile).toBe(path.join(customManifest, "index.json"));
    expect(cascaded.mediaMapFile).toBe(
      path.join(customManifest, "media-map.json")
    );

    const withExplicitFile = resolvePipelinePaths({
      rootDir: customRoot,
      manifestDir: customManifest,
      indexFile: customIndex,
    });
    expect(withExplicitFile.indexFile).toBe(customIndex);
    expect(withExplicitFile.mediaMapFile).toBe(
      path.join(customManifest, "media-map.json")
    );
  });

  it("ignores undefined override properties instead of overwriting defaults", () => {
    delete process.env.FEIOLOGY_ROOT_DIR;
    const baseline = resolvePipelinePaths();
    const withUndefined = resolvePipelinePaths({
      rootDir: undefined,
      rawDir: undefined,
      manifestDir: undefined,
      indexFile: undefined,
    });
    expect(withUndefined).toEqual(baseline);
  });

  it("supports FEIOLOGY_ROOT_DIR env override and empty-string fallback", () => {
    const envRoot = path.resolve("/tmp/feiology-env-root");
    process.env.FEIOLOGY_ROOT_DIR = `  ${envRoot}  `;
    const fromEnv = resolvePipelinePaths();
    expect(fromEnv.rootDir).toBe(envRoot);
    expect(fromEnv.rawDir).toBe(path.join(envRoot, "raw", "douban"));
    expect(fromEnv.indexFile).toBe(
      path.join(envRoot, "data", "manifest", "index.json")
    );

    // Explicit overrides.rootDir takes precedence over FEIOLOGY_ROOT_DIR
    const explicitRoot = path.resolve("/tmp/feiology-explicit-root");
    const fromOverride = resolvePipelinePaths({ rootDir: explicitRoot });
    expect(fromOverride.rootDir).toBe(explicitRoot);
    expect(fromOverride.mediaDir).toBe(path.join(explicitRoot, "local-media"));

    // Empty / whitespace FEIOLOGY_ROOT_DIR falls back to repo root
    process.env.FEIOLOGY_ROOT_DIR = "   ";
    const fallback = resolvePipelinePaths();
    expect(fs.existsSync(path.join(fallback.rootDir, "pnpm-workspace.yaml"))).toBe(
      true
    );
  });
});

describe("normalizeMediaSourceKey", () => {
  it("strips Douban expiring signature params sa_cv and sa_ct on nenya hosts", () => {
    const raw =
      "https://nenya1.doubanio.com/view/group_topic/l/public/p612345678.jpg?sa_cv=abc123&sa_ct=1733150000&sa_extra=foo";
    expect(normalizeMediaSourceKey(raw)).toBe(
      "https://nenya1.doubanio.com/view/group_topic/l/public/p612345678.jpg"
    );
  });

  it("strips _nc_*, ts, sign, token, utm_*, and cloud signature params case-insensitively", () => {
    const raw =
      "https://img9.doubanio.com/view/photo/l/public/p999.webp?_nc_ht=scontent&_nc_cat=1&TS=12345&Sign=xyz&TOKEN=t1&Expires=99&auth_key=k&cache=1&cb=2&rand=3&t=4&_=5&utm_source=douban&X-Oss-Signature=abc&x-cos-sign=def&x-amz-security-token=ghi";
    expect(normalizeMediaSourceKey(raw)).toBe(
      "https://img9.doubanio.com/view/photo/l/public/p999.webp"
    );
  });

  it("upgrades http:// and // to https://, lowercases host, strips default ports and #hash", () => {
    expect(
      normalizeMediaSourceKey(
        "//IMG3.DOUBANIO.COM/view/photo/l/public/p111.jpg?sa_cv=1#top"
      )
    ).toBe("https://img3.doubanio.com/view/photo/l/public/p111.jpg");

    expect(
      normalizeMediaSourceKey(
        "http://IMG3.DOUBANIO.COM:80/view/photo/l/public/p111.jpg#section"
      )
    ).toBe("https://img3.doubanio.com/view/photo/l/public/p111.jpg");

    expect(
      normalizeMediaSourceKey(
        "https://img3.doubanio.com:443/view/photo/l/public/p111.jpg"
      )
    ).toBe("https://img3.doubanio.com/view/photo/l/public/p111.jpg");
  });

  it("preserves non-ephemeral params and sorts them deterministically", () => {
    const a = normalizeMediaSourceKey(
      "https://img1.doubanio.com/img.jpg?z=2&sa_cv=x&a=1&m=3"
    );
    const b = normalizeMediaSourceKey(
      "https://img1.doubanio.com/img.jpg?m=3&a=1&z=2&token=secret"
    );
    expect(a).toBe("https://img1.doubanio.com/img.jpg?a=1&m=3&z=2");
    expect(b).toBe(a);
  });

  it("returns data:/blob: unchanged and safely handles empty, relative, and malformed URLs", () => {
    expect(normalizeMediaSourceKey("")).toBe("");
    expect(normalizeMediaSourceKey("   ")).toBe("");
    expect(normalizeMediaSourceKey("data:image/png;base64,iVBORw0KGgo=")).toBe(
      "data:image/png;base64,iVBORw0KGgo="
    );
    expect(
      normalizeMediaSourceKey("blob:https://www.douban.com/1234-5678")
    ).toBe("blob:https://www.douban.com/1234-5678");
    expect(
      normalizeMediaSourceKey("/view/photo/l/public/p1.jpg?sa_cv=1&b=2&a=1#h")
    ).toBe("/view/photo/l/public/p1.jpg?a=1&b=2");
    expect(normalizeMediaSourceKey(":::not-a-valid-url#frag")).toBe(
      ":::not-a-valid-url"
    );
  });

  it("is idempotent", () => {
    const samples = [
      "http://IMG1.DOUBANIO.COM/p1.jpg?sa_cv=1&w=100&a=2#frag",
      "//nenya2.doubanio.com/p2.webp?sa_ct=99",
      "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
      "/relative/path.png?ts=1&k=v",
    ];
    for (const sample of samples) {
      const once = normalizeMediaSourceKey(sample);
      const twice = normalizeMediaSourceKey(once);
      expect(twice).toBe(once);
    }
  });
});

describe("Zod schemas & types.ts parity", () => {
  it("maintains compile-time type parity with types.ts", () => {
    expectTypeOf<
      z.infer<typeof RawDoubanTopicBundleSchema>
    >().toEqualTypeOf<RawDoubanTopicBundle>();
    expectTypeOf<
      z.infer<typeof CorpusFrontmatterSchema>
    >().toEqualTypeOf<CorpusFrontmatter>();
    expectTypeOf<
      z.infer<typeof ManifestIndexSchema>
    >().toEqualTypeOf<ManifestIndex>();
    expectTypeOf<z.infer<typeof MediaMapSchema>>().toEqualTypeOf<MediaMap>();
    expectTypeOf<
      z.infer<typeof IngestResponseSchema>
    >().toEqualTypeOf<IngestResponse>();
  });

  it("accepts valid RawDoubanTopicBundle including deactivated users and optional is_op", () => {
    const bundle = createValidBundle();
    expect(RawDoubanTopicBundleSchema.parse(bundle)).toEqual(bundle);

    // Deactivated author with empty id and omitted is_op
    const withDeactivated = createValidBundle();
    withDeactivated.comments.op_replies.push({
      cid: "c2001",
      author: {
        id: "",
        name: "该用户已注销",
        is_deactivated: true,
      },
      published_at: "2026-12-02 16:00:00",
      like_count: 0,
      op_liked: false,
      text: "",
      media_refs: [],
      bucket: "op",
    });
    expect(RawDoubanTopicBundleSchema.safeParse(withDeactivated).success).toBe(
      true
    );
  });

  it("rejects path-traversal and malformed topic.id / group.id", () => {
    for (const badTopicId of ["../etc", "123/456", "abc", "", "123.."]) {
      const bundle = createValidBundle();
      bundle.topic.id = badTopicId;
      expect(RawDoubanTopicBundleSchema.safeParse(bundle).success).toBe(false);
    }

    for (const badGroupId of ["../evil", "a/b", "bad group", ""]) {
      const bundle = createValidBundle();
      bundle.group.id = badGroupId;
      expect(RawDoubanTopicBundleSchema.safeParse(bundle).success).toBe(false);
    }
  });

  it("validates CorpusFrontmatterSchema strict constraints", () => {
    const fm = createValidFrontmatter();
    expect(CorpusFrontmatterSchema.parse(fm)).toEqual(fm);

    expect(
      CorpusFrontmatterSchema.safeParse({ ...fm, author_alias: "Somebody" })
        .success
    ).toBe(false);
    expect(
      CorpusFrontmatterSchema.safeParse({
        ...fm,
        comment_strategy: "all_comments",
      }).success
    ).toBe(false);
    expect(
      CorpusFrontmatterSchema.safeParse({ ...fm, id: "507464478" }).success
    ).toBe(false);
    expect(
      CorpusFrontmatterSchema.safeParse({ ...fm, doc_code: "507464478" })
        .success
    ).toBe(false);
    expect(
      CorpusFrontmatterSchema.safeParse({
        ...fm,
        media_hashes: ["not-a-hash.webp"],
      }).success
    ).toBe(false);
  });

  it("validates on-disk data/manifest/index.json and media-map.json read-only", () => {
    const paths = resolvePipelinePaths();
    const indexRaw = JSON.parse(fs.readFileSync(paths.indexFile, "utf-8"));
    const mediaMapRaw = JSON.parse(
      fs.readFileSync(paths.mediaMapFile, "utf-8")
    );

    expect(ManifestIndexSchema.safeParse(indexRaw).success).toBe(true);
    expect(MediaMapSchema.safeParse(mediaMapRaw).success).toBe(true);
  });

  it("tolerates empty updated_at only when manifest items/assets are empty", () => {
    expect(
      ManifestIndexSchema.safeParse({
        schema_version: "1.0",
        updated_at: "",
        items: {},
      }).success
    ).toBe(true);

    expect(
      ManifestIndexSchema.safeParse({
        schema_version: "1.0",
        updated_at: "",
        items: {
          douban_topic_507464478: {
            doc_code: "DOC-DB-507464478",
            file: "data/corpus/douban/2026-12/db-507464478.md",
            source_url: "https://www.douban.com/group/topic/507464478/",
            title: "测试帖子标题",
            status: "active",
            first_archived_at: "2026-12-02T22:30:00+08:00",
            last_archived_at: "2026-12-02T22:30:00+08:00",
            capture_count: 1,
          },
        },
      }).success
    ).toBe(false);

    expect(
      MediaMapSchema.safeParse({
        schema_version: "1.0",
        updated_at: "",
        assets: {
          "a1b2c3d4e5f6.webp": {
            sha256_12: "a1b2c3d4e5f6",
            ext: "webp",
            mime: "image/webp",
            bytes: 1234,
            is_animated: false,
            source_keys: ["https://img1.doubanio.com/p1.jpg"],
            synced_to_r2: false,
            first_seen_at: "2026-12-02T22:30:00+08:00",
          },
        },
      }).success
    ).toBe(false);
  });

  it("enforces IngestResponseSchema ok: true vs ok: false invariants", () => {
    expect(
      IngestResponseSchema.safeParse({
        ok: true,
        doc_code: "DOC-DB-507464478",
        output_file: "data/corpus/douban/2026-12/db-507464478.md",
        media: { total: 2, downloaded: 1, deduplicated: 1, failed: 0 },
        comments: { popular: 1, op: 0, high_like: 0 },
      }).success
    ).toBe(true);

    expect(IngestResponseSchema.safeParse({ ok: true }).success).toBe(false);
    expect(
      IngestResponseSchema.safeParse({ ok: false, error: "Invalid payload" })
        .success
    ).toBe(true);
    expect(
      IngestResponseSchema.safeParse({ ok: false, error: "   " }).success
    ).toBe(false);
    expect(IngestResponseSchema.safeParse({ ok: false }).success).toBe(false);
  });

  it("enforces ISO 8601 calendar validity in IsoDatetimeSchema and keeps ISO_DATETIME_REGEX exported", () => {
    expect(ISO_DATETIME_REGEX.test("2026-12-02T22:30:00+08:00")).toBe(true);

    // Valid datetimes (including leap day 2024-02-29 and +08:00 / Z offsets)
    for (const valid of [
      "2024-02-29T00:00:00Z",
      "2026-12-02T22:30:00+08:00",
      "2026-12-02T22:30:00.123Z",
    ]) {
      expect(IsoDatetimeSchema.safeParse(valid).success).toBe(true);
    }

    // Calendar-invalid or offset-missing datetimes MUST fail
    for (const invalid of [
      "2026-02-30T00:00:00Z",
      "2026-02-29T00:00:00Z",
      "2026-13-01T00:00:00+08:00",
      "2026-12-02T25:00:00+08:00",
      "2026-12-02T22:30:00",
    ]) {
      expect(IsoDatetimeSchema.safeParse(invalid).success).toBe(false);

      const bundle = createValidBundle();
      bundle.captured_at = invalid;
      expect(RawDoubanTopicBundleSchema.safeParse(bundle).success).toBe(false);

      expect(
        ManifestIndexSchema.safeParse({
          schema_version: "1.0",
          updated_at: invalid,
          items: {},
        }).success
      ).toBe(false);

      expect(
        MediaMapSchema.safeParse({
          schema_version: "1.0",
          updated_at: invalid,
          assets: {},
        }).success
      ).toBe(false);
    }
  });

  it("rejects empty or whitespace-only topic.title in RawDoubanTopicBundleSchema", () => {
    for (const badTitle of ["", "   ", "\t\n"]) {
      const bundle = createValidBundle();
      bundle.topic.title = badTitle;
      expect(RawDoubanTopicBundleSchema.safeParse(bundle).success).toBe(false);
    }
  });
});
