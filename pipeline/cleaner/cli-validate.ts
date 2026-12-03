import { resolvePipelinePaths } from "../shared/paths.js";
import { validateCorpus } from "./validator.js";

async function main(): Promise<void> {
  const paths = resolvePipelinePaths();
  const result = await validateCorpus(paths);

  if (result.ok) {
    console.log(
      `[feiology:validate] Passed (${result.checkedFiles} corpus file(s) checked).`
    );
    return;
  }

  console.error(
    `[feiology:validate] Failed with ${result.issues.length} issue(s) across ${result.checkedFiles} corpus file(s):`
  );
  for (const issue of result.issues) {
    console.error(`  - [${issue.rule}] ${issue.file}: ${issue.message}`);
  }
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(
    `[feiology:validate] Unexpected error: ${err instanceof Error ? err.message : String(err)}`
  );
  process.exitCode = 1;
});
