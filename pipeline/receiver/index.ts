import { resolvePipelinePaths } from "../shared/paths.js";
import { loadReceiverConfig } from "./config.js";
import { createReceiverServer } from "./server.js";

function main(): void {
  const config = loadReceiverConfig();
  const paths = resolvePipelinePaths();
  const server = createReceiverServer({
    host: config.host,
    port: config.port,
    paths,
  });

  server.on("error", (err) => {
    console.error("[feiology:receiver] Server error:", err);
    process.exitCode = 1;
  });

  server.listen(config.port, config.host, () => {
    console.log(
      `[feiology:receiver] Listening on http://${config.host}:${config.port} (root: ${paths.rootDir})`
    );
  });

  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(`[feiology:receiver] Received ${signal}, shutting down...`);

    const forceTimer = setTimeout(() => {
      process.exit(0);
    }, 3000);
    forceTimer.unref();

    server.closeIdleConnections?.();
    server.close(() => {
      clearTimeout(forceTimer);
      process.exit(0);
    });
  };

  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}

main();
