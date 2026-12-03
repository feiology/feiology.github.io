import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import type { MediaMap } from "../shared/types.js";
import { createRawBundleFixture } from "./helpers/bundle-fixture.js";
import { runCli } from "./helpers/cli-runner.js";
import {
  REPO_ROOT_DIR,
  loadCleaner,
  loadSharedMediaKey,
  loadSharedPaths,
  loadValidator,
} from "./helpers/pipeline-api.js";
import {
  assertRepoUntouched,
  createTempWorkspace,
  snapshotRepoState,
  type TempWorkspace,
} from "./helpers/temp-workspace.js";

const activeWorkspaces: TempWorkspace[] = [];

afterEach(async () => {
  while (activeWorkspaces.length > 0) {
    await activeWorkspaces.pop()?.cleanup();
  }
});

async function seedValidCorpusTopic(ws: TempWorkspace): Promise<string> {
  const { cleanTopicSnapshot } = await loadCleaner();
  const { normalizeMediaSourceKey } = await loadSharedMediaKey();

  const imgUrl =
    "https://nenya1.doubanio.com/view/group_topic/l/public/p777777.jpg?sa_cv=1";
  const sourceKey = normalizeMediaSourceKey(imgUrl);

  const mediaMap: MediaMap = {
    schema_version: "1.0",
    updated_at: "2026-12-02T22:30:00+08:00",
    assets: {
      "abcdef123456.webp": {
        sha256_12: "abcdef123456",
        ext: "webp",
        mime: "image/webp",
        width: 1000,
        height: 800,
        bytes: 20480,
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

  const bundle = createRawBundleFixture({
    topic: {
      ...createRawBundleFixture().topic,
      body_blocks: [
        { type: "paragraph", text: "合法语料正文。" },
        { type: "image", media_ref: "m1", alt: "配图" },
      ],
    },
    media_candidates: [
      { media_id: "m1", url: imgUrl, source_key: sourceKey, context: "topic_body" },
    ],
  });

  const rawDir = path.join(ws.paths.rawDir, "507464478");
  fs.mkdirSync(rawDir, { recursive: true });
  const rawFile = path.join(rawDir, "20261202-223000.raw.json");
  fs.writeFileSync(rawFile, JSON.stringify(bundle, null, 2), "utf8");

  const cleaned = await cleanTopicSnapshot(rawFile, ws.paths);
  return path.join(ws.rootDir, cleaned.outputFile);
}

describe("E7 — Validator (pnpm validate), Privacy Leak Audit, Empty Corpus & Data/Git Isolation", () => {
  // Tier 1: T1-E7-01..05
  it("T1-E7-01: validateCorpus passes on valid cleaned corpus and manifests", async () => {
    const ws = createTempWorkspace();
    activeWorkspaces.push(ws);
    await seedValidCorpusTopic(ws);

    const { validateCorpus } = await loadValidator();
    const res = await validateCorpus(ws.paths);
    expect(res.ok).toBe(true);
    expect(res.checkedFiles).toBe(1);
    expect(res.issues).toEqual([]);
  });

  it("T1-E7-02: validateCorpus passes cleanly (ok: true, checkedFiles: 0) on empty corpus baseline", async () => {
    const ws = createTempWorkspace();
    activeWorkspaces.push(ws);

    const { validateCorpus } = await loadValidator();
    const res = await validateCorpus(ws.paths);
    expect(res.ok).toBe(true);
    expect(res.checkedFiles).toBe(0);
    expect(res.issues).toEqual([]);
  });

  it("T1-E7-03: detects privacy_leak when douban.com/people/ URL leaks into corpus Markdown", async () => {
    const ws = createTempWorkspace();
    activeWorkspaces.push(ws);
    const mdPath = await seedValidCorpusTopic(ws);

    const orig = fs.readFileSync(mdPath, "utf8");
    fs.writeFileSync(
      mdPath,
      `${orig}\n\n> 泄露链接 https://www.douban.com/people/987654321/\n`,
      "utf8"
    );

    const { validateCorpus } = await loadValidator();
    const res = await validateCorpus(ws.paths);
    expect(res.ok).toBe(false);
    expect(res.issues.some((i) => i.rule === "privacy_leak")).toBe(true);
  });

  it("T1-E7-04: detects media_missing and frontmatter_schema violations", async () => {
    const ws = createTempWorkspace();
    activeWorkspaces.push(ws);
    const mdPath = await seedValidCorpusTopic(ws);

    // Inject unregistered media:// reference
    const orig = fs.readFileSync(mdPath, "utf8");
    fs.writeFileSync(
      mdPath,
      orig.replace("media://abcdef123456.webp", "media://000000000000.webp"),
      "utf8"
    );

    const { validateCorpus } = await loadValidator();
    const resMedia = await validateCorpus(ws.paths);
    expect(resMedia.ok).toBe(false);
    expect(resMedia.issues.some((i) => i.rule === "media_missing")).toBe(true);

    // Corrupt frontmatter category (quote-agnostic for yaml.stringify() output)
    const corruptedFm = orig.replace(
      /^(category:[ \t]*)[^\r\n]*/m,
      '$1"not_a_valid_category"'
    );
    expect(corruptedFm).not.toBe(orig);
    fs.writeFileSync(mdPath, corruptedFm, "utf8");
    const resFm = await validateCorpus(ws.paths);
    expect(resFm.ok).toBe(false);
    expect(resFm.issues.some((i) => i.rule === "frontmatter_schema")).toBe(true);
  });

  it(
    "T1-E7-05: CLI pnpm validate passes on clean baseline and leaves real data/, raw/, local-media/, .git untouched",
    async () => {
      const baseline = snapshotRepoState(REPO_ROOT_DIR);

      const valRes = await runCli("pnpm", ["validate"], { cwd: REPO_ROOT_DIR });
      expect(valRes.exitCode).toBe(0);

      // If resolvePipelinePaths supports FEIOLOGY_ROOT_DIR, also test populated CLI clean + validate in temp dir
      const ws = createTempWorkspace();
      activeWorkspaces.push(ws);
      const { resolvePipelinePaths } = await loadSharedPaths();
      const prevEnv = process.env.FEIOLOGY_ROOT_DIR;
      process.env.FEIOLOGY_ROOT_DIR = ws.rootDir;
      let supportsRootEnv = false;
      try {
        supportsRootEnv = resolvePipelinePaths().rootDir === ws.rootDir;
      } finally {
        if (prevEnv === undefined) {
          delete process.env.FEIOLOGY_ROOT_DIR;
        } else {
          process.env.FEIOLOGY_ROOT_DIR = prevEnv;
        }
      }

      if (supportsRootEnv) {
        const bundle = createRawBundleFixture();
        const rawDir = path.join(ws.paths.rawDir, "507464478");
        fs.mkdirSync(rawDir, { recursive: true });
        fs.writeFileSync(
          path.join(rawDir, "20261202-223000.raw.json"),
          JSON.stringify(bundle, null, 2),
          "utf8"
        );

        const cliClean = await runCli("pnpm", ["clean"], {
          cwd: REPO_ROOT_DIR,
          env: { FEIOLOGY_ROOT_DIR: ws.rootDir },
        });
        expect(cliClean.exitCode).toBe(0);

        const cliVal = await runCli("pnpm", ["validate"], {
          cwd: REPO_ROOT_DIR,
          env: { FEIOLOGY_ROOT_DIR: ws.rootDir },
        });
        expect(cliVal.exitCode).toBe(0);
      }

      assertRepoUntouched(baseline, REPO_ROOT_DIR);
    },
    20_000
  );

  // Tier 2: T2-E7-01..05
  it("T2-E7-01: catches media_missing on media://deadbeef1234.webp", async () => {
    const ws = createTempWorkspace();
    activeWorkspaces.push(ws);
    const mdPath = await seedValidCorpusTopic(ws);

    const orig = fs.readFileSync(mdPath, "utf8");
    fs.writeFileSync(
      mdPath,
      `${orig}\n![幽灵图片](media://deadbeef1234.webp)\n`,
      "utf8"
    );

    const { validateCorpus } = await loadValidator();
    const res = await validateCorpus(ws.paths);
    expect(res.ok).toBe(false);
    expect(res.issues.some((i) => i.rule === "media_missing")).toBe(true);
  });

  it("T2-E7-02: catches media_hash_mismatch when frontmatter media_hashes disagrees with body media://", async () => {
    const ws = createTempWorkspace();
    activeWorkspaces.push(ws);
    const mdPath = await seedValidCorpusTopic(ws);

    const orig = fs.readFileSync(mdPath, "utf8");
    // Replace media_hashes with valid empty array [] (never dangling YAML null)
    // while body still references media://abcdef123456.webp
    const tampered = orig.replace(
      /^media_hashes:[ \t]*(?:[^\r\n]+|(?:\r?\n[ \t]+-[^\r\n]*)+)/m,
      "media_hashes: []"
    );
    expect(tampered).not.toBe(orig);
    const fmMatch = tampered.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    expect(fmMatch).not.toBeNull();
    const parsedFm = parseYaml(fmMatch![1]!) as Record<string, unknown>;
    expect(Array.isArray(parsedFm.media_hashes)).toBe(true);
    expect(parsedFm.media_hashes).toEqual([]);
    fs.writeFileSync(mdPath, tampered, "utf8");

    const { validateCorpus } = await loadValidator();
    const res = await validateCorpus(ws.paths);
    expect(res.ok).toBe(false);
    expect(
      res.issues.some(
        (i) => i.rule === "media_hash_mismatch" || i.rule === "media_missing"
      )
    ).toBe(true);
  });

  it("T2-E7-03: catches frontmatter_schema on invalid status or non-OP author_alias", async () => {
    const ws = createTempWorkspace();
    activeWorkspaces.push(ws);
    const mdPath = await seedValidCorpusTopic(ws);
    const orig = fs.readFileSync(mdPath, "utf8");

    const tampered = orig.replace(/^(author_alias:[ \t]*)[^\r\n]*/m, '$1"RealName"');
    expect(tampered).not.toBe(orig);
    fs.writeFileSync(mdPath, tampered, "utf8");

    const { validateCorpus } = await loadValidator();
    const res = await validateCorpus(ws.paths);
    expect(res.ok).toBe(false);
    expect(res.issues.some((i) => i.rule === "frontmatter_schema")).toBe(true);
  });

  it("T2-E7-04: catches privacy_leak in index.json and manifest_schema on corrupt index.json", async () => {
    const ws = createTempWorkspace();
    activeWorkspaces.push(ws);
    await seedValidCorpusTopic(ws);
    const { validateCorpus } = await loadValidator();

    // Inject douban.com/people/ into index.json title
    const idx = JSON.parse(fs.readFileSync(ws.paths.indexFile, "utf8")) as {
      schema_version: string;
      updated_at: string;
      items: Record<string, { title: string }>;
    };
    idx.items["douban_topic_507464478"]!.title =
      "泄露主页 https://www.douban.com/people/12345/";
    fs.writeFileSync(ws.paths.indexFile, JSON.stringify(idx, null, 2), "utf8");

    const resLeak = await validateCorpus(ws.paths);
    expect(resLeak.ok).toBe(false);
    expect(resLeak.issues.some((i) => i.rule === "privacy_leak")).toBe(true);

    // Corrupt index.json schema
    fs.writeFileSync(
      ws.paths.indexFile,
      JSON.stringify({ schema_version: "9.9", items: "invalid" }),
      "utf8"
    );
    const resSchema = await validateCorpus(ws.paths);
    expect(resSchema.ok).toBe(false);
    expect(resSchema.issues.some((i) => i.rule === "manifest_schema")).toBe(true);
  });

  it("T2-E7-05: passes empty-corpus validation even when data/corpus/douban/ is missing or has only .gitkeep", async () => {
    const ws = createTempWorkspace();
    activeWorkspaces.push(ws);

    fs.writeFileSync(path.join(ws.paths.corpusDir, ".gitkeep"), "", "utf8");
    const { validateCorpus } = await loadValidator();
    const resGitkeep = await validateCorpus(ws.paths);
    expect(resGitkeep.ok).toBe(true);
    expect(resGitkeep.checkedFiles).toBe(0);

    fs.rmSync(ws.paths.corpusDir, { recursive: true, force: true });
    const resMissingDir = await validateCorpus(ws.paths);
    expect(resMissingDir.ok).toBe(true);
    expect(resMissingDir.checkedFiles).toBe(0);
  });
});
