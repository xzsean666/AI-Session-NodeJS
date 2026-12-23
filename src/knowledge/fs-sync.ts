import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { InvalidRequestError } from "../types/errors.js";

export interface ScannedKnowledgeFile {
  absPath: string;
  relPath: string;
  mtime: number;
  size: number;
}

export interface KnowledgeFsScanOptions {
  extensions?: string[];
  ignore?: string[];
}

export interface KnowledgeFsWatcherHandle {
  close(): void;
}

export interface KnowledgeFsAdapter {
  scanPath(targetPath: string, options?: KnowledgeFsScanOptions): ScannedKnowledgeFile[];
  readFile(absPath: string): { content: string; hash: string };
  resolvePath(targetPath: string): string;
  extname(filePath: string): string;
  watch(
    targetPath: string,
    debounceMs: number,
    onChange: () => void
  ): KnowledgeFsWatcherHandle | null;
}

const DEFAULT_EXTENSIONS = [
  ".md",
  ".markdown",
  ".txt",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".json",
  ".yaml",
  ".yml",
];

const DEFAULT_IGNORE = [
  "node_modules",
  ".git",
  "dist",
  ".env",
  "coverage",
  ".DS_Store",
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
];

function shouldIgnore(relativePath: string, patterns: string[]): boolean {
  const normalized = relativePath.replace(/\\/g, "/");
  for (const pattern of patterns) {
    if (normalized.includes(pattern)) {
      return true;
    }
  }
  return false;
}

/**
 * Default Node.js filesystem adapter injected into `KnowledgeService` by the `ai-session` entrypoint.
 * Kept separate from `knowledge-service.ts` so `ai-session/core` stays free of `node:fs`.
 */
export const nodeKnowledgeFsAdapter: KnowledgeFsAdapter = {
  resolvePath(targetPath: string): string {
    return path.resolve(targetPath);
  },

  extname(filePath: string): string {
    return path.extname(filePath).toLowerCase();
  },

  scanPath(targetPath: string, options?: KnowledgeFsScanOptions): ScannedKnowledgeFile[] {
    const resolved = path.resolve(targetPath);
    if (!fs.existsSync(resolved)) {
      throw new InvalidRequestError(`Knowledge path does not exist: ${resolved}`);
    }

    const exts = new Set(
      (options?.extensions ?? DEFAULT_EXTENSIONS).map((e) =>
        e.startsWith(".") ? e.toLowerCase() : `.${e.toLowerCase()}`
      )
    );
    const ignorePatterns = options?.ignore ?? DEFAULT_IGNORE;
    const files: ScannedKnowledgeFile[] = [];

    const stat = fs.statSync(resolved);
    if (stat.isFile()) {
      files.push({
        absPath: resolved,
        relPath: path.basename(resolved),
        mtime: Math.floor(stat.mtimeMs),
        size: stat.size,
      });
      return files;
    }

    if (!stat.isDirectory()) {
      return files;
    }

    const visitedDirs = new Set<string>();
    const scanDir = (dir: string, depth = 0) => {
      if (depth > 15) return;
      let realDir: string;
      try {
        realDir = fs.realpathSync(dir);
      } catch {
        return;
      }
      if (visitedDirs.has(realDir)) return;
      visitedDirs.add(realDir);

      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }

      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        const relPath = path.relative(resolved, fullPath).replace(/\\/g, "/");
        if (shouldIgnore(relPath, ignorePatterns)) {
          continue;
        }
        if (entry.isDirectory()) {
          scanDir(fullPath, depth + 1);
        } else if (entry.isFile() && exts.has(path.extname(entry.name).toLowerCase())) {
          try {
            const fstat = fs.statSync(fullPath);
            files.push({
              absPath: fullPath,
              relPath,
              mtime: Math.floor(fstat.mtimeMs),
              size: fstat.size,
            });
          } catch {
            // ignore unreadable files
          }
        }
      }
    };

    scanDir(resolved);
    return files;
  },

  readFile(absPath: string): { content: string; hash: string } {
    const content = fs.readFileSync(absPath, "utf-8");
    const hash = crypto.createHash("sha256").update(content).digest("hex").slice(0, 16);
    return { content, hash };
  },

  watch(
    targetPath: string,
    debounceMs: number,
    onChange: () => void
  ): KnowledgeFsWatcherHandle | null {
    const resolved = path.resolve(targetPath);
    if (!fs.existsSync(resolved)) {
      return null;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const watcher = fs.watch(resolved, { recursive: true }, () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = null;
          onChange();
        }, debounceMs);
      });
      return {
        close() {
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          try {
            watcher.close();
          } catch {
            // ignore
          }
        },
      };
    } catch {
      return null;
    }
  },
};
