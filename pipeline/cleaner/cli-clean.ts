import { resolvePipelinePaths } from "../shared/paths.js";
import { cleanAllTopics } from "./cleaner.js";

async function main(): Promise<void> {
  const paths = resolvePipelinePaths();
  const { cleaned, indexPath } = await cleanAllTopics(paths);

  if (cleaned.length === 0) {
    console.log(
      `[feiology:clean] No raw Douban topic snapshots found in ${paths.rawDir}. Nothing to clean.`
    );
    return;
  }

  console.log(
    `[feiology:clean] Cleaned ${cleaned.length} topic(s). Index: ${indexPath}`
  );
  for (const item of cleaned) {
    console.log(
      `  - ${item.docCode} -> ${item.outputFile} (${item.archivedComments} comments, ${item.mediaHashes.length} media)`
    );
  }
}

main().catch((err) => {
  console.error(
    `[feiology:clean] Failed: ${err instanceof Error ? err.message : String(err)}`
  );
  process.exitCode = 1;
});
