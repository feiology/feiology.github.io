import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { validateCorpus } from "../cleaner/validator.js";
import { type PipelinePaths, resolvePipelinePaths } from "../shared/paths.js";

export interface PublishOptions {
  paths?: PipelinePaths;
  mediaStageDir?: string;
  dryRun?: boolean;
  noPush?: boolean;
  message?: string;
  expectedUserName?: string;
  skipSshCheck?: boolean;
  logger?: Pick<Console, "log" | "error">;
}

export interface PublishSummary {
  dryRun: boolean;
  validatedFiles: number;
  mediaFilesToSync: string[];
  mediaCommitted: boolean;
  mediaPushed: boolean;
  siteChangedFiles: string[];
  siteCommitted: boolean;
  sitePushed: boolean;
}

const FORBIDDEN_PATH_PATTERNS = [
  /^raw\//,
  /^local-media\//,
  /^\.env(?:\.|$)/,
];

function runGit(repoDir: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd: repoDir,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function getLocalGitConfig(repoDir: string, key: string): string {
  try {
    return runGit(repoDir, ["config", "--local", "--get", key]);
  } catch {
    return "";
  }
}

export function assertIsolatedGitIdentity(
  repoDir: string,
  options?: { expectedUserName?: string; skipSshCheck?: boolean }
): void {
  const expectedName = options?.expectedUserName ?? "feiology";
  const userName = getLocalGitConfig(repoDir, "user.name");
  const userEmail = getLocalGitConfig(repoDir, "user.email");
  const sshCommand = getLocalGitConfig(repoDir, "core.sshCommand");

  if (userName !== expectedName) {
    throw new Error(
      `Refusing to publish from ${repoDir}: expected local git user.name="${expectedName}", got "${userName || "(unset)"}".`
    );
  }
  if (!userEmail.toLowerCase().includes(expectedName.toLowerCase())) {
    throw new Error(
      `Refusing to publish from ${repoDir}: local git user.email="${userEmail || "(unset)"}" does not match "${expectedName}".`
    );
  }
  if (!options?.skipSshCheck && !sshCommand.includes("id_ed25519_feiology")) {
    throw new Error(
      `Refusing to publish from ${repoDir}: local git core.sshCommand must pin ~/.ssh/id_ed25519_feiology (got "${sshCommand || "(unset)"}").`
    );
  }
}

export function findForbiddenRepoPaths(relPaths: string[]): string[] {
  return relPaths.filter((p) => {
    const normalized = p.replace(/\\/g, "/").replace(/^\.\//, "");
    return FORBIDDEN_PATH_PATTERNS.some((pattern) => pattern.test(normalized));
  });
}

function listPorcelainFiles(repoDir: string): string[] {
  const output = execFileSync("git", ["status", "--porcelain", "-uall"], {
    cwd: repoDir,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
  if (!output) {
    return [];
  }
  return output
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length >= 4)
    .map((line) => {
      const raw = line.slice(3).trim();
      const arrowIdx = raw.indexOf(" -> ");
      const target = arrowIdx >= 0 ? raw.slice(arrowIdx + 4) : raw;
      return target.replace(/^"|"$/g, "");
    });
}

function listPendingMediaFiles(mediaDir: string, mediaStageDir: string): string[] {
  if (!fs.existsSync(mediaDir)) {
    return [];
  }
  const entries = fs.readdirSync(mediaDir, { withFileTypes: true });
  const pending: string[] = [];

  for (const entry of entries) {
    if (!entry.isFile() || entry.name.startsWith(".")) {
      continue;
    }
    const srcPath = path.join(mediaDir, entry.name);
    const dstPath = path.join(mediaStageDir, entry.name);
    if (!fs.existsSync(dstPath)) {
      pending.push(entry.name);
      continue;
    }
    const srcStat = fs.statSync(srcPath);
    const dstStat = fs.statSync(dstPath);
    if (srcStat.size !== dstStat.size) {
      pending.push(entry.name);
    }
  }

  pending.sort();
  return pending;
}

function formatDefaultTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export async function publishSite(
  options?: PublishOptions
): Promise<PublishSummary> {
  const paths = options?.paths ?? resolvePipelinePaths();
  const dryRun = Boolean(options?.dryRun);
  const noPush = Boolean(options?.noPush);
  const logger = options?.logger ?? console;
  const mediaStageDir = path.resolve(
    options?.mediaStageDir ??
      process.env.FEIOLOGY_MEDIA_STAGE_DIR ??
      path.resolve(paths.rootDir, "..", "feiology-media-stage")
  );

  // 1. Validate corpus before touching either git repository
  const validation = await validateCorpus(paths);
  if (!validation.ok) {
    const details = validation.issues
      .map((i) => `  - [${i.rule}] ${i.file}: ${i.message}`)
      .join("\n");
    throw new Error(
      `Corpus validation failed with ${validation.issues.length} issue(s):\n${details}`
    );
  }
  logger.log(
    `[feiology:publish] Corpus validation passed (${validation.checkedFiles} file(s)).`
  );

  // 2. Verify strict isolated git identity on both repos
  if (!fs.existsSync(path.join(mediaStageDir, ".git"))) {
    throw new Error(
      `Media staging repository not found at ${mediaStageDir}. Set --media-stage=<path> or FEIOLOGY_MEDIA_STAGE_DIR.`
    );
  }
  assertIsolatedGitIdentity(paths.rootDir, {
    expectedUserName: options?.expectedUserName,
    skipSshCheck: options?.skipSshCheck,
  });
  assertIsolatedGitIdentity(mediaStageDir, {
    expectedUserName: options?.expectedUserName,
    skipSshCheck: options?.skipSshCheck,
  });

  // 3. Sync new local-media files to feiology-media-stage
  const mediaFilesToSync = listPendingMediaFiles(paths.mediaDir, mediaStageDir);
  let mediaCommitted = false;
  let mediaPushed = false;

  if (mediaFilesToSync.length === 0) {
    logger.log("[feiology:publish] Media stage is already up to date (0 new files).");
  } else if (dryRun) {
    logger.log(
      `[feiology:publish] [dry-run] Would copy & push ${mediaFilesToSync.length} media file(s) to ${mediaStageDir}: ${mediaFilesToSync.slice(0, 5).join(", ")}${mediaFilesToSync.length > 5 ? " ..." : ""}`
    );
  } else {
    for (const filename of mediaFilesToSync) {
      fs.copyFileSync(
        path.join(paths.mediaDir, filename),
        path.join(mediaStageDir, filename)
      );
    }
    const stageDirty = listPorcelainFiles(mediaStageDir);
    if (stageDirty.length > 0) {
      runGit(mediaStageDir, ["add", "-A"]);
      runGit(mediaStageDir, [
        "commit",
        "-m",
        `Sync ${mediaFilesToSync.length} media file(s) (${formatDefaultTimestamp(new Date())})`,
      ]);
      mediaCommitted = true;
      if (!noPush) {
        runGit(mediaStageDir, ["push"]);
        mediaPushed = true;
      }
      logger.log(
        `[feiology:publish] Synced ${mediaFilesToSync.length} media file(s)${mediaPushed ? " and pushed to feiology-media" : " (committed locally)"}.`
      );
    }
  }

  // 4. Inspect, guard, commit & push main repo
  const siteChangedFiles = listPorcelainFiles(paths.rootDir);
  const forbidden = findForbiddenRepoPaths(siteChangedFiles);
  if (forbidden.length > 0) {
    throw new Error(
      `Refusing to publish: forbidden private/local files detected in git status: ${forbidden.join(", ")}`
    );
  }

  let siteCommitted = false;
  let sitePushed = false;

  if (siteChangedFiles.length === 0) {
    logger.log("[feiology:publish] Main site repo has no changes to commit.");
  } else if (dryRun) {
    logger.log(
      `[feiology:publish] [dry-run] Would commit & push ${siteChangedFiles.length} changed file(s) in ${paths.rootDir}:`
    );
    for (const file of siteChangedFiles.slice(0, 15)) {
      logger.log(`  - ${file}`);
    }
    if (siteChangedFiles.length > 15) {
      logger.log(`  ... and ${siteChangedFiles.length - 15} more`);
    }
  } else {
    runGit(paths.rootDir, ["add", "-A"]);
    const stagedOutput = runGit(paths.rootDir, ["diff", "--cached", "--name-only"]);
    const stagedFiles = stagedOutput ? stagedOutput.split(/\r?\n/).filter(Boolean) : [];
    const forbiddenStaged = findForbiddenRepoPaths(stagedFiles);
    if (forbiddenStaged.length > 0) {
      runGit(paths.rootDir, ["reset"]);
      throw new Error(
        `Aborted & unstaged: forbidden paths were staged: ${forbiddenStaged.join(", ")}`
      );
    }

    const commitMessage =
      options?.message?.trim() ||
      `Archive update: sync corpus & site (${formatDefaultTimestamp(new Date())})`;
    runGit(paths.rootDir, ["commit", "-m", commitMessage]);
    siteCommitted = true;
    if (!noPush) {
      runGit(paths.rootDir, ["push"]);
      sitePushed = true;
    }
    logger.log(
      `[feiology:publish] Committed ${stagedFiles.length} file(s)${sitePushed ? " and pushed to feiology.github.io (GitHub Pages deploying)" : " (local commit only)"}.`
    );
  }

  return {
    dryRun,
    validatedFiles: validation.checkedFiles,
    mediaFilesToSync,
    mediaCommitted,
    mediaPushed,
    siteChangedFiles,
    siteCommitted,
    sitePushed,
  };
}
