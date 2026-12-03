import { publishSite } from "./publish.js";

function parseArgs(argv: string[]): {
  dryRun: boolean;
  noPush: boolean;
  message?: string;
  mediaStageDir?: string;
} {
  let dryRun = false;
  let noPush = false;
  let message: string | undefined;
  let mediaStageDir: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--no-push") {
      noPush = true;
    } else if (arg === "-m" || arg === "--message") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error(`Missing value after ${arg}`);
      }
      message = next;
      i += 1;
    } else if (arg?.startsWith("--message=")) {
      message = arg.slice("--message=".length);
    } else if (arg === "--media-stage") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error(`Missing value after ${arg}`);
      }
      mediaStageDir = next;
      i += 1;
    } else if (arg?.startsWith("--media-stage=")) {
      mediaStageDir = arg.slice("--media-stage=".length);
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        [
          "Usage: pnpm publish:site [options]",
          "",
          "Options:",
          "  --dry-run               Validate & preview changes without copying, committing, or pushing",
          "  --no-push               Copy & commit locally without git push",
          "  -m, --message <msg>     Custom commit message for main repo",
          "  --media-stage <dir>     Override path to feiology-media-stage git repo",
        ].join("\n")
      );
      process.exit(0);
    } else if (arg && arg !== "--") {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return { dryRun, noPush, message, mediaStageDir };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const summary = await publishSite(args);

  if (summary.dryRun) {
    console.log(
      `[feiology:publish] Dry-run complete: ${summary.validatedFiles} corpus file(s) valid, ${summary.mediaFilesToSync.length} media file(s) pending, ${summary.siteChangedFiles.length} site file(s) modified.`
    );
  } else if (summary.sitePushed || summary.mediaPushed) {
    console.log(
      "[feiology:publish] Done! GitHub Pages will refresh https://feiology.github.io/ in ~1-2 minutes."
    );
  }
}

main().catch((err) => {
  console.error(
    `[feiology:publish] Error: ${err instanceof Error ? err.message : String(err)}`
  );
  process.exitCode = 1;
});
