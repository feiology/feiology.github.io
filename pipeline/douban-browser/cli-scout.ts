import fs from "node:fs";
import path from "node:path";
import { scoutDoubanGroup } from "./scout.js";
import { DEFAULT_GROUP_ID } from "./profile.js";

function parseArgs(argv: string[]): {
  help: boolean;
  headed?: boolean;
  profileDir?: string;
  groupId: string;
  maxNewPages: number;
  maxActivePages: number;
  maxElitePages: number;
  allowLoggedOut: boolean;
  checkArchivedIds: string[];
  noDirectCheck: boolean;
  outPath?: string;
} {
  let help = false;
  let headed: boolean | undefined;
  let profileDir: string | undefined;
  let groupId = DEFAULT_GROUP_ID;
  let maxNewPages = 4;
  let maxActivePages = 2;
  let maxElitePages = 2;
  let allowLoggedOut = false;
  let checkArchivedIds: string[] = [];
  let noDirectCheck = false;
  let outPath: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--headed") {
      headed = true;
    } else if (arg === "--headless") {
      headed = false;
    } else if (arg === "--profile" && argv[i + 1]) {
      profileDir = argv[++i];
    } else if (arg === "--group" && argv[i + 1]) {
      groupId = argv[++i] ?? DEFAULT_GROUP_ID;
    } else if (arg === "--max-new-pages" && argv[i + 1]) {
      maxNewPages = Number.parseInt(argv[++i] ?? "4", 10) || 4;
    } else if (arg === "--max-active-pages" && argv[i + 1]) {
      maxActivePages = Number.parseInt(argv[++i] ?? "2", 10) || 2;
    } else if (arg === "--max-elite-pages" && argv[i + 1]) {
      maxElitePages = Number.parseInt(argv[++i] ?? "2", 10) || 2;
    } else if (arg === "--allow-logged-out") {
      allowLoggedOut = true;
    } else if (arg === "--check-archived" && argv[i + 1]) {
      checkArchivedIds = (argv[++i] ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === "--no-direct-check") {
      noDirectCheck = true;
    } else if (arg === "--out" && argv[i + 1]) {
      outPath = argv[++i];
    }
  }

  return {
    help,
    headed,
    profileDir,
    groupId,
    maxNewPages,
    maxActivePages,
    maxElitePages,
    allowLoggedOut,
    checkArchivedIds,
    noDirectCheck,
    outPath,
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      [
        "Usage:",
        "  pnpm douban:scout [options]",
        "",
        "Options:",
        "  --group <id>              Douban group ID (default: 766393)",
        "  --max-new-pages <n>       Max pages on newest view (default: 4)",
        "  --max-active-pages <n>    Max pages on active view (default: 2)",
        "  --max-elite-pages <n>     Max pages on essence view (default: 2)",
        "  --check-archived <ids>    Comma-separated archived topic IDs to check directly if absent from lists",
        "  --no-direct-check         Skip direct check of latest archived topic ID",
        "  --headed / --headless     Override headless mode (default: headless)",
        "  --profile <dir>           Persistent Chrome profile path (default: ~/.feiology-chrome-profile)",
        "  --allow-logged-out        Do not treat missing login cookie as BLOCKED_LOGIN_OR_CAPTCHA",
        "  --out <path>              Also write JSON output to file",
      ].join("\n")
    );
    process.exit(0);
  }

  const result = await scoutDoubanGroup({
    groupId: args.groupId,
    headed: args.headed,
    profileDir: args.profileDir,
    maxNewPages: args.maxNewPages,
    maxActivePages: args.maxActivePages,
    maxElitePages: args.maxElitePages,
    requireLogin: !args.allowLoggedOut,
    checkArchivedIds: args.checkArchivedIds,
    checkLatestArchivedDirect: !args.noDirectCheck,
  });

  const serialized = JSON.stringify(result, null, 2);
  if (args.outPath) {
    const resolved = path.resolve(args.outPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, serialized, "utf8");
  }
  console.log(serialized);

  if (result.status !== "OK") {
    process.exit(2);
  }
}

main().catch((err) => {
  console.error(
    `[feiology:douban:scout] Fatal: ${err instanceof Error ? err.message : String(err)}`
  );
  process.exit(1);
});
