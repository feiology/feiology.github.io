import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { REPO_ROOT_DIR, type PipelinePaths } from "./pipeline-api.js";

export interface TempWorkspace {
  rootDir: string;
  paths: PipelinePaths;
  cleanup: () => Promise<void>;
}

const EMPTY_INDEX_JSON = `${JSON.stringify(
  { schema_version: "1.0", updated_at: "", items: {} },
  null,
  2
)}\n`;

const EMPTY_MEDIA_MAP_JSON = `${JSON.stringify(
  { schema_version: "1.0", updated_at: "", assets: {} },
  null,
  2
)}\n`;

export function createTempWorkspace(prefix = "feiology-e2e-"): TempWorkspace {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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

  fs.writeFileSync(indexFile, EMPTY_INDEX_JSON, "utf8");
  fs.writeFileSync(mediaMapFile, EMPTY_MEDIA_MAP_JSON, "utf8");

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
    cleanup: async () => {
      fs.rmSync(rootDir, { recursive: true, force: true });
    },
  };
}

export interface RepoSnapshot {
  gitExists: boolean;
  rawExists: boolean;
  localMediaExists: boolean;
  corpusEntries: string[];
  indexJson: string;
  mediaMapJson: string;
}

function listDirFilesRecursive(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const entries: string[] = [];
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, item.name);
    if (item.isDirectory()) {
      entries.push(...listDirFilesRecursive(full));
    } else {
      entries.push(path.relative(dir, full));
    }
  }
  return entries.sort();
}

export function snapshotRepoState(repoRoot = REPO_ROOT_DIR): RepoSnapshot {
  const indexPath = path.join(repoRoot, "data", "manifest", "index.json");
  const mediaMapPath = path.join(repoRoot, "data", "manifest", "media-map.json");
  return {
    gitExists: fs.existsSync(path.join(repoRoot, ".git")),
    rawExists: fs.existsSync(path.join(repoRoot, "raw")),
    localMediaExists: fs.existsSync(path.join(repoRoot, "local-media")),
    corpusEntries: listDirFilesRecursive(path.join(repoRoot, "data", "corpus")),
    indexJson: fs.existsSync(indexPath) ? fs.readFileSync(indexPath, "utf8") : "",
    mediaMapJson: fs.existsSync(mediaMapPath)
      ? fs.readFileSync(mediaMapPath, "utf8")
      : "",
  };
}

export function assertRepoUntouched(
  baseline: RepoSnapshot,
  repoRoot = REPO_ROOT_DIR
): void {
  const current = snapshotRepoState(repoRoot);
  if (current.gitExists !== baseline.gitExists) {
    throw new Error(
      `Repo isolation violation: .git existence changed (${baseline.gitExists} -> ${current.gitExists})`
    );
  }
  if (current.rawExists !== baseline.rawExists) {
    throw new Error(
      `Repo isolation violation: raw/ existence changed (${baseline.rawExists} -> ${current.rawExists})`
    );
  }
  if (current.localMediaExists !== baseline.localMediaExists) {
    throw new Error(
      `Repo isolation violation: local-media/ existence changed (${baseline.localMediaExists} -> ${current.localMediaExists})`
    );
  }
  if (JSON.stringify(current.corpusEntries) !== JSON.stringify(baseline.corpusEntries)) {
    throw new Error(
      `Repo isolation violation: data/corpus/ changed from ${JSON.stringify(
        baseline.corpusEntries
      )} to ${JSON.stringify(current.corpusEntries)}`
    );
  }
  if (current.indexJson !== baseline.indexJson) {
    throw new Error("Repo isolation violation: data/manifest/index.json was modified");
  }
  if (current.mediaMapJson !== baseline.mediaMapJson) {
    throw new Error(
      "Repo isolation violation: data/manifest/media-map.json was modified"
    );
  }
}
