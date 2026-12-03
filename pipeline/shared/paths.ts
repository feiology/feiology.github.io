import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface PipelinePaths {
  rootDir: string;
  rawDir: string;
  mediaDir: string;
  corpusDir: string;
  manifestDir: string;
  indexFile: string;
  mediaMapFile: string;
}

/**
 * Walk upward from the module's location to find the repository root
 * containing pnpm-workspace.yaml. Works from both pipeline/shared/ and
 * compiled pipeline/dist/shared/ regardless of process.cwd().
 */
function findRepoRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  while (true) {
    if (fs.existsSync(path.join(dir, "pnpm-workspace.yaml"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
}

export function resolvePipelinePaths(
  overrides?: Partial<PipelinePaths> & { rootDir?: string }
): PipelinePaths {
  const envRootDir = process.env.FEIOLOGY_ROOT_DIR?.trim();
  const rootDir =
    overrides?.rootDir !== undefined
      ? path.resolve(overrides.rootDir)
      : envRootDir
        ? path.resolve(envRootDir)
        : findRepoRoot();

  const rawDir =
    overrides?.rawDir !== undefined
      ? path.resolve(rootDir, overrides.rawDir)
      : path.join(rootDir, "raw", "douban");

  const mediaDir =
    overrides?.mediaDir !== undefined
      ? path.resolve(rootDir, overrides.mediaDir)
      : path.join(rootDir, "local-media");

  const corpusDir =
    overrides?.corpusDir !== undefined
      ? path.resolve(rootDir, overrides.corpusDir)
      : path.join(rootDir, "data", "corpus", "douban");

  const manifestDir =
    overrides?.manifestDir !== undefined
      ? path.resolve(rootDir, overrides.manifestDir)
      : path.join(rootDir, "data", "manifest");

  const indexFile =
    overrides?.indexFile !== undefined
      ? path.resolve(rootDir, overrides.indexFile)
      : path.join(manifestDir, "index.json");

  const mediaMapFile =
    overrides?.mediaMapFile !== undefined
      ? path.resolve(rootDir, overrides.mediaMapFile)
      : path.join(manifestDir, "media-map.json");

  return {
    rootDir,
    rawDir,
    mediaDir,
    corpusDir,
    manifestDir,
    indexFile,
    mediaMapFile,
  };
}
