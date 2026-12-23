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

export interface KnowledgeFsEntry {
  name: string;
  absPath: string;
  isDirectory: boolean;
  isFile: boolean;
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
  listEntries?(dirPath: string, options?: { ignore?: string[] }): KnowledgeFsEntry[];
  readFile(absPath: string, maxFileBytes?: number): { content: string; hash: string };
  resolvePath(targetPath: string): string;
  extname(filePath: string): string;
  watch(
    targetPath: string,
    debounceMs: number,
    onChange: () => void
  ): KnowledgeFsWatcherHandle | null;
}

const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024; // 5 MiB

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
  const segments = normalized.split("/").filter(Boolean);
  for (const rawPattern of patterns) {
    const pattern = rawPattern.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (!pattern) continue;
    if (pattern.includes("/")) {
      if (
        normalized === pattern ||
        normalized.startsWith(`${pattern}/`) ||
        normalized.includes(`/${pattern}/`) ||
        normalized.endsWith(`/${pattern}`)
      ) {
        return true;
      }
    } else if (segments.includes(pattern)) {
      return true;
    }
  }
  return false;
}

function isWithinRoot(targetRealPath: string, rootRealPath: string): boolean {
  return targetRealPath === rootRealPath || targetRealPath.startsWith(rootRealPath + path.sep);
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
      const base = path.basename(resolved);
      if (shouldIgnore(base, ignorePatterns)) {
        return files;
      }
      files.push({
        absPath: resolved,
        relPath: base,
        mtime: Math.floor(stat.mtimeMs),
        size: stat.size,
      });
      return files;
    }

    if (!stat.isDirectory()) {
      return files;
    }

    let rootReal: string;
    try {
      rootReal = fs.realpathSync(resolved);
    } catch {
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
      // Prevent symlink escape outside the configured root directory
      if (!isWithinRoot(realDir, rootReal)) return;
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
            const realFile = fs.realpathSync(fullPath);
            if (!isWithinRoot(realFile, rootReal)) continue;
            const fstat = fs.statSync(realFile);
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

  listEntries(dirPath: string, options?: { ignore?: string[] }): KnowledgeFsEntry[] {
    const resolved = path.resolve(dirPath);
    if (!fs.existsSync(resolved)) {
      throw new InvalidRequestError(`Knowledge path does not exist: ${resolved}`);
    }
    const stat = fs.statSync(resolved);
    if (!stat.isDirectory()) {
      throw new InvalidRequestError(`Knowledge group path must be a directory: ${resolved}`);
    }

    let rootReal: string;
    try {
      rootReal = fs.realpathSync(resolved);
    } catch {
      return [];
    }

    const ignorePatterns = options?.ignore ?? DEFAULT_IGNORE;
    const entries = fs.readdirSync(resolved, { withFileTypes: true });
    const out: KnowledgeFsEntry[] = [];

    for (const entry of entries) {
      if (shouldIgnore(entry.name, ignorePatterns)) continue;
      const fullPath = path.join(resolved, entry.name);
      try {
        const real = fs.realpathSync(fullPath);
        if (!isWithinRoot(real, rootReal)) continue;
        const realStat = fs.statSync(real);
        if (!realStat.isDirectory() && !realStat.isFile()) continue;
        out.push({
          name: entry.name,
          absPath: fullPath,
          isDirectory: realStat.isDirectory(),
          isFile: realStat.isFile(),
        });
      } catch {
        // skip unreadable or dangling symlinks
      }
    }

    return out.sort((a, b) => a.name.localeCompare(b.name));
  },

  readFile(absPath: string, maxFileBytes: number = DEFAULT_MAX_FILE_BYTES): { content: string; hash: string } {
    const stat = fs.statSync(absPath);
    if (stat.size > maxFileBytes) {
      throw new InvalidRequestError(
        `Knowledge file "${absPath}" (${stat.size} bytes) exceeds maxFileBytes limit (${maxFileBytes} bytes)`
      );
    }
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
