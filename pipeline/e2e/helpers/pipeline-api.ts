import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  CorpusFrontmatter,
  IngestResponse,
  ManifestIndex,
  MediaMap,
  RawDoubanTopicBundle,
} from "../../shared/types.js";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const PIPELINE_DIR = path.resolve(THIS_DIR, "../..");
export const REPO_ROOT_DIR = path.resolve(PIPELINE_DIR, "..");

export interface PipelinePaths {
  rootDir: string;
  rawDir: string;
  mediaDir: string;
  corpusDir: string;
  manifestDir: string;
  indexFile: string;
  mediaMapFile: string;
}

export interface SchemaLike<T> {
  parse(data: unknown): T;
  safeParse(
    data: unknown
  ): { success: true; data: T } | { success: false; error: unknown };
}

export interface CleanTopicResult {
  topicId: string;
  docCode: string;
  outputFile: string;
  archivedComments: number;
  bucketCounts: { popular: number; op: number; high_like: number };
  mediaHashes: string[];
}

export interface ValidationIssue {
  file: string;
  rule:
    | "frontmatter_schema"
    | "media_missing"
    | "media_hash_mismatch"
    | "privacy_leak"
    | "manifest_schema";
  message: string;
}

export interface ValidationResult {
  ok: boolean;
  checkedFiles: number;
  issues: ValidationIssue[];
}

export interface SharedPathsModule {
  resolvePipelinePaths(
    overrides?: Partial<PipelinePaths> & { rootDir?: string }
  ): PipelinePaths;
}

export interface SharedMediaKeyModule {
  normalizeMediaSourceKey(rawUrl: string): string;
}

export interface SharedSchemasModule {
  RawDoubanTopicBundleSchema: SchemaLike<RawDoubanTopicBundle>;
  CorpusFrontmatterSchema: SchemaLike<CorpusFrontmatter>;
  ManifestIndexSchema: SchemaLike<ManifestIndex>;
  MediaMapSchema: SchemaLike<MediaMap>;
  IngestResponseSchema: SchemaLike<IngestResponse>;
}

export interface CleanerModule {
  cleanTopicSnapshot(
    rawFilePath: string,
    paths?: Partial<PipelinePaths>
  ): Promise<CleanTopicResult>;
  cleanAllTopics(
    paths?: Partial<PipelinePaths>
  ): Promise<{ cleaned: CleanTopicResult[]; indexPath: string }>;
}

export interface ValidatorModule {
  validateCorpus(paths?: Partial<PipelinePaths>): Promise<ValidationResult>;
}

export interface ReceiverServerOptions {
  host?: string;
  port?: number;
  paths?: Partial<PipelinePaths>;
  cleanerFn?: CleanerModule["cleanTopicSnapshot"];
}

export interface ReceiverServerWrapper {
  server: http.Server;
  url?: string;
  port?: number;
  close?: () => Promise<void>;
}

export interface ReceiverServerModule {
  createReceiverServer(
    options?: ReceiverServerOptions
  ): http.Server | ReceiverServerWrapper | Promise<http.Server | ReceiverServerWrapper>;
}

export interface RunningReceiverServer {
  server: http.Server;
  host: string;
  port: number;
  url: string;
  close: () => Promise<void>;
}

async function importContractModule<T>(subpathWithoutExt: string): Promise<T> {
  const tsAbsPath = path.resolve(PIPELINE_DIR, `${subpathWithoutExt}.ts`);
  const jsAbsPath = path.resolve(PIPELINE_DIR, `${subpathWithoutExt}.js`);
  if (!fs.existsSync(tsAbsPath) && !fs.existsSync(jsAbsPath)) {
    throw new Error(
      `Pipeline module not found at ${tsAbsPath} (or ${jsAbsPath}). Ensure corresponding milestone has landed.`
    );
  }
  const relSpecifier: string = `../../${subpathWithoutExt}.js`;
  return (await import(relSpecifier)) as T;
}

export async function loadSharedPaths(): Promise<SharedPathsModule> {
  return importContractModule<SharedPathsModule>("shared/paths");
}

export async function loadSharedMediaKey(): Promise<SharedMediaKeyModule> {
  return importContractModule<SharedMediaKeyModule>("shared/media-key");
}

export async function loadSharedSchemas(): Promise<SharedSchemasModule> {
  return importContractModule<SharedSchemasModule>("shared/schemas");
}

export async function loadCleaner(): Promise<CleanerModule> {
  return importContractModule<CleanerModule>("cleaner/cleaner");
}

export async function loadValidator(): Promise<ValidatorModule> {
  return importContractModule<ValidatorModule>("cleaner/validator");
}

export async function loadReceiverServer(): Promise<ReceiverServerModule> {
  return importContractModule<ReceiverServerModule>("receiver/server");
}

function isHttpServer(value: unknown): value is http.Server {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as http.Server).listen === "function" &&
    typeof (value as http.Server).address === "function"
  );
}

export async function startTestReceiverServer(
  options: ReceiverServerOptions = {}
): Promise<RunningReceiverServer> {
  const mod = await loadReceiverServer();
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 0;
  const created = await mod.createReceiverServer({
    ...options,
    host,
    port: requestedPort,
  });

  let server: http.Server;
  let customClose: (() => Promise<void>) | undefined;

  if (isHttpServer(created)) {
    server = created;
  } else if (
    typeof created === "object" &&
    created !== null &&
    isHttpServer(created.server)
  ) {
    server = created.server;
    customClose = created.close;
  } else {
    throw new Error(
      "createReceiverServer() did not return an http.Server or { server: http.Server }"
    );
  }

  if (!server.listening) {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(requestedPort, host);
    });
  }

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Receiver server failed to bind to an IP/port address");
  }

  const boundHost = addr.address === "0.0.0.0" || addr.address === "::" ? "127.0.0.1" : addr.address;
  const url = `http://${boundHost}:${addr.port}`;

  return {
    server,
    host: boundHost,
    port: addr.port,
    url,
    close: async () => {
      if (customClose) {
        await customClose();
        return;
      }
      if (!server.listening) return;
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
