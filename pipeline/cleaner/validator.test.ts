import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { normalizeMediaSourceKey } from "../shared/media-key.js";
import type { PipelinePaths } from "../shared/paths.js";
import type {
  ManifestIndex,
  MediaMap,
  RawDoubanTopicBundle,
} from "../shared/types.js";
import { cleanTopicSnapshot } from "./cleaner.js";
import { validateCorpus } from "./validator.js";

const execFileAsync = promisify(execFile);
const PIPELINE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);

interface TempWorkspace {
  rootDir: string;
  paths: PipelinePaths;
}

const activeTempDirs: string[] = [];

afterEach(() => {
  while (activeTempDirs.length > 0) {
    const dir = activeTempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function createTempWorkspace(): TempWorkspace {
  const rootDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "feiology-validator-test-")
  );
  activeTempDirs.push(rootDir);

  const rawDir = path.join(rootDir, "raw", "douban");
  const mediaDir = path.join(rootDir, "local-media");
  const corpusDir = path.join(rootDir, "data", "corpus", "douban");
  const manifestDir = path.join(rootDir, "data", "manifest");
  const indexFile = path.join(manifestDir, "index.json");
  const mediaMapFile = path.join(manifestDir, "media-map.json");

  fs.mkdirSync(rawDir, { recursive: true });
  fs.mkdirSync(mediaDir, { recursive: true });
  fs.mkdirSync(corpusDir, { recursive: true });
  fs.mkdirSync(manifestDir, { recursive: true });

  fs.writeFileSync(
    indexFile,
    `${JSON.stringify({ schema_version: "1.0", updated_at: "", items: {} }, null, 2)}\n`,
    "utf8"
  );
  fs.writeFileSync(
    mediaMapFile,
    `${JSON.stringify({ schema_version: "1.0", updated_at: "", assets: {} }, null, 2)}\n`,
    "utf8"
  );

  return {
    rootDir,
    paths: {
      rootDir,
      rawDir,
      mediaDir,
      corpusDir,
      manifestDir,
      indexFile,
      mediaMapFile,
    },
  };
}

async function seedValidTopic(ws: TempWorkspace): Promise<string> {
  const imgUrl =
    "https://nenya1.doubanio.com/view/group_topic/l/public/p999.jpg?sa_cv=1";
  const sourceKey = normalizeMediaSourceKey(imgUrl);

  const mediaMap: MediaMap = {
    schema_version: "1.0",
    updated_at: "2026-12-02T22:30:00+08:00",
    assets: {
      "abcdef123456.webp": {
        sha256_12: "abcdef123456",
        ext: "webp",
        mime: "image/webp",
        width: 800,
        height: 600,
        bytes: 12345,
        is_animated: false,
        source_keys: [sourceKey],
        synced_to_r2: false,
        first_seen_at: "2026-12-02T22:30:00+08:00",
      },
    },
  };
  fs.writeFileSync(
    ws.paths.mediaMapFile,
    JSON.stringify(mediaMap, null, 2),
    "utf8"
  );

  const bundle: RawDoubanTopicBundle = {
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
      id: "507464478",
      url: "https://www.douban.com/group/topic/507464478/",
      title: "校验测试帖",
      category_hint: "evidence",
      author: { id: "9001001", name: "楼主" },
      published_at: "2026-12-02 15:10:22",
      body_html: "<p>正文。</p>",
      body_blocks: [
        { type: "paragraph", text: "合法正文段落。" },
        { type: "image", media_ref: "m1", alt: "配图" },
      ],
      metrics: { reply_count: 10, like_count: 20 },
    },
    comments: {
      popular: [],
      op_replies: [],
      high_like: [],
    },
    media_candidates: [
      {
        media_id: "m1",
        url: imgUrl,
        source_key: sourceKey,
        context: "topic_body",
      },
    ],
  };

  const rawDir = path.join(ws.paths.rawDir, "507464478");
  fs.mkdirSync(rawDir, { recursive: true });
  const rawFile = path.join(rawDir, "20261202-223000.raw.json");
  fs.writeFileSync(rawFile, JSON.stringify(bundle, null, 2), "utf8");

  const res = await cleanTopicSnapshot(rawFile, ws.paths);
  return path.join(ws.rootDir, res.outputFile);
}

describe("validator.ts — schema, media integrity, manifest consistency & privacy audit", () => {
  it("passes cleanly on empty corpus (.gitkeep only or missing corpusDir)", async () => {
    const ws = createTempWorkspace();
    fs.writeFileSync(path.join(ws.paths.corpusDir, ".gitkeep"), "", "utf8");

    const resGitkeep = await validateCorpus(ws.paths);
    expect(resGitkeep).toEqual({ ok: true, checkedFiles: 0, issues: [] });

    fs.rmSync(ws.paths.corpusDir, { recursive: true, force: true });
    const resMissing = await validateCorpus(ws.paths);
    expect(resMissing).toEqual({ ok: true, checkedFiles: 0, issues: [] });
  });

  it("passes on valid cleaned corpus even when local-media/ is empty", async () => {
    const ws = createTempWorkspace();
    await seedValidTopic(ws);
    expect(fs.readdirSync(ws.paths.mediaDir)).toEqual([]);

    const res = await validateCorpus(ws.paths);
    expect(res).toEqual({ ok: true, checkedFiles: 1, issues: [] });
  });

  it("flags frontmatter_schema violations (missing delimiters, invalid category/author_alias, non-ISO date)", async () => {
    const ws = createTempWorkspace();
    const mdPath = await seedValidTopic(ws);
    const orig = fs.readFileSync(mdPath, "utf8");

    fs.writeFileSync(
      mdPath,
      orig.replace('author_alias: "OP"', 'author_alias: "RealUser"'),
      "utf8"
    );
    const rAlias = await validateCorpus(ws.paths);
    expect(rAlias.ok).toBe(false);
    expect(rAlias.issues.some((i) => i.rule === "frontmatter_schema")).toBe(
      true
    );

    fs.writeFileSync(
      mdPath,
      orig.replace("2026-12-02T15:10:22+08:00", "2026-12-02 15:10:22"),
      "utf8"
    );
    const rDate = await validateCorpus(ws.paths);
    expect(rDate.ok).toBe(false);
    expect(rDate.issues.some((i) => i.rule === "frontmatter_schema")).toBe(
      true
    );

    fs.writeFileSync(mdPath, "# No frontmatter here\n", "utf8");
    const rNoFm = await validateCorpus(ws.paths);
    expect(rNoFm.ok).toBe(false);
    expect(rNoFm.issues.some((i) => i.rule === "frontmatter_schema")).toBe(
      true
    );
  });

  it("flags media_missing and media_hash_mismatch accurately", async () => {
    const ws = createTempWorkspace();
    const mdPath = await seedValidTopic(ws);
    const orig = fs.readFileSync(mdPath, "utf8");

    // Unregistered media in body
    fs.writeFileSync(
      mdPath,
      `${orig}\n![幽灵图](media://000000000000.webp)\n`,
      "utf8"
    );
    const rMissing = await validateCorpus(ws.paths);
    expect(rMissing.ok).toBe(false);
    expect(rMissing.issues.some((i) => i.rule === "media_missing")).toBe(true);

    // Mismatch between frontmatter.media_hashes and body media://
    fs.writeFileSync(
      mdPath,
      orig.replace(
        /media_hashes:\r?\n\s*-\s*"abcdef123456\.webp"/,
        "media_hashes: []"
      ),
      "utf8"
    );
    const rMismatch = await validateCorpus(ws.paths);
    expect(rMismatch.ok).toBe(false);
    expect(rMismatch.issues.some((i) => i.rule === "media_hash_mismatch")).toBe(
      true
    );

    // Malformed media:// URI
    fs.writeFileSync(
      mdPath,
      orig.replace("media://abcdef123456.webp", "media://not-valid-hash.webp"),
      "utf8"
    );
    const rBadUri = await validateCorpus(ws.paths);
    expect(rBadUri.ok).toBe(false);
    expect(rBadUri.issues.some((i) => i.rule === "media_hash_mismatch")).toBe(
      true
    );
  });

  it("flags privacy_leak for douban.com/people, avatar URLs, unmasked comment/quote headers, and index.json", async () => {
    const ws = createTempWorkspace();
    const mdPath = await seedValidTopic(ws);
    const orig = fs.readFileSync(mdPath, "utf8");

    // 1. Profile URL + unmasked header + unmasked quote + avatar URL
    fs.writeFileSync(
      mdPath,
      [
        orig,
        "",
        "> **[#1] 真实昵称泄露** · `2026-12-02 16:00` · 👍 5",
        "> > 引用 **被引用真名**：上下文",
        "> 主页 https://www.douban.com/people/123456/",
        "> 头像 https://img1.doubanio.com/icon/u123456-1.jpg",
        "> 端口主页 https://www.douban.com:443/people/123456/",
        "> 端口头像 https://img1.doubanio.com:443/icon/u123456-1.jpg",
      ].join("\n"),
      "utf8"
    );
    const rMdLeak = await validateCorpus(ws.paths);
    expect(rMdLeak.ok).toBe(false);
    const leakCount = rMdLeak.issues.filter(
      (i) => i.rule === "privacy_leak"
    ).length;
    expect(leakCount).toBeGreaterThanOrEqual(4);

    // 2. Restore valid md, inject leak into index.json
    fs.writeFileSync(mdPath, orig, "utf8");
    const idx = JSON.parse(
      fs.readFileSync(ws.paths.indexFile, "utf8")
    ) as ManifestIndex;
    idx.items["douban_topic_507464478"]!.title =
      "泄露 https://www.douban.com/people/98765/";
    fs.writeFileSync(ws.paths.indexFile, JSON.stringify(idx, null, 2), "utf8");

    const rIdxLeak = await validateCorpus(ws.paths);
    expect(rIdxLeak.ok).toBe(false);
    expect(
      rIdxLeak.issues.some(
        (i) => i.rule === "privacy_leak" && i.file.endsWith("index.json")
      )
    ).toBe(true);
  });

  it("flags manifest_schema for invalid manifests, dangling entries, and unindexed markdown files", async () => {
    const ws = createTempWorkspace();
    const mdPath = await seedValidTopic(ws);

    // Unindexed .md file
    const extraMd = path.join(ws.paths.corpusDir, "2026-12", "db-999999.md");
    fs.writeFileSync(
      extraMd,
      fs
        .readFileSync(mdPath, "utf8")
        .replace("douban_topic_507464478", "douban_topic_999999")
        .replace("DOC-DB-507464478", "DOC-DB-999999"),
      "utf8"
    );
    const rUnindexed = await validateCorpus(ws.paths);
    expect(rUnindexed.ok).toBe(false);
    expect(rUnindexed.issues.some((i) => i.rule === "manifest_schema")).toBe(
      true
    );

    fs.rmSync(extraMd);

    // Corrupt media-map.json (asset key mismatch)
    const mmap = JSON.parse(
      fs.readFileSync(ws.paths.mediaMapFile, "utf8")
    ) as MediaMap;
    mmap.assets["wrongkey1234.webp"] = mmap.assets["abcdef123456.webp"]!;
    fs.writeFileSync(
      ws.paths.mediaMapFile,
      JSON.stringify(mmap, null, 2),
      "utf8"
    );
    const rBadMap = await validateCorpus(ws.paths);
    expect(rBadMap.ok).toBe(false);
    expect(rBadMap.issues.some((i) => i.rule === "manifest_schema")).toBe(true);
  });

  it("cli-validate.ts exits 0 on valid/empty workspaces and exits 1 on tampered workspace", async () => {
    const ws = createTempWorkspace();
    const tsxBin = path.resolve(PIPELINE_DIR, "node_modules", ".bin", "tsx");
    const cliValidatePath = path.resolve(
      PIPELINE_DIR,
      "cleaner",
      "cli-validate.ts"
    );

    const emptyRes = await execFileAsync(tsxBin, [cliValidatePath], {
      cwd: PIPELINE_DIR,
      env: { ...process.env, FEIOLOGY_ROOT_DIR: ws.rootDir },
    });
    expect(emptyRes.stdout).toContain("Passed");

    const mdPath = await seedValidTopic(ws);
    const validRes = await execFileAsync(tsxBin, [cliValidatePath], {
      cwd: PIPELINE_DIR,
      env: { ...process.env, FEIOLOGY_ROOT_DIR: ws.rootDir },
    });
    expect(validRes.stdout).toContain("1 corpus file(s) checked");

    fs.appendFileSync(
      mdPath,
      "\nhttps://www.douban.com/people/leak/\n",
      "utf8"
    );
    let failedExitCode = 0;
    let failedStderr = "";
    try {
      await execFileAsync(tsxBin, [cliValidatePath], {
        cwd: PIPELINE_DIR,
        env: { ...process.env, FEIOLOGY_ROOT_DIR: ws.rootDir },
      });
    } catch (err: unknown) {
      const execErr = err as { code?: number; stderr?: string };
      failedExitCode = execErr.code ?? 1;
      failedStderr = execErr.stderr ?? "";
    }
    expect(failedExitCode).toBe(1);
    expect(failedStderr).toContain("[privacy_leak]");
  });

  it("T5-09 & T5-08b: allows author_id:/data-cid= inside cleaned body while rejecting author_* in frontmatter, raw data-cid= in body, and header leaks after \\r/\\u2028/\\u2029", async () => {
    const ws = createTempWorkspace();
    const bundle: RawDoubanTopicBundle = {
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
        id: "507464479",
        url: "https://www.douban.com/group/topic/507464479/",
        title: "含字段示例的帖子",
        category_hint: "evidence",
        author: { id: "9001001", name: "楼主" },
        published_at: "2026-12-02 15:10:22",
        body_html: "<p>author_id: 123</p>",
        body_blocks: [
          {
            type: "paragraph",
            text: 'author_id: 123\nauthor_name: 示例\n<li data-cid="999" data-author-id="888">',
          },
        ],
        metrics: { reply_count: 1, like_count: 2 },
      },
      comments: { popular: [], op_replies: [], high_like: [] },
      media_candidates: [],
    };
    const rawDir = path.join(ws.paths.rawDir, "507464479");
    fs.mkdirSync(rawDir, { recursive: true });
    const rawFile = path.join(rawDir, "20261202-223000.raw.json");
    fs.writeFileSync(rawFile, JSON.stringify(bundle, null, 2), "utf8");
    const res = await cleanTopicSnapshot(rawFile, ws.paths);
    const mdPath = path.join(ws.rootDir, res.outputFile);
    const orig = fs.readFileSync(mdPath, "utf8");

    expect(await validateCorpus(ws.paths)).toEqual({
      ok: true,
      checkedFiles: 1,
      issues: [],
    });

    // Inject author_id into YAML frontmatter -> MUST fail privacy_leak
    fs.writeFileSync(
      mdPath,
      orig.replace('author_alias: "OP"', 'author_alias: "OP"\nauthor_id: "123"'),
      "utf8"
    );
    const fmLeak = await validateCorpus(ws.paths);
    expect(fmLeak.ok).toBe(false);
    expect(fmLeak.issues.some((i) => i.rule === "privacy_leak")).toBe(true);

    // Inject raw unescaped data-cid in body -> MUST fail privacy_leak
    fs.writeFileSync(mdPath, `${orig}\n<li data-cid="999">\n`, "utf8");
    const attrLeak = await validateCorpus(ws.paths);
    expect(attrLeak.ok).toBe(false);
    expect(attrLeak.issues.some((i) => i.rule === "privacy_leak")).toBe(true);

    // Inject unmasked header after \u2028 -> MUST fail privacy_leak
    fs.writeFileSync(mdPath, `${orig}\u2028> **[#1] 张三**\n`, "utf8");
    const termLeak = await validateCorpus(ws.paths);
    expect(termLeak.ok).toBe(false);
    expect(termLeak.issues.some((i) => i.rule === "privacy_leak")).toBe(true);
  });
});
