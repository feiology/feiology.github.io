import http from "node:http";

export interface RecordedImageRequest {
  pathname: string;
  query: string;
  fullPath: string;
  method: string;
  referer?: string;
  userAgent?: string;
  timestamp: number;
}

export interface MockImageRoute {
  status?: number;
  contentType?: string;
  body?: Buffer;
  delayMs?: number;
  requireReferer?: string;
}

export class MockImageServer {
  private server: http.Server | null = null;
  private routes = new Map<string, MockImageRoute>();
  private inFlight = 0;
  public maxInFlight = 0;
  public requests: RecordedImageRequest[] = [];
  public port = 0;
  public baseUrl = "";

  setRoute(pathname: string, route: MockImageRoute): void {
    this.routes.set(pathname, route);
  }

  clearRoutes(): void {
    this.routes.clear();
  }

  resetStats(): void {
    this.inFlight = 0;
    this.maxInFlight = 0;
    this.requests = [];
  }

  urlFor(pathname: string, queryParams?: Record<string, string>): string {
    if (!this.baseUrl) {
      throw new Error("MockImageServer is not started yet");
    }
    const url = new URL(pathname, this.baseUrl);
    if (queryParams) {
      for (const [k, v] of Object.entries(queryParams)) {
        url.searchParams.set(k, v);
      }
    }
    return url.toString();
  }

  async start(): Promise<string> {
    if (this.server) return this.baseUrl;

    this.server = http.createServer(async (req, res) => {
      this.inFlight += 1;
      if (this.inFlight > this.maxInFlight) {
        this.maxInFlight = this.inFlight;
      }

      try {
        const rawUrl = req.url ?? "/";
        const parsed = new URL(rawUrl, "http://127.0.0.1");
        const refererHeader = req.headers.referer;
        const uaHeader = req.headers["user-agent"];

        this.requests.push({
          pathname: parsed.pathname,
          query: parsed.search,
          fullPath: rawUrl,
          method: req.method ?? "GET",
          referer: Array.isArray(refererHeader) ? refererHeader[0] : refererHeader,
          userAgent: Array.isArray(uaHeader) ? uaHeader[0] : uaHeader,
          timestamp: Date.now(),
        });

        const route = this.routes.get(parsed.pathname);
        if (!route) {
          res.statusCode = 404;
          res.end("Not Found");
          return;
        }

        if (route.delayMs && route.delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, route.delayMs));
        }

        if (route.requireReferer) {
          const gotRef = Array.isArray(refererHeader)
            ? refererHeader[0]
            : refererHeader;
          if (!gotRef || !gotRef.startsWith(route.requireReferer)) {
            res.statusCode = 403;
            res.setHeader("Content-Type", "text/plain");
            res.end("Forbidden: missing Referer");
            return;
          }
        }

        const status = route.status ?? 200;
        res.statusCode = status;
        if (route.contentType) {
          res.setHeader("Content-Type", route.contentType);
        }
        res.end(route.body ?? Buffer.alloc(0));
      } finally {
        this.inFlight -= 1;
      }
    });

    await new Promise<void>((resolve, reject) => {
      this.server?.once("error", reject);
      this.server?.listen(0, "127.0.0.1", () => resolve());
    });

    const addr = this.server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Failed to bind MockImageServer");
    }
    this.port = addr.port;
    this.baseUrl = `http://127.0.0.1:${addr.port}`;
    return this.baseUrl;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve, reject) => {
      srv.close((err) => (err ? reject(err) : resolve()));
    });
  }
}
