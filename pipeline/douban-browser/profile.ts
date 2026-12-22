import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type BrowserContext, type Cookie } from "playwright-core";

export const DEFAULT_GROUP_ID = "766393";
export const DEFAULT_POLITE_DELAY_MS: [number, number] = [600, 1200];

export function resolveChromeProfileDir(explicitDir?: string): string {
  const raw =
    explicitDir?.trim() ||
    process.env.FEIOLOGY_CHROME_PROFILE_DIR?.trim() ||
    path.join(os.homedir(), ".feiology-chrome-profile");
  if (raw.startsWith("~/")) {
    return path.join(os.homedir(), raw.slice(2));
  }
  return path.resolve(raw);
}

export function resolveHeadedMode(explicitHeaded?: boolean): boolean {
  if (typeof explicitHeaded === "boolean") {
    return explicitHeaded;
  }
  const envVal = (process.env.FEIOLOGY_DOUBAN_HEADED ?? "").trim().toLowerCase();
  return envVal === "1" || envVal === "true" || envVal === "yes";
}

export interface LaunchDoubanContextOptions {
  headed?: boolean;
  profileDir?: string;
  executablePath?: string;
  timeoutMs?: number;
}

export interface LaunchedDoubanContext {
  context: BrowserContext;
  profileDir: string;
  headed: boolean;
}

export async function launchDoubanContext(
  options: LaunchDoubanContextOptions = {}
): Promise<LaunchedDoubanContext> {
  const profileDir = resolveChromeProfileDir(options.profileDir);
  const headed = resolveHeadedMode(options.headed);
  fs.mkdirSync(profileDir, { recursive: true });

  const executablePath =
    options.executablePath?.trim() ||
    process.env.FEIOLOGY_CHROME_EXECUTABLE?.trim() ||
    undefined;

  try {
    const context = await chromium.launchPersistentContext(profileDir, {
      ...(executablePath ? { executablePath } : { channel: "chrome" }),
      headless: !headed,
      args: [
        "--disable-blink-features=AutomationControlled",
        "--no-first-run",
        "--no-default-browser-check",
      ],
      viewport: { width: 1366, height: 900 },
      locale: "zh-CN",
      timezoneId: "Asia/Shanghai",
      ignoreHTTPSErrors: false,
      timeout: options.timeoutMs ?? 30_000,
    });

    context.setDefaultTimeout(options.timeoutMs ?? 25_000);
    context.setDefaultNavigationTimeout(options.timeoutMs ?? 30_000);

    return { context, profileDir, headed };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/SingletonLock|ProcessSingleton|profile.*in use|already in use/i.test(msg)) {
      throw new Error(
        `PROFILE_LOCKED: Chrome profile at "${profileDir}" is currently open in another process. Close the other Chrome window using this profile and retry.`
      );
    }
    if (/Executable doesn't exist|Failed to launch|channel.*chrome/i.test(msg)) {
      throw new Error(
        `CHROME_NOT_FOUND: Could not launch Google Chrome (${msg}). Ensure Google Chrome is installed or set FEIOLOGY_CHROME_EXECUTABLE.`
      );
    }
    throw err;
  }
}

export function pickPoliteDelayMs(
  range: [number, number] = DEFAULT_POLITE_DELAY_MS,
  randomFn: () => number = Math.random
): number {
  const [min, max] = range;
  if (max <= min) {
    return Math.max(0, min);
  }
  return Math.floor(min + randomFn() * (max - min + 1));
}

export async function sleepPolite(
  range: [number, number] = DEFAULT_POLITE_DELAY_MS
): Promise<number> {
  const ms = pickPoliteDelayMs(range);
  if (ms > 0) {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }
  return ms;
}

export async function hasDoubanAuthCookie(
  context: BrowserContext
): Promise<{ loggedIn: boolean; cookieNames: string[] }> {
  const cookies: Cookie[] = await context.cookies("https://www.douban.com");
  const nowSec = Date.now() / 1000;
  const active = cookies.filter(
    (c) => !c.expires || c.expires === -1 || c.expires > nowSec
  );
  const names = active.map((c) => c.name);
  const loggedIn = active.some(
    (c) => c.name === "dbcl2" && Boolean(c.value && c.value.trim())
  );
  return { loggedIn, cookieNames: names };
}
