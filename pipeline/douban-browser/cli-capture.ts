import fs from "node:fs";
import path from "node:path";
import { captureDoubanTopics } from "./capture.js";
import {
  DEFAULT_HIGH_LIKE_THRESHOLD,
  DEFAULT_MAX_TOPICS_PER_RUN,
  parseCaptureTargets,
} from "./parser.js";
import { DEFAULT_GROUP_ID } from "./profile.js";

function parseArgs(argv: string[]): {
  help: boolean;
  headed?: boolean;
  profileDir?: string;
  groupId: string;
  dryRun: boolean;
  jsonOnly: boolean;
  highLikeThreshold: number;
  maxOpPages: number;
  maxCommentPages: number;
  allowLoggedOut: boolean;
  outPath?: string;
  rawTargets: string[];
} {
  let help = false;
  let headed: boolean | undefined;
  let profileDir: string | undefined;
  let groupId = DEFAULT_GROUP_ID;
  let dryRun = false;
  let jsonOnly = false;
  let highLikeThreshold = DEFAULT_HIGH_LIKE_THRESHOLD;
  let maxOpPages = 3;
  let maxCommentPages = 2;
  let allowLoggedOut = false;
  let outPath: string | undefined;
  const rawTargets: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--headed") {
      headed = true;
    } else if (arg === "--headless") {
      headed = false;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--json") {
      jsonOnly = true;
    } else if (arg === "--profile" && argv[i + 1]) {
      profileDir = argv[++i];
    } else if (arg === "--group" && argv[i + 1]) {
      groupId = argv[++i] ?? DEFAULT_GROUP_ID;
    } else if (arg === "--high-like" && argv[i + 1]) {
      const n = Number.parseInt(argv[++i] ?? "", 10);
      if (Number.isFinite(n) && n >= 0) {
        highLikeThreshold = n;
      }
    } else if (arg === "--max-op-pages" && argv[i + 1]) {
      const n = Number.parseInt(argv[++i] ?? "", 10);
      if (Number.isFinite(n) && n >= 0) {
        maxOpPages = n;
      }
    } else if (arg === "--max-comment-pages" && argv[i + 1]) {
      const n = Number.parseInt(argv[++i] ?? "", 10);
      if (Number.isFinite(n) && n >= 1) {
        maxCommentPages = n;
      }
    } else if (arg === "--allow-logged-out") {
      allowLoggedOut = true;
    } else if (arg === "--out" && argv[i + 1]) {
      outPath = argv[++i];
    } else if (!arg.startsWith("--")) {
      rawTargets.push(arg);
    }
  }

  return {
    help,
    headed,
    profileDir,
    groupId,
    dryRun,
    jsonOnly,
    highLikeThreshold,
    maxOpPages,
    maxCommentPages,
    allowLoggedOut,
    outPath,
    rawTargets,
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || args.rawTargets.length === 0) {
    console.log(
      [
        "Usage:",
        "  pnpm douban:capture [options] <topic_id>[:category] [...]",
        "",
        "Examples:",
        "  pnpm douban:capture 508949287:evidence 508922530:discourse",
        "  pnpm douban:capture --dry-run 508949287:evidence",
        "",
        "Options:",
        `  (SOP hard cap: at most ${DEFAULT_MAX_TOPICS_PER_RUN} topics per run)`,
        "  --dry-run                  Parse & verify topics without writing corpus/media",
        "  --json                     Print full JSON result only",
        "  --high-like <n>            Min likes for non-image high_like comments (default: 3)",
        "  --max-op-pages <n>         Max ?author=1 pages per topic (default: 3)",
        "  --max-comment-pages <n>    Max regular comment pages per topic (default: 2)",
        "  --headed / --headless      Override headless mode (default: headless)",
        "  --profile <dir>            Persistent Chrome profile path (default: ~/.feiology-chrome-profile)",
        "  --out <path>               Also write JSON result to file",
      ].join("\n")
    );
    process.exit(args.help ? 0 : 1);
  }

  const targets = parseCaptureTargets(args.rawTargets, DEFAULT_MAX_TOPICS_PER_RUN);
  const result = await captureDoubanTopics(targets, {
    groupId: args.groupId,
    headed: args.headed,
    profileDir: args.profileDir,
    dryRun: args.dryRun,
    highLikeThreshold: args.highLikeThreshold,
    maxOpPages: args.maxOpPages,
    maxCommentPages: args.maxCommentPages,
    maxTopics: DEFAULT_MAX_TOPICS_PER_RUN,
    requireLogin: !args.allowLoggedOut,
  });

  const serialized = JSON.stringify(result, null, 2);
  if (args.outPath) {
    const resolved = path.resolve(args.outPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, serialized, "utf8");
  }

  if (args.jsonOnly) {
    console.log(serialized);
  } else {
    for (const r of result.results) {
      if (r.status === "ok" || r.status === "dry_run") {
        const tag = r.status === "dry_run" ? "DRY " : "OK  ";
        console.log(
          `${tag} ${r.doc_code} [${r.category}] | media=${JSON.stringify(r.media)} comments=${JSON.stringify(r.comments)} | ${r.title}`
        );
      } else {
        console.log(
          `${r.status.toUpperCase()} ${r.topic_id} [${r.category}] | ${r.reason ?? ""}`
        );
      }
    }
    console.log(
      `\nSUMMARY: status=${result.status} ok=${result.summary.ok} deleted=${result.summary.deleted_or_locked} fail=${result.summary.failed} downloaded=${result.summary.downloaded} deduplicated=${result.summary.deduplicated} media_failed=${result.summary.media_failed}`
    );
    if (result.blocked_reason) {
      console.error(`BLOCKED: ${result.blocked_reason} (${result.blocked_url ?? ""})`);
    }
  }

  if (result.status === "BLOCKED_LOGIN_OR_CAPTCHA") {
    process.exit(2);
  }
  if (result.status === "PARTIAL_ERROR") {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(
    `[feiology:douban:capture] Fatal: ${err instanceof Error ? err.message : String(err)}`
  );
  process.exit(1);
});
