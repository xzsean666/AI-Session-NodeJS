import * as fs from "node:fs";
import * as path from "node:path";
import { InvalidRequestError } from "../types/errors.js";
import { sha256Hex } from "../cache/response-cache.js";

export interface MemoryFsMirrorAdapter {
  writeMirror(mirrorDir: string, scope: string, tag: string, content: string): Promise<void>;
}

function sanitizeFsSegment(name: string): string {
  const sanitized = name.replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g, "_");
  const isDotPath =
    !sanitized || sanitized === "." || sanitized === ".." || name === "." || name === "..";
  if (isDotPath || sanitized !== name) {
    const hash = sha256Hex(name).slice(0, 8);
    const base = isDotPath ? "seg" : sanitized;
    return `${base}_${hash}`;
  }
  return sanitized;
}

/**
 * Default Node.js filesystem mirror adapter for `MemoryManager`.
 * Kept separate from `memory-manager.ts` so `ai-session/core` stays completely free of `node:*` imports.
 */
export const nodeMemoryFsMirrorAdapter: MemoryFsMirrorAdapter = {
  async writeMirror(mirrorDir: string, scope: string, tag: string, content: string): Promise<void> {
    const resolvedRoot = path.resolve(mirrorDir);
    const dir = path.resolve(resolvedRoot, sanitizeFsSegment(scope));
    const filePath = path.resolve(dir, `${sanitizeFsSegment(tag)}.md`);
    if (!dir.startsWith(resolvedRoot + path.sep) || !filePath.startsWith(dir + path.sep)) {
      throw new InvalidRequestError("Mirror path escapes mirrorDir");
    }

    await fs.promises.mkdir(dir, { recursive: true });

    try {
      const stat = await fs.promises.lstat(filePath);
      if (stat.isSymbolicLink()) {
        throw new InvalidRequestError(`Refusing to overwrite symbolic link: ${filePath}`);
      }
    } catch (err: unknown) {
      if ((err as { code?: unknown } | null)?.code !== "ENOENT") {
        throw err;
      }
    }

    await fs.promises.writeFile(filePath, content, "utf8");
  },
};
