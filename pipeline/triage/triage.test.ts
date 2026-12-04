import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolvePipelinePaths } from "../shared/paths.js";
import { buildTriageReport, formatTriageReport } from "./triage.js";

const tmpDirs: string[] = [];

function makeTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feiology-triage-"));
  tmpDirs.push(dir);
  fs.mkdirSync(path.join(dir, "data", "corpus", "douban", "2026-04"), {
    recursive: true,
  });
  fs.mkdirSync(path.join(dir, "data", "topics"), { recursive: true });
  fs.mkdirSync(path.join(dir, "data", "manifest"), { recursive: true });
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("buildTriageReport", () => {
  it("identifies cited vs unassigned docs, ranks by likes/media, and flags health issues", () => {
    const rootDir = makeTempWorkspace();
    const corpusDir = path.join(rootDir, "data", "corpus", "douban", "2026-04");
    const topicsDir = path.join(rootDir, "data", "topics");
    const mediaMapFile = path.join(rootDir, "data", "manifest", "media-map.json");

    fs.writeFileSync(
      mediaMapFile,
      JSON.stringify({
        assets: {
          aaa111: { bytes: 1000 },
        },
      }),
      "utf8"
    );

    fs.writeFileSync(
      path.join(corpusDir, "db-1001.md"),
      [
        "---",
        'doc_code: "DOC-DB-1001"',
        'title: "已引证的证据帖"',
        'category: "evidence"',
        'published_at: "2026-04-01T10:00:00+08:00"',
        'archived_at: "2026-04-02T10:00:00+08:00"',
        "metrics:",
        "  like_count: 500",
        "  archived_comments: 40",
        "media_hashes:",
        '  - "aaa111"',
        "tags: []",
        "---",
        "正文",
      ].join("\n"),
      "utf8"
    );

    fs.writeFileSync(
      path.join(corpusDir, "db-1002.md"),
      [
        "---",
        'doc_code: "DOC-DB-1002"',
        'title: "待编入高赞新帖"',
        'category: "discourse"',
        'published_at: "2026-04-05T12:00:00+08:00"',
        'archived_at: "2026-04-06T12:00:00+08:00"',
        "metrics:",
        "  like_count: 320",
        "  archived_comments: 88",
        "media_hashes:",
        '  - "aaa111"',
        '  - "missing222"',
        "tags: []",
        "---",
        "正文",
      ].join("\n"),
      "utf8"
    );

    fs.writeFileSync(
      path.join(corpusDir, "db-1003.md"),
      [
        "---",
        'doc_code: "DOC-DB-1003"',
        'title: "未分类待编入帖"',
        'category: "uncategorized"',
        'published_at: "2026-04-06T09:00:00+08:00"',
        'archived_at: "2026-04-07T09:00:00+08:00"',
        "metrics:",
        "  like_count: 15",
        "  archived_comments: 3",
        "media_hashes: []",
        "tags: []",
        "---",
        "正文",
      ].join("\n"),
      "utf8"
    );

    fs.writeFileSync(
      path.join(topicsDir, "lesson-01.md"),
      [
        "---",
        'id: "lesson-01"',
        "order: 1",
        "volume: 1",
        'title: "测试课程"',
        "evidence_docs:",
        '  - "DOC-DB-1001"',
        '  - "DOC-DB-9999"',
        "---",
        "课程正文",
      ].join("\n"),
      "utf8"
    );

    const paths = resolvePipelinePaths({ rootDir });
    const report = buildTriageReport(paths, { sort: "likes" });

    expect(report.totalCorpus).toBe(3);
    expect(report.citedCount).toBe(1);
    expect(report.unassignedCount).toBe(2);
    expect(report.unassignedDocs.map((d) => d.docCode)).toEqual([
      "DOC-DB-1002",
      "DOC-DB-1003",
    ]);
    expect(report.orphanTopicRefs).toEqual([
      { topicId: "lesson-01", docCode: "DOC-DB-9999" },
    ]);
    expect(report.uncategorizedDocs.map((d) => d.docCode)).toEqual([
      "DOC-DB-1003",
    ]);
    expect(report.missingMediaRefs).toEqual([
      { docCode: "DOC-DB-1002", hash: "missing222" },
    ]);

    const publishedSorted = buildTriageReport(paths, { sort: "published" });
    expect(publishedSorted.unassignedDocs.map((d) => d.docCode)).toEqual([
      "DOC-DB-1003",
      "DOC-DB-1002",
    ]);

    const formatted = formatTriageReport(report, 5);
    expect(formatted).toContain("Unassigned (待编入新帖): 2");
    expect(formatted).toContain("DOC-DB-1002");
    expect(formatted).toContain("Orphan topic citations: 1");
  });
});
