import {
  DEFAULT_GROUP_ID,
  hasDoubanAuthCookie,
  launchDoubanContext,
  resolveChromeProfileDir,
} from "./profile.js";

function parseArgs(argv: string[]): {
  help: boolean;
  checkOnly: boolean;
  profileDir?: string;
  groupId: string;
  timeoutSec: number;
} {
  let help = false;
  let checkOnly = false;
  let profileDir: string | undefined;
  let groupId = DEFAULT_GROUP_ID;
  let timeoutSec = 300;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--check") {
      checkOnly = true;
    } else if (arg === "--profile" && argv[i + 1]) {
      profileDir = argv[++i];
    } else if (arg === "--group" && argv[i + 1]) {
      groupId = argv[++i] ?? DEFAULT_GROUP_ID;
    } else if (arg === "--timeout" && argv[i + 1]) {
      const parsed = Number.parseInt(argv[++i] ?? "300", 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        timeoutSec = parsed;
      }
    }
  }

  return { help, checkOnly, profileDir, groupId, timeoutSec };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      [
        "Usage:",
        "  pnpm douban:login [--profile <dir>] [--group 766393] [--timeout 300]",
        "  pnpm douban:login --check [--profile <dir>]",
        "",
        "Opens a dedicated persistent Google Chrome profile (default: ~/.feiology-chrome-profile)",
        "so you can log in to Douban once. Subsequent headless `douban:scout` and `douban:capture`",
        "runs reuse this profile automatically without needing an Antigravity Hub window.",
      ].join("\n")
    );
    process.exit(0);
  }

  const targetProfile = resolveChromeProfileDir(args.profileDir);

  if (args.checkOnly) {
    const { context, profileDir } = await launchDoubanContext({
      headed: false,
      profileDir: targetProfile,
    });
    try {
      const state = await hasDoubanAuthCookie(context);
      console.log(
        JSON.stringify({
          status: state.loggedIn ? "LOGGED_IN" : "NOT_LOGGED_IN",
          profile_dir: profileDir,
          has_dbcl2: state.loggedIn,
        })
      );
      process.exit(state.loggedIn ? 0 : 2);
    } finally {
      await context.close();
    }
  }

  console.log(`[feiology:douban:login] Opening Google Chrome with persistent profile: ${targetProfile}`);
  const { context, profileDir } = await launchDoubanContext({
    headed: true,
    profileDir: targetProfile,
  });

  let closedByUser = false;
  context.on("close", () => {
    closedByUser = true;
  });

  try {
    const page = context.pages()[0] ?? (await context.newPage());
    const initial = await hasDoubanAuthCookie(context);
    const targetUrl = initial.loggedIn
      ? `https://www.douban.com/group/${args.groupId}/`
      : `https://accounts.douban.com/passport/login?redir=${encodeURIComponent(
          `https://www.douban.com/group/${args.groupId}/`
        )}`;

    await page.goto(targetUrl, { waitUntil: "domcontentloaded" });

    if (initial.loggedIn) {
      console.log(
        `[feiology:douban:login] Existing Douban session detected in ${profileDir}. Navigating to group ${args.groupId} to refresh cookies...`
      );
      await page.waitForTimeout(1500);
      console.log("[feiology:douban:login] Session verified and ready.");
      return;
    }

    console.log(
      [
        "",
        "=================================================================",
        "请在弹出的 Google Chrome 窗口中完成豆瓣登录（扫码或账号密码均可）。",
        "登录成功并跳转回豆瓣后，本命令将自动检测并保存持久化 Profile 后退出。",
        `超时时间：${args.timeoutSec} 秒 | Profile 路径：${profileDir}`,
        "=================================================================",
        "",
      ].join("\n")
    );

    const deadline = Date.now() + args.timeoutSec * 1000;
    while (!closedByUser && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      if (closedByUser) {
        break;
      }
      const state = await hasDoubanAuthCookie(context);
      const currentUrl = page.url();
      if (state.loggedIn && !/accounts\.douban\.com\/passport\/login/i.test(currentUrl)) {
        // Visit the group once so group-scoped cookies & storage settle
        if (!currentUrl.includes(`/group/${args.groupId}`)) {
          await page
            .goto(`https://www.douban.com/group/${args.groupId}/`, {
              waitUntil: "domcontentloaded",
            })
            .catch(() => {});
          await page.waitForTimeout(1200);
        }
        console.log(
          `[feiology:douban:login] OK — Douban login detected and persisted to ${profileDir}.`
        );
        return;
      }
    }

    if (closedByUser) {
      console.error(
        "[feiology:douban:login] Browser closed before login confirmation. Re-run `pnpm douban:login --check` to verify session state."
      );
      process.exit(1);
    }

    console.error(
      `[feiology:douban:login] Timed out after ${args.timeoutSec}s waiting for Douban login.`
    );
    process.exit(1);
  } finally {
    if (!closedByUser) {
      await context.close().catch(() => {});
    }
  }
}

main().catch((err) => {
  console.error(
    `[feiology:douban:login] Fatal: ${err instanceof Error ? err.message : String(err)}`
  );
  process.exit(1);
});
