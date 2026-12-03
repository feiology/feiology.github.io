import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolvePipelinePaths } from "../shared/paths.js";
import {
  assertIsolatedGitIdentity,
  findForbiddenRepoPaths,
  publishSite,
} from "./publish.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initRepoWithRemote(
  repoDir: string,
  bareRemoteDir: string,
  options?: { userName?: string; userEmail?: string; sshCommand?: string }
): void {
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(bareRemoteDir, { recursive: true });
  git(bareRemoteDir, ["init", "--bare", "-b", "main"]);
  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["config", "--local", "user.name", options?.userName ?? "feiology"]);
  git(repoDir, [
    "config",
    "--local",
    "user.email",
    options?.userEmail ?? "364242123+feiology@users.noreply.github.com",
  ]);
  git(repoDir, ["config", "--local", "commit.gpgsign", "false"]);
  if (options?.sshCommand !== undefined) {
    git(repoDir, ["config", "--local", "core.sshCommand", options.sshCommand]);
  }
  git(repoDir, ["remote", "add", "origin", bareRemoteDir]);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("pipeline/publish", () => {
  it("flags forbidden private paths and allows public paths", () => {
    expect(
      findForbiddenRepoPaths([
        "data/corpus/douban/2026-12/db-507464478.md",
        "data/manifest/index.json",
        "raw/douban/507464478/test.raw.json",
        "local-media/abc123456789.webp",
        ".env",
        ".env.local",
        "site/src/pages/index.astro",
      ])
    ).toEqual([
      "raw/douban/507464478/test.raw.json",
      "local-media/abc123456789.webp",
      ".env",
      ".env.local",
    ]);
  });

  it("enforces isolated feiology git identity and SSH key pinning", () => {
    const base = makeTempDir("feiology-pub-id-");
    const repo = path.join(base, "repo");
    const remote = path.join(base, "remote.git");

    initRepoWithRemote(repo, remote, {
      userName: "personal-user",
      userEmail: "me@example.com",
      sshCommand: "ssh -i ~/.ssh/id_ed25519_feiology -o IdentitiesOnly=yes",
    });
    expect(() => assertIsolatedGitIdentity(repo)).toThrow(/user\.name="feiology"/);

    git(repo, ["config", "--local", "user.name", "feiology"]);
    expect(() => assertIsolatedGitIdentity(repo)).toThrow(/user\.email/);

    git(repo, [
      "config",
      "--local",
      "user.email",
      "364242123+feiology@users.noreply.github.com",
    ]);
    expect(() => assertIsolatedGitIdentity(repo)).not.toThrow();

    git(repo, ["config", "--local", "--unset", "core.sshCommand"]);
    expect(() => assertIsolatedGitIdentity(repo)).toThrow(/id_ed25519_feiology/);
    expect(() =>
      assertIsolatedGitIdentity(repo, { skipSshCheck: true })
    ).not.toThrow();
  });

  it("supports dry-run preview and end-to-end media sync + main repo commit/push to isolated remotes", async () => {
    const base = makeTempDir("feiology-pub-e2e-");
    const siteRepo = path.join(base, "feiology");
    const siteRemote = path.join(base, "site-remote.git");
    const mediaStage = path.join(base, "feiology-media-stage");
    const mediaRemote = path.join(base, "media-remote.git");

    initRepoWithRemote(siteRepo, siteRemote);
    initRepoWithRemote(mediaStage, mediaRemote);

    // Initial baseline commits on both repos
    fs.writeFileSync(
      path.join(siteRepo, ".gitignore"),
      "raw/\nlocal-media/\n.env\n",
      "utf-8"
    );
    fs.mkdirSync(path.join(siteRepo, "data", "corpus", "douban"), {
      recursive: true,
    });
    fs.mkdirSync(path.join(siteRepo, "data", "manifest"), { recursive: true });
    fs.writeFileSync(
      path.join(siteRepo, "data", "manifest", "index.json"),
      JSON.stringify(
        { schema_version: "1.0", updated_at: "2026-12-03T12:00:00+08:00", items: {} },
        null,
        2
      ),
      "utf-8"
    );
    fs.writeFileSync(
      path.join(siteRepo, "data", "manifest", "media-map.json"),
      JSON.stringify(
        { schema_version: "1.0", updated_at: "2026-12-03T12:00:00+08:00", assets: {} },
        null,
        2
      ),
      "utf-8"
    );
    git(siteRepo, ["add", "-A"]);
    git(siteRepo, ["commit", "-m", "init site"]);
    git(siteRepo, ["push", "-u", "origin", "main"]);

    fs.writeFileSync(path.join(mediaStage, ".nojekyll"), "", "utf-8");
    git(mediaStage, ["add", "-A"]);
    git(mediaStage, ["commit", "-m", "init media"]);
    git(mediaStage, ["push", "-u", "origin", "main"]);

    // Add a new local media file, modify a tracked file (leading space in porcelain), and add an untracked file
    const localMediaDir = path.join(siteRepo, "local-media");
    fs.mkdirSync(localMediaDir, { recursive: true });
    fs.writeFileSync(path.join(localMediaDir, "aaa111222333.webp"), "webp-bytes");
    fs.writeFileSync(
      path.join(siteRepo, ".gitignore"),
      "raw/\nlocal-media/\n.env\n.DS_Store\n",
      "utf-8"
    );
    fs.writeFileSync(path.join(siteRepo, "README.md"), "# feiology\n", "utf-8");

    const paths = resolvePipelinePaths({ rootDir: siteRepo });
    const silentLogger = { log: () => {}, error: () => {} };

    // 1. Dry-run makes zero mutations and preserves exact filenames for tracked modifications
    const drySummary = await publishSite({
      paths,
      mediaStageDir: mediaStage,
      dryRun: true,
      skipSshCheck: true,
      logger: silentLogger,
    });
    expect(drySummary.dryRun).toBe(true);
    expect(drySummary.mediaFilesToSync).toEqual(["aaa111222333.webp"]);
    expect(drySummary.siteChangedFiles).toEqual([".gitignore", "README.md"]);
    expect(drySummary.mediaCommitted).toBe(false);
    expect(drySummary.siteCommitted).toBe(false);
    expect(fs.existsSync(path.join(mediaStage, "aaa111222333.webp"))).toBe(false);

    // 2. Real publish syncs media, commits & pushes both repos
    const realSummary = await publishSite({
      paths,
      mediaStageDir: mediaStage,
      dryRun: false,
      message: "test publish",
      skipSshCheck: true,
      logger: silentLogger,
    });
    expect(realSummary.mediaFilesToSync).toEqual(["aaa111222333.webp"]);
    expect(realSummary.mediaCommitted).toBe(true);
    expect(realSummary.mediaPushed).toBe(true);
    expect(realSummary.siteCommitted).toBe(true);
    expect(realSummary.sitePushed).toBe(true);
    expect(fs.existsSync(path.join(mediaStage, "aaa111222333.webp"))).toBe(true);

    // Verify bare remotes received the pushed commits
    expect(git(mediaRemote, ["log", "-1", "--pretty=%s"])).toContain("Sync 1 media file");
    expect(git(siteRemote, ["log", "-1", "--pretty=%s"])).toBe("test publish");

    // 3. Second publish is an idempotent no-op
    const noopSummary = await publishSite({
      paths,
      mediaStageDir: mediaStage,
      dryRun: false,
      skipSshCheck: true,
      logger: silentLogger,
    });
    expect(noopSummary.mediaFilesToSync).toEqual([]);
    expect(noopSummary.mediaCommitted).toBe(false);
    expect(noopSummary.siteChangedFiles).toEqual([]);
    expect(noopSummary.siteCommitted).toBe(false);
  });

  it("refuses to publish when forbidden private files appear in git status", async () => {
    const base = makeTempDir("feiology-pub-guard-");
    const siteRepo = path.join(base, "feiology");
    const siteRemote = path.join(base, "site-remote.git");
    const mediaStage = path.join(base, "feiology-media-stage");
    const mediaRemote = path.join(base, "media-remote.git");

    initRepoWithRemote(siteRepo, siteRemote);
    initRepoWithRemote(mediaStage, mediaRemote);

    fs.mkdirSync(path.join(siteRepo, "data", "corpus", "douban"), {
      recursive: true,
    });
    fs.mkdirSync(path.join(siteRepo, "data", "manifest"), { recursive: true });
    fs.writeFileSync(
      path.join(siteRepo, "data", "manifest", "index.json"),
      JSON.stringify(
        { schema_version: "1.0", updated_at: "2026-12-03T12:00:00+08:00", items: {} },
        null,
        2
      ),
      "utf-8"
    );
    fs.writeFileSync(
      path.join(siteRepo, "data", "manifest", "media-map.json"),
      JSON.stringify(
        { schema_version: "1.0", updated_at: "2026-12-03T12:00:00+08:00", assets: {} },
        null,
        2
      ),
      "utf-8"
    );
    // Deliberately omit .gitignore so raw/ shows up as untracked!
    fs.mkdirSync(path.join(siteRepo, "raw", "douban", "123"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(siteRepo, "raw", "douban", "123", "leak.raw.json"),
      "{}",
      "utf-8"
    );

    const paths = resolvePipelinePaths({ rootDir: siteRepo });
    await expect(
      publishSite({
        paths,
        mediaStageDir: mediaStage,
        dryRun: true,
        skipSshCheck: true,
        logger: { log: () => {}, error: () => {} },
      })
    ).rejects.toThrow(/forbidden private\/local files/);
  });
});
