import type { Page } from "playwright-core";
import {
  formatIsoPlus08,
  ingestBundleDirect,
  type DirectIngestResult,
} from "../ingest/ingest-bundle.js";
import type { CorpusCategory } from "../shared/types.js";
import {
  DEFAULT_HIGH_LIKE_THRESHOLD,
  DEFAULT_MAX_TOPICS_PER_RUN,
  detectDeletedOrLockedTopic,
  detectDoubanCircuitBreaker,
  extractNextPaginatorUrl,
  mergeCommentsFromExtraPage,
  parseTopicDocument,
  type CaptureTarget,
} from "./parser.js";
import {
  DEFAULT_GROUP_ID,
  DEFAULT_POLITE_DELAY_MS,
  hasDoubanAuthCookie,
  launchDoubanContext,
  sleepPolite,
} from "./profile.js";

export interface CaptureTopicOutcome {
  topic_id: string;
  category: CorpusCategory;
  status: "ok" | "dry_run" | "deleted_or_locked" | "blocked" | "error";
  doc_code?: string;
  title?: string;
  output_file?: string;
  media?: {
    total: number;
    downloaded: number;
    deduplicated: number;
    failed: number;
  };
  comments?: {
    popular: number;
    op: number;
    high_like: number;
  };
  reason?: string;
}

export interface CaptureBatchResult {
  status: "OK" | "BLOCKED_LOGIN_OR_CAPTCHA" | "PARTIAL_ERROR";
  captured_at: string;
  profile_dir: string;
  headed: boolean;
  dry_run: boolean;
  blocked_reason?: string;
  blocked_url?: string;
  summary: {
    requested: number;
    ok: number;
    deleted_or_locked: number;
    failed: number;
    downloaded: number;
    deduplicated: number;
    media_failed: number;
  };
  results: CaptureTopicOutcome[];
}

export interface CaptureOptions {
  groupId?: string;
  headed?: boolean;
  profileDir?: string;
  executablePath?: string;
  delayRangeMs?: [number, number];
  highLikeThreshold?: number;
  maxOpPages?: number;
  maxCommentPages?: number;
  maxTopics?: number;
  dryRun?: boolean;
  requireLogin?: boolean;
}

async function navigateTopicPage(
  page: Page,
  url: string
): Promise<{ status: number; finalUrl: string; html: string }> {
  const response = await page.goto(url, {
    waitUntil: "domcontentloaded",
    timeout: 30_000,
  });
  await page.waitForSelector("#content, #link-report", { timeout: 4_000 }).catch(() => {});
  await page.waitForTimeout(450);
  const status = response?.status() ?? 0;
  const finalUrl = page.url();
  const html = await page.content();
  return { status, finalUrl, html };
}

export async function captureDoubanTopics(
  targets: CaptureTarget[],
  options: CaptureOptions = {}
): Promise<CaptureBatchResult> {
  const maxTopics = options.maxTopics ?? DEFAULT_MAX_TOPICS_PER_RUN;
  if (targets.length === 0) {
    throw new Error("No capture targets provided.");
  }
  if (targets.length > maxTopics) {
    throw new Error(
      `Refusing to capture ${targets.length} topics in one run (SOP cap is ${maxTopics}).`
    );
  }

  const groupId = options.groupId ?? DEFAULT_GROUP_ID;
  const delayRangeMs = options.delayRangeMs ?? DEFAULT_POLITE_DELAY_MS;
  const highLikeThreshold =
    options.highLikeThreshold ?? DEFAULT_HIGH_LIKE_THRESHOLD;
  const maxOpPages = options.maxOpPages ?? 3;
  const maxCommentPages = options.maxCommentPages ?? 2;
  const dryRun = options.dryRun ?? false;
  const requireLogin = options.requireLogin ?? true;

  const { context, profileDir, headed } = await launchDoubanContext({
    headed: options.headed,
    profileDir: options.profileDir,
    executablePath: options.executablePath,
  });

  const results: CaptureTopicOutcome[] = [];
  let blockedReason: string | undefined;
  let blockedUrl: string | undefined;
  let requestCount = 0;

  let okCount = 0;
  let deletedCount = 0;
  let failCount = 0;
  let totalDownloaded = 0;
  let totalDeduplicated = 0;
  let totalMediaFailed = 0;

  try {
    const page = context.pages()[0] ?? (await context.newPage());

    if (requireLogin) {
      const cookieState = await hasDoubanAuthCookie(context);
      if (!cookieState.loggedIn) {
        blockedReason =
          "Douban session is not logged in (missing dbcl2 auth cookie). Run `pnpm douban:login` once to sign in.";
        blockedUrl = `https://www.douban.com/group/${groupId}/`;
        return {
          status: "BLOCKED_LOGIN_OR_CAPTCHA",
          captured_at: formatIsoPlus08(),
          profile_dir: profileDir,
          headed,
          dry_run: dryRun,
          blocked_reason: blockedReason,
          blocked_url: blockedUrl,
          summary: {
            requested: targets.length,
            ok: 0,
            deleted_or_locked: 0,
            failed: 0,
            downloaded: 0,
            deduplicated: 0,
            media_failed: 0,
          },
          results: [],
        };
      }
    }

    for (const target of targets) {
      if (requestCount > 0) {
        await sleepPolite(delayRangeMs);
      }
      requestCount += 1;

      const topicUrl = `https://www.douban.com/group/topic/${target.topic_id}/`;

      try {
        const { status, finalUrl, html } = await navigateTopicPage(
          page,
          topicUrl
        );

        const cb = detectDoubanCircuitBreaker(status, finalUrl, html);
        if (cb.triggered) {
          blockedReason = cb.reason;
          blockedUrl = finalUrl;
          results.push({
            topic_id: target.topic_id,
            category: target.category,
            status: "blocked",
            reason: cb.reason,
          });
          break;
        }

        const deleted = detectDeletedOrLockedTopic(status, html);
        if (deleted.unavailable) {
          deletedCount += 1;
          results.push({
            topic_id: target.topic_id,
            category: target.category,
            status: "deleted_or_locked",
            reason: deleted.reason,
          });
          continue;
        }

        const parsed = parseTopicDocument(html, finalUrl, {
          categoryHint: target.category,
          highLikeThreshold,
          fallbackGroupId: groupId,
        });

        const existingCids = new Set<string>([
          ...parsed.bundle.comments.popular.map((c) => c.cid),
          ...parsed.bundle.comments.op_replies.map((c) => c.cid),
          ...parsed.bundle.comments.high_like.map((c) => c.cid),
        ]);

        // Fetch ?author=1 OP replies politely (up to maxOpPages)
        let opUrl: string | null = `https://www.douban.com/group/topic/${target.topic_id}/?author=1`;
        const visitedOpUrls = new Set<string>();
        let hitBlockDuringPagination = false;

        for (let opPage = 1; opPage <= maxOpPages && opUrl; opPage += 1) {
          if (visitedOpUrls.has(opUrl)) {
            break;
          }
          visitedOpUrls.add(opUrl);

          await sleepPolite(delayRangeMs);
          requestCount += 1;

          const opRes = await navigateTopicPage(page, opUrl);
          const opCb = detectDoubanCircuitBreaker(
            opRes.status,
            opRes.finalUrl,
            opRes.html
          );
          if (opCb.triggered) {
            blockedReason = opCb.reason;
            blockedUrl = opRes.finalUrl;
            hitBlockDuringPagination = true;
            break;
          }

          const extraOp = mergeCommentsFromExtraPage(
            opRes.html,
            opRes.finalUrl,
            "op",
            parsed.bundle.topic.author.id,
            parsed.registry,
            existingCids,
            highLikeThreshold
          );
          parsed.bundle.comments.op_replies.push(...extraOp);

          opUrl = extractNextPaginatorUrl(opRes.html, opRes.finalUrl);
        }

        if (hitBlockDuringPagination) {
          results.push({
            topic_id: target.topic_id,
            category: target.category,
            status: "blocked",
            reason: blockedReason,
          });
          break;
        }

        // If the topic has multiple comment pages, scan page 2..maxCommentPages for image/high-like replies
        if (parsed.hasNextCommentPage && maxCommentPages > 1) {
          let commentNextUrl = extractNextPaginatorUrl(html, finalUrl);
          const visitedCommentUrls = new Set<string>([finalUrl]);

          for (
            let cPage = 2;
            cPage <= maxCommentPages && commentNextUrl;
            cPage += 1
          ) {
            if (visitedCommentUrls.has(commentNextUrl)) {
              break;
            }
            visitedCommentUrls.add(commentNextUrl);

            await sleepPolite(delayRangeMs);
            requestCount += 1;

            const cRes = await navigateTopicPage(page, commentNextUrl);
            const cCb = detectDoubanCircuitBreaker(
              cRes.status,
              cRes.finalUrl,
              cRes.html
            );
            if (cCb.triggered) {
              blockedReason = cCb.reason;
              blockedUrl = cRes.finalUrl;
              hitBlockDuringPagination = true;
              break;
            }

            const extraComments = mergeCommentsFromExtraPage(
              cRes.html,
              cRes.finalUrl,
              "high_like",
              parsed.bundle.topic.author.id,
              parsed.registry,
              existingCids,
              highLikeThreshold
            );
            parsed.bundle.comments.high_like.push(...extraComments);

            commentNextUrl = extractNextPaginatorUrl(cRes.html, cRes.finalUrl);
          }
        }

        if (hitBlockDuringPagination) {
          results.push({
            topic_id: target.topic_id,
            category: target.category,
            status: "blocked",
            reason: blockedReason,
          });
          break;
        }

        // Refresh media_candidates reference (registry mutates in place, explicit assignment keeps clarity)
        parsed.bundle.media_candidates = parsed.registry.candidates;

        if (dryRun) {
          okCount += 1;
          results.push({
            topic_id: target.topic_id,
            category: target.category,
            status: "dry_run",
            doc_code: `DOC-DB-${target.topic_id}`,
            title: parsed.bundle.topic.title,
            media: {
              total: parsed.bundle.media_candidates.length,
              downloaded: 0,
              deduplicated: 0,
              failed: 0,
            },
            comments: {
              popular: parsed.bundle.comments.popular.length,
              op: parsed.bundle.comments.op_replies.length,
              high_like: parsed.bundle.comments.high_like.length,
            },
          });
          continue;
        }

        const ingested: DirectIngestResult = await ingestBundleDirect(
          parsed.bundle
        );
        okCount += 1;
        totalDownloaded += ingested.media.downloaded;
        totalDeduplicated += ingested.media.deduplicated;
        totalMediaFailed += ingested.media.failed;

        results.push({
          topic_id: ingested.topic_id,
          category: ingested.category,
          status: "ok",
          doc_code: ingested.doc_code,
          title: ingested.title,
          output_file: ingested.output_file,
          media: ingested.media,
          comments: ingested.comments,
        });
      } catch (err) {
        failCount += 1;
        const msg = err instanceof Error ? err.message : String(err);
        results.push({
          topic_id: target.topic_id,
          category: target.category,
          status: "error",
          reason: msg,
        });
      }
    }
  } finally {
    await context.close();
  }

  const finalStatus: CaptureBatchResult["status"] = blockedReason
    ? "BLOCKED_LOGIN_OR_CAPTCHA"
    : failCount > 0
      ? "PARTIAL_ERROR"
      : "OK";

  return {
    status: finalStatus,
    captured_at: formatIsoPlus08(),
    profile_dir: profileDir,
    headed,
    dry_run: dryRun,
    ...(blockedReason ? { blocked_reason: blockedReason } : {}),
    ...(blockedUrl ? { blocked_url: blockedUrl } : {}),
    summary: {
      requested: targets.length,
      ok: okCount,
      deleted_or_locked: deletedCount,
      failed: failCount,
      downloaded: totalDownloaded,
      deduplicated: totalDeduplicated,
      media_failed: totalMediaFailed,
    },
    results,
  };
}
