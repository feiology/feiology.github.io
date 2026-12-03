import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RawDoubanTopicBundle } from "../shared/types.js";
import { createRawBundleFixture } from "./helpers/bundle-fixture.js";
import {
  PIPELINE_DIR,
  loadSharedSchemas,
  startTestReceiverServer,
  type RunningReceiverServer,
} from "./helpers/pipeline-api.js";
import { createTempWorkspace, type TempWorkspace } from "./helpers/temp-workspace.js";

const activeWorkspaces: TempWorkspace[] = [];
const activeServers: RunningReceiverServer[] = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    await activeServers.pop()?.close();
  }
  while (activeWorkspaces.length > 0) {
    await activeWorkspaces.pop()?.cleanup();
  }
});

async function setupServer(): Promise<{
  ws: TempWorkspace;
  srv: RunningReceiverServer;
}> {
  const ws = createTempWorkspace();
  activeWorkspaces.push(ws);
  const srv = await startTestReceiverServer({ paths: ws.paths });
  activeServers.push(srv);
  return { ws, srv };
}

async function getAvailablePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      if (!addr || typeof addr === "string") {
        s.close(() => reject(new Error("Could not allocate ephemeral port")));
        return;
      }
      const p = addr.port;
      s.close((err) => (err ? reject(err) : resolve(p)));
    });
  });
}

describe("E4 — Receiver HTTP Server, CORS, .env/Config, /health & Zod/Raw Persistence", () => {
  // Tier 1: T1-E4-01..05
  it("T1-E4-01: GET /health returns 200 OK with expected service JSON", async () => {
    const { srv } = await setupServer();
    const res = await fetch(`${srv.url}/health`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    const json = (await res.json()) as Record<string, unknown>;
    expect(json).toEqual({
      ok: true,
      service: "feiology-receiver",
      version: "0.1.0",
    });
  });

  it("T1-E4-02: OPTIONS and POST enforce strict CORS Allow-Origin https://www.douban.com and Vary: Origin", async () => {
    const { srv } = await setupServer();

    const optRes = await fetch(`${srv.url}/api/ingest/douban`, {
      method: "OPTIONS",
      headers: {
        Origin: "https://www.douban.com",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "Content-Type",
      },
    });
    expect(optRes.status).toBeLessThan(400);
    expect(optRes.headers.get("access-control-allow-origin")).toBe(
      "https://www.douban.com"
    );
    expect(optRes.headers.get("vary")).toMatch(/Origin/i);
    expect(optRes.headers.get("access-control-allow-methods")).toContain("POST");
    expect(optRes.headers.get("access-control-allow-headers")?.toLowerCase()).toContain(
      "content-type"
    );

    const postRes = await fetch(`${srv.url}/api/ingest/douban`, {
      method: "POST",
      headers: {
        Origin: "https://www.douban.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(createRawBundleFixture()),
    });
    expect(postRes.status).toBe(200);
    expect(postRes.headers.get("access-control-allow-origin")).toBe(
      "https://www.douban.com"
    );
  });

  it(
    "T1-E4-03: respects .env RECEIVER_HOST & RECEIVER_PORT configuration on receiver entrypoint",
    async () => {
      const ws = createTempWorkspace();
      activeWorkspaces.push(ws);
      const port = await getAvailablePort();

      const envFile = path.join(ws.rootDir, ".env");
      fs.writeFileSync(
        envFile,
        `RECEIVER_HOST=127.0.0.1\nRECEIVER_PORT=${port}\n`,
        "utf8"
      );

      const entryTs = path.join(PIPELINE_DIR, "receiver", "index.ts");
      const tsxBin = path.join(PIPELINE_DIR, "node_modules", ".bin", "tsx");
      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        FEIOLOGY_ROOT_DIR: ws.rootDir,
      };
      delete childEnv.RECEIVER_HOST;
      delete childEnv.RECEIVER_PORT;
      const child = spawn(tsxBin, [entryTs], {
        cwd: ws.rootDir,
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const childState: {
        stdout: string;
        stderr: string;
        spawnError: Error | null;
        exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null;
        closed: boolean;
      } = {
        stdout: "",
        stderr: "",
        spawnError: null,
        exitInfo: null,
        closed: false,
      };

      child.stdout?.on("data", (chunk: Buffer | string) => {
        childState.stdout += chunk.toString();
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        childState.stderr += chunk.toString();
      });
      child.once("error", (err) => {
        childState.spawnError = err;
      });
      child.once("exit", (code, signal) => {
        childState.exitInfo = { code, signal };
      });
      child.once("close", () => {
        childState.closed = true;
      });

      try {
        let healthy = false;
        const deadline = Date.now() + 8000;
        while (Date.now() < deadline) {
          if (childState.spawnError) {
            throw new Error(
              `Receiver subprocess failed to spawn (${entryTs}): ${childState.spawnError.message}\nstderr: ${childState.stderr}\nstdout: ${childState.stdout}`
            );
          }
          if (childState.exitInfo) {
            throw new Error(
              `Receiver subprocess exited early (code=${String(
                childState.exitInfo.code
              )}, signal=${String(childState.exitInfo.signal)}) for ${entryTs}.\nstderr: ${
                childState.stderr
              }\nstdout: ${childState.stdout}`
            );
          }
          try {
            const r = await fetch(`http://127.0.0.1:${port}/health`);
            if (r.status === 200) {
              const body = (await r.json()) as { ok?: boolean };
              if (body.ok === true) {
                healthy = true;
                break;
              }
            }
          } catch {
            // Server still starting
          }
          await new Promise((r) => setTimeout(r, 80));
        }
        if (!healthy) {
          throw new Error(
            `Receiver did not become healthy on 127.0.0.1:${port} within 8000ms.\nstderr: ${childState.stderr}\nstdout: ${childState.stdout}`
          );
        }
        expect(healthy).toBe(true);
      } finally {
        if (
          !childState.closed &&
          childState.exitInfo === null &&
          childState.spawnError === null
        ) {
          child.kill("SIGTERM");
          await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              child.kill("SIGKILL");
              resolve();
            }, 2000);
            child.once("close", () => {
              clearTimeout(timer);
              resolve();
            });
          });
        }
      }
    },
    15_000
  );

  it("T1-E4-04: valid POST persists verbatim RawDoubanTopicBundle to raw/douban/<topic_id>/<YYYYMMDD-HHmmss>.raw.json", async () => {
    const { ws, srv } = await setupServer();
    const bundle = createRawBundleFixture({
      topic: {
        ...createRawBundleFixture().topic,
        id: "507464478",
        title: "原样落盘检验帖",
      },
    });

    const res = await fetch(`${srv.url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bundle),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as unknown;

    const { IngestResponseSchema } = await loadSharedSchemas();
    expect(IngestResponseSchema.safeParse(json).success).toBe(true);

    const topicRawDir = path.join(ws.paths.rawDir, "507464478");
    expect(fs.existsSync(topicRawDir)).toBe(true);
    const files = fs.readdirSync(topicRawDir);
    expect(files.length).toBe(1);
    expect(files[0]).toMatch(/^\d{8}-\d{6}\.raw\.json$/);

    const saved = JSON.parse(
      fs.readFileSync(path.join(topicRawDir, files[0]!), "utf8")
    ) as RawDoubanTopicBundle;
    expect(saved).toEqual(bundle);
  });

  it("T1-E4-05: rejects invalid RawDoubanTopicBundle with 400 and writes nothing to raw/", async () => {
    const { ws, srv } = await setupServer();
    const invalidPayload = {
      schema_version: "1.0",
      platform: "douban",
      // missing captured_at, group, topic, comments, media_candidates
    };

    const res = await fetch(`${srv.url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(invalidPayload),
    });
    expect(res.status).toBe(400);
    const json = (await res.json()) as { ok: boolean; error?: string };
    expect(json.ok).toBe(false);
    expect(typeof json.error).toBe("string");
    expect(fs.readdirSync(ws.paths.rawDir)).toEqual([]);
  });

  // Tier 2: T2-E4-01..05
  it("T2-E4-01: never reflects untrusted Origin or emits Access-Control-Allow-Origin: *", async () => {
    const { srv } = await setupServer();

    const res = await fetch(`${srv.url}/health`, {
      headers: { Origin: "https://evil.com" },
    });
    const allowOrigin = res.headers.get("access-control-allow-origin");
    expect(allowOrigin).not.toBe("*");
    expect(allowOrigin).not.toBe("https://evil.com");
    if (allowOrigin !== null) {
      expect(allowOrigin).toBe("https://www.douban.com");
    }
  });

  it("T2-E4-02: rejects request payload exceeding 20MB with HTTP 413", async () => {
    const { srv } = await setupServer();
    const oversizedText = "x".repeat(21 * 1024 * 1024);
    const body = JSON.stringify({
      ...createRawBundleFixture(),
      extra_padding: oversizedText,
    });

    const res = await fetch(`${srv.url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    expect(res.status).toBe(413);
    const json = (await res.json()) as { ok: boolean; error?: string };
    expect(json.ok).toBe(false);
  });

  it("T2-E4-03: blocks path traversal in topic.id and group.id with HTTP 400 and zero filesystem writes", async () => {
    const { ws, srv } = await setupServer();

    const badTopic = createRawBundleFixture();
    badTopic.topic.id = "../../etc/passwd";
    const r1 = await fetch(`${srv.url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(badTopic),
    });
    expect(r1.status).toBe(400);

    const badGroup = createRawBundleFixture();
    badGroup.group.id = "../hack";
    const r2 = await fetch(`${srv.url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(badGroup),
    });
    expect(r2.status).toBe(400);
    expect(fs.readdirSync(ws.paths.rawDir)).toEqual([]);
  });

  it("T2-E4-04: handles malformed JSON and unsupported HTTP methods/routes cleanly", async () => {
    const { srv } = await setupServer();

    const badJson = await fetch(`${srv.url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{not valid json",
    });
    expect(badJson.status).toBe(400);
    expect(((await badJson.json()) as { ok: boolean }).ok).toBe(false);

    const wrongMethod = await fetch(`${srv.url}/api/ingest/douban`, {
      method: "DELETE",
    });
    expect([404, 405]).toContain(wrongMethod.status);

    const unknownRoute = await fetch(`${srv.url}/does/not/exist`);
    expect(unknownRoute.status).toBe(404);
  });

  it("T2-E4-05: rejects unsupported schema_version or platform via Zod with HTTP 400", async () => {
    const { ws, srv } = await setupServer();

    const badVersion = { ...createRawBundleFixture(), schema_version: "2.0" };
    const r1 = await fetch(`${srv.url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(badVersion),
    });
    expect(r1.status).toBe(400);

    const badPlatform = { ...createRawBundleFixture(), platform: "weibo" };
    const r2 = await fetch(`${srv.url}/api/ingest/douban`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(badPlatform),
    });
    expect(r2.status).toBe(400);
    expect(fs.readdirSync(ws.paths.rawDir)).toEqual([]);
  });
});
