import { resolvePipelinePaths } from "../shared/paths.js";
import {
  buildTriageReport,
  formatTriageReport,
  type TriageSortKey,
} from "./triage.js";

function parseArgs(argv: string[]): {
  limit: number;
  sort: TriageSortKey;
  json: boolean;
} {
  let limit = 20;
  let sort: TriageSortKey = "likes";
  let json = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") {
      json = true;
    } else if (arg === "--limit") {
      const nextVal = argv[i + 1];
      if (nextVal !== undefined) {
        const parsed = Number.parseInt(nextVal, 10);
        if (Number.isFinite(parsed) && parsed > 0) {
          limit = parsed;
        }
        i++;
      }
    } else if (arg === "--sort") {
      const val = argv[i + 1];
      if (val !== undefined) {
        if (
          val === "likes" ||
          val === "media" ||
          val === "published" ||
          val === "archived"
        ) {
          sort = val;
        }
        i++;
      }
    }
  }

  return { limit, sort, json };
}

function main(): void {
  const { limit, sort, json } = parseArgs(process.argv.slice(2));
  const paths = resolvePipelinePaths();
  const report = buildTriageReport(paths, { sort });

  if (json) {
    console.log(
      JSON.stringify(
        {
          ...report,
          unassignedDocs: report.unassignedDocs.slice(0, limit),
        },
        null,
        2
      )
    );
    return;
  }

  console.log(formatTriageReport(report, limit));
}

try {
  main();
} catch (err) {
  console.error(
    `[feiology:triage] Unexpected error: ${err instanceof Error ? err.message : String(err)}`
  );
  process.exitCode = 1;
}
