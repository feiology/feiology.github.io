import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { resolvePipelinePaths, type PipelinePaths } from "../shared/paths.js";
import {
  CorpusFrontmatterSchema,
  ManifestIndexSchema,
  MediaMapSchema,
} from "../shared/schemas.js";
import type {
  CorpusFrontmatter,
  ManifestIndex,
  MediaMap,
} from "../shared/types.js";
import {
  scanIndexPrivacyLeaks,
  scanMarkdownPrivacyLeaks,
} from "./anonymizer.js";

export type ValidationRule =
  | "frontmatter_schema"
  | "media_missing"
  | "media_hash_mismatch"
  | "privacy_leak"
  | "manifest_schema";

export interface ValidationIssue {
  file: string;
  rule: ValidationRule;
  message: string;
}

export interface ValidationResult {
  ok: boolean;
  checkedFiles: number;
  issues: ValidationIssue[];
}

const VALID_MEDIA_FILENAME_REGEX = /^[a-f0-9]{12}\.[a-z0-9]+$/;
const MEDIA_URI_REGEX = /media:\/\/([^\s)"'<>`]+)/g;
const FRONTMATTER_BLOCK_REGEX = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

function toPosixPath(p: string): string {
  return p.split(path.sep).join("/");
}

function relToRoot(rootDir: string, absPath: string): string {
  return toPosixPath(path.relative(rootDir, absPath));
}

function collectMarkdownFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) {
    return [];
  }

  const results: string[] = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === ".gitkeep") {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectMarkdownFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      results.push(fullPath);
    }
  }
  return results.sort((a, b) => a.localeCompare(b));
}

function formatZodError(err: { issues: Array<{ path: PropertyKey[]; message: string }> }): string {
  return err.issues
    .map((issue) => {
      const p = issue.path.map(String).join(".");
      return p ? `${p}: ${issue.message}` : issue.message;
    })
    .join("; ");
}

function isPathInsideRoot(rootDir: string, relFile: string): boolean {
  if (path.isAbsolute(relFile)) {
    return false;
  }
  const normalized = path.posix.normalize(relFile);
  if (normalized === ".." || normalized.startsWith("../")) {
    return false;
  }
  const resolvedTarget = path.resolve(rootDir, relFile);
  const resolvedRoot = path.resolve(rootDir);
  return (
    resolvedTarget === resolvedRoot ||
    resolvedTarget.startsWith(resolvedRoot + path.sep)
  );
}

export async function validateCorpus(
  paths?: Partial<PipelinePaths>
): Promise<ValidationResult> {
  const resolved = resolvePipelinePaths(paths);
  const issues: ValidationIssue[] = [];

  const indexRel = relToRoot(resolved.rootDir, resolved.indexFile);
  const mediaMapRel = relToRoot(resolved.rootDir, resolved.mediaMapFile);

  // 1. Validate data/manifest/index.json
  let indexJson: ManifestIndex | undefined;
  if (!fs.existsSync(resolved.indexFile)) {
    issues.push({
      file: indexRel,
      rule: "manifest_schema",
      message: "Missing manifest index file",
    });
  } else {
    try {
      const rawIndexText = fs.readFileSync(resolved.indexFile, "utf8");
      const parsedJson = JSON.parse(rawIndexText) as unknown;
      const parsed = ManifestIndexSchema.safeParse(parsedJson);
      if (!parsed.success) {
        issues.push({
          file: indexRel,
          rule: "manifest_schema",
          message: `Invalid index.json schema: ${formatZodError(parsed.error)}`,
        });
      } else {
        indexJson = parsed.data;
      }

      for (const leak of scanIndexPrivacyLeaks(rawIndexText)) {
        issues.push({
          file: indexRel,
          rule: "privacy_leak",
          message: leak.detail,
        });
      }
    } catch (err) {
      issues.push({
        file: indexRel,
        rule: "manifest_schema",
        message: `Failed to parse index.json: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // 2. Validate data/manifest/media-map.json
  let mediaMap: MediaMap | undefined;
  if (!fs.existsSync(resolved.mediaMapFile)) {
    issues.push({
      file: mediaMapRel,
      rule: "manifest_schema",
      message: "Missing media-map.json file",
    });
  } else {
    try {
      const rawMediaText = fs.readFileSync(resolved.mediaMapFile, "utf8");
      const parsedJson = JSON.parse(rawMediaText) as unknown;
      const parsed = MediaMapSchema.safeParse(parsedJson);
      if (!parsed.success) {
        issues.push({
          file: mediaMapRel,
          rule: "manifest_schema",
          message: `Invalid media-map.json schema: ${formatZodError(parsed.error)}`,
        });
      } else {
        mediaMap = parsed.data;
        for (const [assetKey, record] of Object.entries(mediaMap.assets)) {
          const expectedKey = `${record.sha256_12}.${record.ext}`;
          if (assetKey !== expectedKey) {
            issues.push({
              file: mediaMapRel,
              rule: "manifest_schema",
              message: `Asset key "${assetKey}" does not match sha256_12.ext "${expectedKey}"`,
            });
          }
        }
      }
    } catch (err) {
      issues.push({
        file: mediaMapRel,
        rule: "manifest_schema",
        message: `Failed to parse media-map.json: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // 3. Discover corpus Markdown files (ignore .gitkeep)
  const mdFiles = collectMarkdownFiles(resolved.corpusDir);
  if (mdFiles.length === 0) {
    if (indexJson !== undefined) {
      for (const [docId, entry] of Object.entries(indexJson.items)) {
        issues.push({
          file: indexRel,
          rule: "manifest_schema",
          message: `Index entry "${docId}" references missing corpus file "${entry.file}"`,
        });
      }
    }
    return {
      ok: issues.length === 0,
      checkedFiles: 0,
      issues,
    };
  }

  const mdRelSet = new Set(mdFiles.map((f) => relToRoot(resolved.rootDir, f)));

  // 4. Validate each corpus Markdown file
  for (const mdAbsPath of mdFiles) {
    const mdRel = relToRoot(resolved.rootDir, mdAbsPath);
    const rawContent = fs.readFileSync(mdAbsPath, "utf8").replace(/^\uFEFF/, "");

    // 4a. Privacy leak scan on full Markdown
    for (const leak of scanMarkdownPrivacyLeaks(rawContent)) {
      issues.push({
        file: mdRel,
        rule: "privacy_leak",
        message: leak.detail,
      });
    }

    // 4b. Frontmatter extraction & Zod validation
    let frontmatter: CorpusFrontmatter | undefined;
    let bodyText = rawContent;

    const fmMatch = rawContent.match(FRONTMATTER_BLOCK_REGEX);
    if (!fmMatch || fmMatch[1] === undefined) {
      issues.push({
        file: mdRel,
        rule: "frontmatter_schema",
        message: "Missing YAML frontmatter delimiters",
      });
    } else {
      bodyText = rawContent.slice(fmMatch[0].length);
      try {
        const parsedYaml = parseYaml(fmMatch[1]) as unknown;
        const parsedFm = CorpusFrontmatterSchema.safeParse(parsedYaml);
        if (!parsedFm.success) {
          issues.push({
            file: mdRel,
            rule: "frontmatter_schema",
            message: `Invalid frontmatter: ${formatZodError(parsedFm.error)}`,
          });
        } else {
          frontmatter = parsedFm.data;
        }
      } catch (err) {
        issues.push({
          file: mdRel,
          rule: "frontmatter_schema",
          message: `Failed to parse YAML frontmatter: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }

    // 4c. Media references & hash integrity
    const bodyMediaRefs = new Set<string>();
    for (const match of bodyText.matchAll(MEDIA_URI_REGEX)) {
      const ref = match[1]?.trim();
      if (ref) {
        bodyMediaRefs.add(ref);
      }
    }

    for (const ref of bodyMediaRefs) {
      if (!VALID_MEDIA_FILENAME_REGEX.test(ref)) {
        issues.push({
          file: mdRel,
          rule: "media_hash_mismatch",
          message: `Malformed media:// reference "${ref}"`,
        });
      }
      if (
        mediaMap !== undefined &&
        !Object.prototype.hasOwnProperty.call(mediaMap.assets, ref)
      ) {
        issues.push({
          file: mdRel,
          rule: "media_missing",
          message: `Referenced media://${ref} is not registered in media-map.json`,
        });
      }
    }

    if (frontmatter !== undefined) {
      const fmMediaHashes = new Set(frontmatter.media_hashes);

      for (const hash of fmMediaHashes) {
        if (
          mediaMap !== undefined &&
          !Object.prototype.hasOwnProperty.call(mediaMap.assets, hash)
        ) {
          issues.push({
            file: mdRel,
            rule: "media_missing",
            message: `Frontmatter media_hashes entry "${hash}" is not registered in media-map.json`,
          });
        }
      }

      for (const ref of bodyMediaRefs) {
        if (VALID_MEDIA_FILENAME_REGEX.test(ref) && !fmMediaHashes.has(ref)) {
          issues.push({
            file: mdRel,
            rule: "media_hash_mismatch",
            message: `Body reference media://${ref} is missing from frontmatter.media_hashes`,
          });
        }
      }

      for (const hash of fmMediaHashes) {
        if (!bodyMediaRefs.has(hash)) {
          issues.push({
            file: mdRel,
            rule: "media_hash_mismatch",
            message: `Frontmatter media_hashes entry "${hash}" is not referenced in Markdown body`,
          });
        }
      }

      // 4d. Index consistency for this document
      if (indexJson !== undefined) {
        const entry = Object.prototype.hasOwnProperty.call(
          indexJson.items,
          frontmatter.id
        )
          ? indexJson.items[frontmatter.id]
          : undefined;
        if (entry === undefined) {
          issues.push({
            file: mdRel,
            rule: "manifest_schema",
            message: `Corpus document "${frontmatter.id}" is missing from index.json`,
          });
        } else {
          if (toPosixPath(entry.file) !== mdRel) {
            issues.push({
              file: mdRel,
              rule: "manifest_schema",
              message: `Index entry file "${entry.file}" does not match "${mdRel}"`,
            });
          }
          if (entry.doc_code !== frontmatter.doc_code) {
            issues.push({
              file: mdRel,
              rule: "manifest_schema",
              message: `Index entry doc_code "${entry.doc_code}" does not match "${frontmatter.doc_code}"`,
            });
          }
          if (entry.source_url !== frontmatter.source_url) {
            issues.push({
              file: mdRel,
              rule: "manifest_schema",
              message: `Index entry source_url mismatch for "${frontmatter.id}"`,
            });
          }
          if (entry.status !== frontmatter.status) {
            issues.push({
              file: mdRel,
              rule: "manifest_schema",
              message: `Index entry status "${entry.status}" does not match "${frontmatter.status}"`,
            });
          }
        }
      }
    }
  }

  // 5. Dangling index.json entries check
  if (indexJson !== undefined) {
    for (const [docId, entry] of Object.entries(indexJson.items)) {
      const normalizedFile = toPosixPath(entry.file);
      if (
        !isPathInsideRoot(resolved.rootDir, normalizedFile) ||
        !mdRelSet.has(normalizedFile)
      ) {
        issues.push({
          file: indexRel,
          rule: "manifest_schema",
          message: `Index entry "${docId}" points to missing or invalid corpus file "${entry.file}"`,
        });
      }
    }
  }

  return {
    ok: issues.length === 0,
    checkedFiles: mdFiles.length,
    issues,
  };
}
