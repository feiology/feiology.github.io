import type { Page } from "playwright-core";
import {
  formatIsoPlus08,
  listArchivedTopicIds,
} from "../ingest/ingest-bundle.js";
import {
  detectDeletedOrLockedTopic,
  detectDoubanCircuitBreaker,
  parseGroupListPage,
  type GroupListRow,
} from "./parser.js";
import {
  DEFAULT_GROUP_ID,
  DEFAULT_POLITE_DELAY_MS,
  hasDoubanAuthCookie,
  launchDoubanContext,
  sleepPolite,
} from "./profile.js";

export type ScoutView = "new" | "active" | "elite";

export interface ScoutCandidate extends GroupListRow {
  views_seen_in: ScoutView[];
}

export interface ArchivedSurvivalObservation {
  topic_id: string;
  title?: string;
  status: "alive" | "deleted_or_locked" | "not_checked";
  reply_count?: number;
  last_reply_time?: string;
  is_elite?: boolean;
  source: "list_scan" | "direct_check";
  detail?: string;
}

export interface ScoutResult {
  status: "OK" | "BLOCKED_LOGIN_OR_CAPTCHA";
  scouted_at: string;
  group_id: string;
  profile_dir: string;
  headed: boolean;
  logged_in: boolean;
  blocked_reason?: string;
  blocked_url?: string;
  baseline: {
    count: number;
    max_topic_id: string | null;
  };
  pages_scanned: {
    new: number;
    active: number;
    elite: number;
  };
  unarchived_candidates: ScoutCandidate[];
  archived_survival: ArchivedSurvivalObservation[];
}

export interface ScoutOptions {
  groupId?: string;
  headed?: boolean;
  profileDir?: string;
  executablePath?: string;
  maxNewPages?: number;
  maxActivePages?: number;
  maxElitePages?: number;
  delayRangeMs?: [number, number];
  requireLogin?: boolean;
  checkArchivedIds?: string[];
  checkLatestArchivedDirect?: boolean;
}

async function navigateAndRead(
  page: Page,
  url: string
): Promise<{ status: number; finalUrl: string; html: string }> {
  const response = await page.goto(url, {
    waitUntil: "domcontentloaded",
    timeout: 30_000,
  });
  await page.waitForTimeout(350);
  const status = response?.status() ?? 0;
  const finalUrl = page.url();
  const html = await page.content();
  return { status, finalUrl, html };
}

export async function scoutDoubanGroup(
  options: ScoutOptions = {}
): Promise<ScoutResult> {
  const groupId = options.groupId ?? DEFAULT_GROUP_ID;
  const maxNewPages = options.maxNewPages ?? 4;
  const maxActivePages = options.maxActivePages ?? 2;
  const maxElitePages = options.maxElitePages ?? 2;
  const delayRangeMs = options.delayRangeMs ?? DEFAULT_POLITE_DELAY_MS;
  const requireLogin = options.requireLogin ?? true;
  const checkLatestDirect = options.checkLatestArchivedDirect ?? true;

  const baseline = listArchivedTopicIds();
  const archivedSet = new Set(baseline.topic_ids);
  const maxArchivedNum = baseline.max_topic_id
    ? Number(baseline.max_topic_id)
    : 0;

  const { context, profileDir, headed } = await launchDoubanContext({
    headed: options.headed,
    profileDir: options.profileDir,
    executablePath: options.executablePath,
  });

  const pagesScanned = { new: 0, active: 0, elite: 0 };
  const candidateMap = new Map<string, ScoutCandidate>();
  const survivalMap = new Map<string, ArchivedSurvivalObservation>();

  let loggedIn = false;
  let requestCount = 0;

  try {
    const page = context.pages()[0] ?? (await context.newPage());

    const scanView = async (
      view: ScoutView,
      maxPages: number,
      buildUrl: (start: number) => string,
      stopWhenCovered: boolean
    ): Promise<{ blocked?: { reason: string; url: string } }> => {
      for (let pageIdx = 0; pageIdx < maxPages; pageIdx += 1) {
        if (requestCount > 0) {
          await sleepPolite(delayRangeMs);
        }
        requestCount += 1;

        const url = buildUrl(pageIdx * 25);
        const { status, finalUrl, html } = await navigateAndRead(page, url);

        const cb = detectDoubanCircuitBreaker(status, finalUrl, html);
        if (cb.triggered) {
          return { blocked: { reason: cb.reason, url: finalUrl } };
        }

        const parsed = parseGroupListPage(html, finalUrl, {
          forceElite: view === "elite",
        });

        if (requestCount === 1) {
          const cookieState = await hasDoubanAuthCookie(context);
          loggedIn = cookieState.loggedIn || parsed.logged_in_nav;
          if (requireLogin && !loggedIn) {
            return {
              blocked: {
                reason:
                  "Douban session is not logged in (missing dbcl2 auth cookie and logged-in nav). Run `pnpm douban:login` once to sign in.",
                url: finalUrl,
              },
            };
          }
        }

        pagesScanned[view] += 1;

        for (const row of parsed.rows) {
          if (archivedSet.has(row.topic_id)) {
            const existing = survivalMap.get(row.topic_id);
            survivalMap.set(row.topic_id, {
              topic_id: row.topic_id,
              title: row.title,
              status: "alive",
              reply_count: Math.max(
                existing?.reply_count ?? 0,
                row.reply_count
              ),
              last_reply_time: row.last_reply_time || existing?.last_reply_time,
              is_elite: Boolean(existing?.is_elite || row.is_elite),
              source: "list_scan",
            });
            continue;
          }

          const existing = candidateMap.get(row.topic_id);
          if (existing) {
            if (!existing.views_seen_in.includes(view)) {
              existing.views_seen_in.push(view);
            }
            existing.reply_count = Math.max(
              existing.reply_count,
              row.reply_count
            );
            existing.is_elite = existing.is_elite || row.is_elite;
            if (row.last_reply_time && !existing.last_reply_time) {
              existing.last_reply_time = row.last_reply_time;
            }
          } else {
            candidateMap.set(row.topic_id, {
              ...row,
              views_seen_in: [view],
            });
          }
        }

        if (!parsed.has_next_page || parsed.rows.length === 0) {
          break;
        }

        if (stopWhenCovered && maxArchivedNum > 0) {
          const allOlderOrEqual = parsed.rows.every(
            (r) => Number(r.topic_id) <= maxArchivedNum
          );
          if (allOlderOrEqual) {
            break;
          }
        }
      }

      return {};
    };

    const newRes = await scanView(
      "new",
      maxNewPages,
      (start) =>
        `https://www.douban.com/group/${groupId}/discussion?start=${start}&type=new`,
      true
    );
    if (newRes.blocked) {
      return {
        status: "BLOCKED_LOGIN_OR_CAPTCHA",
        scouted_at: formatIsoPlus08(),
        group_id: groupId,
        profile_dir: profileDir,
        headed,
        logged_in: loggedIn,
        blocked_reason: newRes.blocked.reason,
        blocked_url: newRes.blocked.url,
        baseline: { count: baseline.count, max_topic_id: baseline.max_topic_id },
        pages_scanned: pagesScanned,
        unarchived_candidates: [],
        archived_survival: [],
      };
    }

    const activeRes = await scanView(
      "active",
      maxActivePages,
      (start) =>
        `https://www.douban.com/group/${groupId}/discussion?start=${start}`,
      false
    );
    if (activeRes.blocked) {
      return {
        status: "BLOCKED_LOGIN_OR_CAPTCHA",
        scouted_at: formatIsoPlus08(),
        group_id: groupId,
        profile_dir: profileDir,
        headed,
        logged_in: loggedIn,
        blocked_reason: activeRes.blocked.reason,
        blocked_url: activeRes.blocked.url,
        baseline: { count: baseline.count, max_topic_id: baseline.max_topic_id },
        pages_scanned: pagesScanned,
        unarchived_candidates: [],
        archived_survival: [],
      };
    }

    const eliteRes = await scanView(
      "elite",
      maxElitePages,
      (start) =>
        `https://www.douban.com/group/${groupId}/discussion?type=elite&start=${start}`,
      false
    );
    if (eliteRes.blocked) {
      return {
        status: "BLOCKED_LOGIN_OR_CAPTCHA",
        scouted_at: formatIsoPlus08(),
        group_id: groupId,
        profile_dir: profileDir,
        headed,
        logged_in: loggedIn,
        blocked_reason: eliteRes.blocked.reason,
        blocked_url: eliteRes.blocked.url,
        baseline: { count: baseline.count, max_topic_id: baseline.max_topic_id },
        pages_scanned: pagesScanned,
        unarchived_candidates: [],
        archived_survival: [],
      };
    }

    // Optional polite direct survival checks for explicit IDs or latest archived ID if absent from lists
    const directCheckIds = new Set<string>(
      (options.checkArchivedIds ?? []).filter((id) => /^\d+$/.test(id))
    );
    if (
      checkLatestDirect &&
      baseline.max_topic_id &&
      !survivalMap.has(baseline.max_topic_id)
    ) {
      directCheckIds.add(baseline.max_topic_id);
    }

    for (const topicId of directCheckIds) {
      if (survivalMap.has(topicId)) {
        continue;
      }
      await sleepPolite(delayRangeMs);
      requestCount += 1;
      const url = `https://www.douban.com/group/topic/${topicId}/`;
      const { status, finalUrl, html } = await navigateAndRead(page, url);

      const cb = detectDoubanCircuitBreaker(status, finalUrl, html);
      if (cb.triggered) {
        return {
          status: "BLOCKED_LOGIN_OR_CAPTCHA",
          scouted_at: formatIsoPlus08(),
          group_id: groupId,
          profile_dir: profileDir,
          headed,
          logged_in: loggedIn,
          blocked_reason: cb.reason,
          blocked_url: finalUrl,
          baseline: { count: baseline.count, max_topic_id: baseline.max_topic_id },
          pages_scanned: pagesScanned,
          unarchived_candidates: [...candidateMap.values()],
          archived_survival: [...survivalMap.values()],
        };
      }

      const deleted = detectDeletedOrLockedTopic(status, html);
      if (deleted.unavailable) {
        survivalMap.set(topicId, {
          topic_id: topicId,
          status: "deleted_or_locked",
          source: "direct_check",
          detail: deleted.reason,
        });
      } else {
        survivalMap.set(topicId, {
          topic_id: topicId,
          status: "alive",
          source: "direct_check",
          detail: `HTTP ${status}`,
        });
      }
    }

    const candidates = [...candidateMap.values()].sort(
      (a, b) => Number(b.topic_id) - Number(a.topic_id)
    );
    const archivedSurvival = [...survivalMap.values()].sort(
      (a, b) => Number(b.topic_id) - Number(a.topic_id)
    );

    return {
      status: "OK",
      scouted_at: formatIsoPlus08(),
      group_id: groupId,
      profile_dir: profileDir,
      headed,
      logged_in: loggedIn,
      baseline: {
        count: baseline.count,
        max_topic_id: baseline.max_topic_id,
      },
      pages_scanned: pagesScanned,
      unarchived_candidates: candidates,
      archived_survival: archivedSurvival,
    };
  } finally {
    await context.close();
  }
}
