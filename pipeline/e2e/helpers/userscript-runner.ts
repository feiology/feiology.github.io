import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { JSDOM } from "jsdom";
import type { CorpusCategory } from "../../shared/types.js";
import { PIPELINE_DIR } from "./pipeline-api.js";

export const USERSCRIPT_PATH = path.resolve(
  PIPELINE_DIR,
  "userscript",
  "douban-feiology.user.js"
);

export const USERSCRIPT_README_PATH = path.resolve(
  PIPELINE_DIR,
  "userscript",
  "README.md"
);

export interface UserscriptMetadata {
  name?: string;
  matches: string[];
  grants: string[];
  connects: string[];
  rawHeader: string;
}

export function readUserscriptSource(): string {
  if (!fs.existsSync(USERSCRIPT_PATH)) {
    throw new Error(`Userscript not found at ${USERSCRIPT_PATH}`);
  }
  return fs.readFileSync(USERSCRIPT_PATH, "utf8");
}

export function parseUserscriptMetadata(source: string): UserscriptMetadata {
  const match = source.match(/\/\/ ==UserScript==[\s\S]*?\/\/ ==\/UserScript==/);
  if (!match) {
    throw new Error("Missing Tampermonkey ==UserScript== metadata header");
  }
  const rawHeader = match[0];
  const matches: string[] = [];
  const grants: string[] = [];
  const connects: string[] = [];
  let name: string | undefined;

  for (const line of rawHeader.split(/\r?\n/)) {
    const m = line.match(/^\/\/\s+@(\S+)\s+(.+?)\s*$/);
    if (!m || !m[1] || !m[2]) continue;
    const key = m[1];
    const val = m[2];
    if (key === "name") name = val;
    if (key === "match") matches.push(val);
    if (key === "grant") grants.push(val);
    if (key === "connect") connects.push(val);
  }

  return { name, matches, grants, connects, rawHeader };
}

export function loadUserscriptExports(): Record<string, unknown> {
  const source = readUserscriptSource();
  const moduleObj: { exports: Record<string, unknown> } = { exports: {} };
  const sandbox: Record<string, unknown> = {
    module: moduleObj,
    exports: moduleObj.exports,
    console,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(source, sandbox, { filename: USERSCRIPT_PATH });
  return moduleObj.exports;
}

export interface GmXhrRequest {
  method?: string;
  url: string;
  headers?: Record<string, string>;
  data?: string;
  timeout?: number;
  onload?: (res: {
    status: number;
    statusText: string;
    responseText: string;
    responseHeaders?: string;
  }) => void;
  onerror?: (err: unknown) => void;
  ontimeout?: () => void;
}

export interface MockFetchResponse {
  status?: number;
  ok?: boolean;
  url?: string;
  body: string;
}

export interface CapturedDownload {
  filename: string;
  href: string;
  blob: Blob;
  readText: () => Promise<string>;
}

export interface UserscriptHarnessOptions {
  html: string;
  url?: string;
  fetchHandler?: (
    resolvedUrl: string,
    init?: RequestInit
  ) => Promise<MockFetchResponse>;
  gmHandler?: (req: GmXhrRequest) => void | Promise<void>;
  receiverUrl?: string;
  fastTimers?: boolean;
}

export interface UserscriptPanelControls {
  archiveButton: HTMLButtonElement;
  categorySelect: HTMLSelectElement | null;
  thresholdInput: HTMLInputElement | null;
  downloadButton: HTMLElement | null;
  panelElement: HTMLElement;
}

export interface MountedUserscript {
  dom: JSDOM;
  window: JSDOM["window"];
  fetchCalls: { url: string; init?: RequestInit }[];
  gmRequests: GmXhrRequest[];
  recordedDelays: number[];
  getDownloads: () => Promise<
    { filename: string; href: string; text: string; json?: unknown }[]
  >;
  getControls: () => UserscriptPanelControls;
  getStatusText: () => string;
  selectCategory: (category: CorpusCategory) => void;
  setThreshold: (value: string | number) => void;
  clickArchive: () => void;
  clickOfflineDownload: () => void;
  waitFor: (
    predicate: () => boolean | Promise<boolean>,
    timeoutMs?: number,
    description?: string
  ) => Promise<void>;
  close: () => void;
}

export function mountUserscriptInJsdom(
  options: UserscriptHarnessOptions
): MountedUserscript {
  const source = readUserscriptSource();
  const pageUrl = options.url ?? "https://www.douban.com/group/topic/507464478/";

  const dom = new JSDOM(options.html, {
    url: pageUrl,
    runScripts: "dangerously",
    pretendToBeVisual: true,
  });

  const win = dom.window;
  const fetchCalls: { url: string; init?: RequestInit }[] = [];
  const gmRequests: GmXhrRequest[] = [];
  const recordedDelays: number[] = [];
  const blobStore = new Map<string, Blob>();
  const rawDownloads: CapturedDownload[] = [];
  let blobCounter = 0;

  if (options.fastTimers) {
    const origSetTimeout = win.setTimeout.bind(win);
    (win as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((
      fn: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      const ms = typeof delay === "number" ? delay : 0;
      recordedDelays.push(ms);
      const effectiveMs = ms >= 500 ? 1 : ms;
      return origSetTimeout(() => fn(...args), effectiveMs);
    }) as unknown as typeof setTimeout;
  } else {
    const origSetTimeout = win.setTimeout.bind(win);
    (win as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((
      fn: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      const ms = typeof delay === "number" ? delay : 0;
      recordedDelays.push(ms);
      return origSetTimeout(() => fn(...args), ms);
    }) as unknown as typeof setTimeout;
  }

  const mockFetch = async (
    input: string | URL | Request,
    init?: RequestInit
  ): Promise<Response> => {
    const rawTarget =
      typeof input === "string"
        ? input
        : input instanceof URL
        ? input.toString()
        : input.url;
    const resolved = new URL(rawTarget, pageUrl).toString();
    fetchCalls.push({ url: resolved, init });

    if (!options.fetchHandler) {
      return new Response("<html><body></body></html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      });
    }

    const reply = await options.fetchHandler(resolved, init);
    const status = reply.status ?? 200;
    const responseObj = {
      ok: reply.ok ?? (status >= 200 && status < 300),
      status,
      statusText: status === 200 ? "OK" : "Error",
      url: reply.url ?? resolved,
      headers: new Headers({ "Content-Type": "text/html; charset=utf-8" }),
      text: async () => reply.body,
      json: async () => JSON.parse(reply.body) as unknown,
    };
    return responseObj as unknown as Response;
  };

  (win as unknown as { fetch: typeof fetch }).fetch =
    mockFetch as unknown as typeof fetch;

  const winUrl = win.URL as unknown as {
    createObjectURL?: (b: Blob) => string;
    revokeObjectURL?: (u: string) => void;
  };
  winUrl.createObjectURL = (blob: Blob) => {
    blobCounter += 1;
    const objUrl = `blob:https://www.douban.com/e2e-${blobCounter}`;
    blobStore.set(objUrl, blob);
    return objUrl;
  };
  winUrl.revokeObjectURL = (u: string) => {
    blobStore.delete(u);
  };

  win.HTMLAnchorElement.prototype.click = function clickCapture(
    this: HTMLAnchorElement
  ) {
    const href = this.getAttribute("href") ?? this.href ?? "";
    const filename = this.getAttribute("download") ?? this.download ?? "";
    const blob = blobStore.get(href);
    if (blob || filename) {
      const targetBlob =
        blob ?? new Blob([""], { type: "application/octet-stream" });
      rawDownloads.push({
        filename,
        href,
        blob: targetBlob,
        readText: () => targetBlob.text(),
      });
    }
  };

  const gmXhr = (req: GmXhrRequest): void => {
    gmRequests.push(req);
    if (options.gmHandler) {
      void Promise.resolve(options.gmHandler(req));
      return;
    }
    if (options.receiverUrl) {
      const targetUrl = new URL(
        new URL(req.url).pathname,
        options.receiverUrl
      ).toString();
      void globalThis
        .fetch(targetUrl, {
          method: req.method ?? "POST",
          headers: {
            Origin: "https://www.douban.com",
            ...(req.headers ?? {}),
          },
          body: req.data,
        })
        .then(async (res) => {
          const responseText = await res.text();
          req.onload?.({
            status: res.status,
            statusText: res.statusText,
            responseText,
          });
        })
        .catch((err) => {
          req.onerror?.(err);
        });
      return;
    }
    req.onerror?.(new Error("Connection refused (no receiver configured)"));
  };

  (win as unknown as { GM_xmlhttpRequest: typeof gmXhr }).GM_xmlhttpRequest = gmXhr;
  (win as unknown as { alert: (msg: string) => void }).alert = () => {};

  const initialDomElements = new Set<Element>(
    Array.from(win.document.querySelectorAll("*"))
  );

  win.eval(source);

  // If the script registered a DOMContentLoaded listener despite readyState === "complete"
  const findArchiveBtn = (): HTMLButtonElement | null => {
    for (const btn of Array.from(win.document.querySelectorAll("button"))) {
      if ((btn.textContent ?? "").includes("归档")) {
        return btn;
      }
    }
    return null;
  };

  if (!findArchiveBtn()) {
    win.document.dispatchEvent(new win.Event("DOMContentLoaded"));
  }

  let cachedArchiveButton: HTMLButtonElement | null = null;
  let cachedCategorySelect: HTMLSelectElement | null = null;
  let cachedThresholdInput: HTMLInputElement | null = null;

  const isElementVisible = (el: HTMLElement): boolean => {
    let cur: HTMLElement | null = el;
    while (cur && cur !== win.document.documentElement) {
      if (cur.hidden) return false;
      if (cur.style.display === "none") return false;
      if (cur.style.visibility === "hidden") return false;
      const cs = win.getComputedStyle(cur);
      if (cs.display === "none" || cs.visibility === "hidden") return false;
      cur = cur.parentElement;
    }
    return true;
  };

  const resolvePanelElement = (archiveButton: HTMLButtonElement): HTMLElement => {
    let topInjected: HTMLElement | null = null;
    let cur: HTMLElement | null = archiveButton;
    while (cur && cur !== win.document.body && cur !== win.document.documentElement) {
      if (
        !initialDomElements.has(cur) &&
        cur.id !== "wrapper" &&
        cur.id !== "content"
      ) {
        topInjected = cur;
      } else if (topInjected) {
        break;
      }
      cur = cur.parentElement;
    }
    if (topInjected && topInjected !== archiveButton) {
      return topInjected;
    }
    return archiveButton.parentElement ?? win.document.body;
  };

  const findCategorySelect = (
    panelElement: HTMLElement
  ): HTMLSelectElement | null => {
    const inside = panelElement.querySelector<HTMLSelectElement>("select");
    if (inside) return inside;
    for (const sel of Array.from(win.document.querySelectorAll("select"))) {
      const vals = Array.from(sel.options).map((o) => o.value);
      if (vals.includes("evidence") || vals.includes("discourse")) {
        return sel;
      }
    }
    return null;
  };

  const findThresholdInput = (
    panelElement: HTMLElement
  ): HTMLInputElement | null => {
    return (
      panelElement.querySelector<HTMLInputElement>('input[type="number"]') ??
      panelElement.querySelector<HTMLInputElement>("input")
    );
  };

  const initArchiveBtn = findArchiveBtn();
  if (initArchiveBtn) {
    cachedArchiveButton = initArchiveBtn;
    const initPanel = resolvePanelElement(initArchiveBtn);
    cachedCategorySelect = findCategorySelect(initPanel);
    cachedThresholdInput = findThresholdInput(initPanel);
  }

  const getControls = (): UserscriptPanelControls => {
    if (!cachedArchiveButton || !cachedArchiveButton.isConnected) {
      cachedArchiveButton = findArchiveBtn();
    }
    const archiveButton = cachedArchiveButton;
    if (!archiveButton) {
      throw new Error(
        "Floating control panel archive button ('归档...') was not rendered in DOM"
      );
    }

    const panelElement = resolvePanelElement(archiveButton);

    if (!cachedCategorySelect || !cachedCategorySelect.isConnected) {
      cachedCategorySelect = findCategorySelect(panelElement);
    }
    const categorySelect = cachedCategorySelect;

    if (!cachedThresholdInput || !cachedThresholdInput.isConnected) {
      cachedThresholdInput = findThresholdInput(panelElement);
    }
    const thresholdInput = cachedThresholdInput;

    let downloadButton: HTMLElement | null = null;
    const candidates = [
      ...Array.from(panelElement.querySelectorAll<HTMLElement>("button, a")),
      ...Array.from(win.document.querySelectorAll<HTMLElement>("button, a")),
    ];
    for (const el of candidates) {
      if (el === archiveButton) continue;
      const txt = el.textContent ?? "";
      if (
        (txt.includes("下载原始") || txt.includes("raw.json")) &&
        isElementVisible(el)
      ) {
        downloadButton = el;
        break;
      }
    }

    return {
      archiveButton,
      categorySelect,
      thresholdInput,
      downloadButton,
      panelElement,
    };
  };

  const getStatusText = (): string => {
    try {
      return (getControls().panelElement.textContent ?? "").replace(/\s+/g, " ").trim();
    } catch {
      return "";
    }
  };

  return {
    dom,
    window: win,
    fetchCalls,
    gmRequests,
    recordedDelays,
    getDownloads: async () => {
      const out: { filename: string; href: string; text: string; json?: unknown }[] = [];
      for (const d of rawDownloads) {
        const text = await d.readText();
        let json: unknown;
        try {
          json = JSON.parse(text) as unknown;
        } catch {
          json = undefined;
        }
        out.push({ filename: d.filename, href: d.href, text, json });
      }
      return out;
    },
    getControls,
    getStatusText,
    selectCategory: (category: CorpusCategory) => {
      const { categorySelect } = getControls();
      if (!categorySelect) {
        throw new Error("Category <select> not found in floating control panel");
      }
      categorySelect.value = category;
      categorySelect.dispatchEvent(new win.Event("change", { bubbles: true }));
    },
    setThreshold: (value: string | number) => {
      const { thresholdInput } = getControls();
      if (!thresholdInput) {
        throw new Error("Threshold <input> not found in floating control panel");
      }
      thresholdInput.value = String(value);
      thresholdInput.dispatchEvent(new win.Event("input", { bubbles: true }));
      thresholdInput.dispatchEvent(new win.Event("change", { bubbles: true }));
    },
    clickArchive: () => {
      getControls().archiveButton.click();
    },
    clickOfflineDownload: () => {
      const { downloadButton } = getControls();
      if (!downloadButton) {
        throw new Error("Offline download button ('下载原始 JSON 文件') not found");
      }
      downloadButton.click();
    },
    waitFor: async (
      predicate: () => boolean | Promise<boolean>,
      timeoutMs = 5000,
      description = "condition"
    ) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (await predicate()) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(
        `Timed out waiting for ${description} after ${timeoutMs}ms. Status: ${getStatusText()}`
      );
    },
    close: () => {
      win.close();
    },
  };
}
