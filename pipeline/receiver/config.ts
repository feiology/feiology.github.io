import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

export const DEFAULT_RECEIVER_HOST = "127.0.0.1";
export const DEFAULT_RECEIVER_PORT = 43123;

export interface ReceiverConfig {
  host: string;
  port: number;
  loadedEnvFiles: string[];
}

export interface LoadReceiverConfigOptions {
  cwd?: string;
  rootDir?: string;
  repoRoot?: string;
  env?: NodeJS.ProcessEnv;
}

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

export function parseReceiverPort(
  raw: string | undefined,
  fallback: number = DEFAULT_RECEIVER_PORT
): number {
  if (raw === undefined) {
    return fallback;
  }
  const trimmed = raw.trim();
  if (trimmed === "") {
    return fallback;
  }
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `Invalid RECEIVER_PORT "${raw}": expected an integer between 1 and 65535`
    );
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(
      `Invalid RECEIVER_PORT "${raw}": port must be between 1 and 65535`
    );
  }
  return parsed;
}

export function loadReceiverConfig(
  options: LoadReceiverConfigOptions = {}
): ReceiverConfig {
  const targetEnv = options.env ?? process.env;
  const repoRoot = options.repoRoot
    ? path.resolve(options.repoRoot)
    : findRepoRoot();

  const candidateEnvPaths: string[] = [];
  const explicitRoot = options.rootDir ?? targetEnv.FEIOLOGY_ROOT_DIR?.trim();
  if (explicitRoot) {
    candidateEnvPaths.push(path.resolve(explicitRoot, ".env"));
  }
  candidateEnvPaths.push(path.resolve(options.cwd ?? process.cwd(), ".env"));
  candidateEnvPaths.push(path.resolve(repoRoot, ".env"));

  const seenPaths = new Set<string>();
  const loadedEnvFiles: string[] = [];

  for (const envPath of candidateEnvPaths) {
    const resolved = path.resolve(envPath);
    if (seenPaths.has(resolved)) {
      continue;
    }
    seenPaths.add(resolved);

    if (!fs.existsSync(resolved)) {
      continue;
    }

    const result = dotenv.config({
      path: resolved,
      processEnv: targetEnv as Record<string, string>,
      override: false,
      quiet: true,
    });
    if (result.error) {
      throw result.error;
    }
    loadedEnvFiles.push(resolved);
  }

  const host = targetEnv.RECEIVER_HOST?.trim() || DEFAULT_RECEIVER_HOST;
  const port = parseReceiverPort(
    targetEnv.RECEIVER_PORT,
    DEFAULT_RECEIVER_PORT
  );

  return {
    host,
    port,
    loadedEnvFiles,
  };
}
