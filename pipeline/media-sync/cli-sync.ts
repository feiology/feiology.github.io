import { DEFAULT_SYNC_CONCURRENCY, syncMediaToR2 } from "./r2-sync.js";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function printHelp(): void {
  console.log(`Usage: pnpm media:sync [options]

Incrementally sync local-media/ assets to Cloudflare R2 and update data/manifest/media-map.json.

Options:
  --dry-run           Preview pending files and byte volume without connecting to R2
  --force             Re-upload all registered assets even if synced_to_r2 is already true
  --concurrency=<n>   Max concurrent uploads (default: ${DEFAULT_SYNC_CONCURRENCY}, max: 16)
  -h, --help          Show this help message
`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let dryRun = false;
  let force = false;
  let concurrency = DEFAULT_SYNC_CONCURRENCY;

  for (const arg of args) {
    if (arg === "--help" || arg === "-h") {
      printHelp();
      return;
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--force") {
      force = true;
      continue;
    }
    if (arg.startsWith("--concurrency=")) {
      const parsed = Number.parseInt(arg.slice("--concurrency=".length), 10);
      if (Number.isFinite(parsed) && parsed >= 1) {
        concurrency = parsed;
      }
      continue;
    }
  }

  const result = await syncMediaToR2({ dryRun, force, concurrency });

  if (result.dryRun) {
    console.log(
      `[feiology:media:sync] DRY RUN — total=${result.totalAssets}, pending=${result.pendingCount} (${formatBytes(result.totalPendingBytes)}), already_synced=${result.alreadySynced}, missing_local=${result.missingLocal}`
    );
  } else {
    console.log(
      `[feiology:media:sync] Done — uploaded=${result.uploaded} (${formatBytes(result.uploadedBytes)}), skipped_existing=${result.skippedExisting}, already_synced=${result.alreadySynced}, failed=${result.failed}, manifest_updated=${result.manifestUpdated}`
    );
  }

  if (result.failures.length > 0) {
    for (const f of result.failures) {
      console.error(`  ✗ ${f.filename}: ${f.error}`);
    }
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(
    `[feiology:media:sync] Failed: ${err instanceof Error ? err.message : String(err)}`
  );
  process.exit(1);
});
