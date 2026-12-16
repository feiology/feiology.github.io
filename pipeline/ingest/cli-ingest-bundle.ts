import fs from "node:fs";
import path from "node:path";
import {
  ingestBundleDirect,
  isNormalizedBundle,
  listArchivedTopicIds,
  mergeBrowserCaptures,
  normalizeBrowserCaptureToBundle,
  parseCategoryHint,
  unwrapCapturePayload,
  type BrowserCaptureTopic,
} from "./ingest-bundle.js";
import type { CorpusCategory, RawDoubanTopicBundle } from "../shared/types.js";

function splitFileAndCategory(arg: string): {
  filePath: string;
  category: CorpusCategory;
} {
  const match = arg.match(/^(.*):(evidence|discourse|show_clip|pr_watch|uncategorized)$/);
  if (match?.[1] && match[2]) {
    return {
      filePath: match[1],
      category: parseCategoryHint(match[2]),
    };
  }
  return { filePath: arg, category: "evidence" };
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  if (rawArgs.length === 0 || rawArgs.includes("--help") || rawArgs.includes("-h")) {
    console.log(
      [
        "Usage:",
        "  pnpm ingest:bundle --list-archived",
        "  pnpm ingest:bundle [--dry-run] <capture.json>[:category] [...]",
        "",
        "Features:",
        "  - Runs in-process (no HTTP receiver daemon needed).",
        "  - Auto-merges multiple capture slices sharing the same topic_id.",
        "  - Accepts browser_sandbox wrapper JSON, douban_topic_capture JSON, or RawDoubanTopicBundle JSON.",
      ].join("\n")
    );
    process.exit(0);
  }

  if (rawArgs.includes("--list-archived")) {
    const baseline = listArchivedTopicIds();
    console.log(JSON.stringify(baseline));
    return;
  }

  const dryRun = rawArgs.includes("--dry-run");
  const fileArgs = rawArgs.filter((a) => !a.startsWith("--"));
  if (fileArgs.length === 0) {
    console.error("[feiology:ingest] No capture files provided.");
    process.exit(1);
  }

  const normalizedReady: RawDoubanTopicBundle[] = [];
  const groupedSlices = new Map<
    string,
    { category: CorpusCategory; slices: BrowserCaptureTopic[] }
  >();

  for (const arg of fileArgs) {
    const { filePath, category } = splitFileAndCategory(arg);
    const resolved = path.resolve(filePath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Capture file not found: ${resolved}`);
    }
    const parsed = JSON.parse(fs.readFileSync(resolved, "utf8")) as unknown;
    const payload = unwrapCapturePayload(parsed);

    if (isNormalizedBundle(payload)) {
      normalizedReady.push({
        ...payload,
        topic: {
          ...payload.topic,
          category_hint: category || payload.topic.category_hint || "evidence",
        },
      });
      continue;
    }

    const capture = payload as BrowserCaptureTopic;
    if (capture.status && capture.status !== "ok") {
      console.log(
        `SKIP ${path.basename(resolved)} (topic=${capture.topic_id}, status=${capture.status})`
      );
      continue;
    }
    const tid = String(capture.topic_id ?? "").trim();
    if (!/^\d+$/.test(tid)) {
      throw new Error(`Invalid topic_id in ${resolved}`);
    }
    const existing = groupedSlices.get(tid);
    if (existing) {
      existing.slices.push(capture);
    } else {
      groupedSlices.set(tid, { category, slices: [capture] });
    }
  }

  const bundles: RawDoubanTopicBundle[] = [...normalizedReady];
  for (const [, entry] of groupedSlices) {
    const merged = mergeBrowserCaptures(entry.slices);
    bundles.push(normalizeBrowserCaptureToBundle(merged, entry.category));
  }

  if (dryRun) {
    for (const bundle of bundles) {
      const commentCount =
        bundle.comments.popular.length +
        bundle.comments.op_replies.length +
        bundle.comments.high_like.length;
      console.log(
        `DRY  DOC-DB-${bundle.topic.id} [${bundle.topic.category_hint}] | comments=${commentCount} media=${bundle.media_candidates.length} | ${bundle.topic.title}`
      );
    }
    console.log(`\nDRY_RUN SUMMARY: topics=${bundles.length}`);
    return;
  }

  let okCount = 0;
  let failCount = 0;
  let totalDownloaded = 0;
  let totalDeduplicated = 0;
  let totalFailed = 0;

  for (const bundle of bundles) {
    try {
      const res = await ingestBundleDirect(bundle);
      okCount += 1;
      totalDownloaded += res.media.downloaded;
      totalDeduplicated += res.media.deduplicated;
      totalFailed += res.media.failed;
      console.log(
        `OK   ${res.doc_code} [${res.category}] | media=${JSON.stringify(res.media)} | ${res.title}`
      );
    } catch (err) {
      failCount += 1;
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`FAIL ${bundle.topic.id}: ${msg}`);
    }
  }

  console.log(
    `\nSUMMARY: ok=${okCount} fail=${failCount} downloaded=${totalDownloaded} deduplicated=${totalDeduplicated} media_failed=${totalFailed}`
  );
  if (failCount > 0) {
    process.exit(2);
  }
}

main().catch((err) => {
  console.error("[feiology:ingest] Fatal error:", err);
  process.exit(1);
});
