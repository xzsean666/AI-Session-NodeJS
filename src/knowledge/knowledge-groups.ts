import { InvalidRequestError } from "../types/errors.js";
import type {
  KbRegisterGroupsInput,
  KbRegisterInput,
  KnowledgeGroupsSyncResult,
  KnowledgeSyncResult,
} from "../types/knowledge.js";
import type { KnowledgeFsAdapter } from "./fs-sync.js";
import { extractMarkdownMetadata } from "./markdown-chunker.js";

const DEFAULT_GROUP_FILE_EXTENSIONS = [".md", ".markdown", ".txt"];

function sanitizeGroupSlug(raw: string): string {
  const withoutExt = raw.replace(/\.[^.]+$/, "");
  const slug = withoutExt
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/[^\p{L}\p{N}-]+/gu, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "default";
}

function buildDescriptionWithMetadata(
  baseDescription: string | undefined,
  aliases: string[],
  groupParts: string[]
): string | undefined {
  const uniqueAliases = Array.from(new Set(aliases.map((a) => a.trim()).filter(Boolean)));
  const cleanGroups = groupParts.map((g) => g.trim()).filter(Boolean);
  const parts: string[] = [];

  if (cleanGroups.length > 0) {
    parts.push(`[group: ${cleanGroups.join(" / ")}]`);
  }
  const cleanBase = baseDescription?.trim();
  if (cleanBase) {
    parts.push(cleanBase);
  }
  if (uniqueAliases.length > 0 && !(cleanBase?.toLowerCase().includes("(aliases:"))) {
    parts.push(`(aliases: ${uniqueAliases.join(", ")})`);
  }
  return parts.length > 0 ? parts.join(" ") : undefined;
}

function pickMetadataFilePriority(relPath: string): number {
  const base = relPath.split("/").pop()?.toLowerCase() ?? relPath.toLowerCase();
  if (base === "index.md" || base === "readme.md" || base === "info.md") return 0;
  if (base.endsWith(".md") || base.endsWith(".markdown")) return 1;
  return 2;
}

interface DiscoveredGroupItem {
  absPath: string;
  name: string;
  isFile: boolean;
  groupParts: string[];
}

function discoverGroupItems(
  fsAdapter: KnowledgeFsAdapter,
  dirPath: string,
  layout: "auto" | "subdirs" | "files",
  fileExts: Set<string>,
  maxDepth: number,
  currentDepth: number,
  groupParts: string[],
  ignore: string[] | undefined,
  out: DiscoveredGroupItem[]
): void {
  const entries = fsAdapter.listEntries!(dirPath, { ignore });
  const wantDir = layout === "subdirs" || layout === "auto";
  const wantFile = layout === "files" || layout === "auto";

  for (const entry of entries) {
    if (entry.isDirectory) {
      if (currentDepth < maxDepth) {
        const children = fsAdapter.listEntries!(entry.absPath, { ignore });
        const hasChildDirs = children.some((c) => c.isDirectory);
        // Recurse when the directory contains nested subdirectories, or when layout === "files".
        if (hasChildDirs || layout === "files") {
          discoverGroupItems(
            fsAdapter,
            entry.absPath,
            layout,
            fileExts,
            maxDepth,
            currentDepth + 1,
            [...groupParts, entry.name],
            ignore,
            out
          );
          continue;
        }
      }
      if (wantDir) {
        out.push({ absPath: entry.absPath, name: entry.name, isFile: false, groupParts });
      }
    } else if (entry.isFile && wantFile && fileExts.has(fsAdapter.extname(entry.name))) {
      out.push({ absPath: entry.absPath, name: entry.name, isFile: true, groupParts });
    }
  }
}

export interface GroupRegistrationDeps {
  fsAdapter: KnowledgeFsAdapter;
  registerKb: (input: KbRegisterInput) => Promise<KnowledgeSyncResult>;
  deleteKb: (kbId: string) => boolean;
  setAliases: (kbId: string, aliases: string[]) => void;
  deleteAliases: (kbId: string) => void;
  groupMembers: Map<string, Set<string>>;
}

/**
 * Discovers subdirectories and/or standalone markdown files under `input.path` (supporting
 * multi-level nested trees via `depth`) and registers each entity as its own physically isolated `kbId`.
 */
export async function syncKnowledgeGroups(
  deps: GroupRegistrationDeps,
  input: KbRegisterGroupsInput
): Promise<KnowledgeGroupsSyncResult> {
  if (!deps.fsAdapter.listEntries) {
    throw new InvalidRequestError(
      "KnowledgeFsAdapter.listEntries() is required for registerGroups(); use the Node.js 'ai-session' entrypoint."
    );
  }

  const prefix = input.prefix?.trim() ?? "";
  if (prefix.includes(":")) {
    throw new InvalidRequestError(
      `Knowledge group prefix "${prefix}" must not contain ":" (reserved for scoped tag namespaces)`
    );
  }

  const rootPath = deps.fsAdapter.resolvePath(input.path);
  const layout = input.layout ?? "auto";
  const maxDepth = Math.max(1, Math.min(6, Math.floor(input.depth ?? 1)));
  const fileExts = new Set(
    (input.extensions ?? DEFAULT_GROUP_FILE_EXTENSIONS).map((e) =>
      e.startsWith(".") ? e.toLowerCase() : `.${e.toLowerCase()}`
    )
  );

  const items: DiscoveredGroupItem[] = [];
  discoverGroupItems(
    deps.fsAdapter,
    rootPath,
    layout,
    fileExts,
    maxDepth,
    1,
    [],
    input.ignore,
    items
  );

  const memberKey = `${rootPath}\0${prefix}\0${layout}\0${maxDepth}`;
  const previousMembers = deps.groupMembers.get(memberKey) ?? new Set<string>();
  const nextMembers = new Set<string>();
  const addedKbs: string[] = [];
  const results: KnowledgeSyncResult[] = [];
  const usedKbIds = new Set<string>();

  for (const item of items) {
    const slugParts = [
      ...item.groupParts.map((p) => sanitizeGroupSlug(p)),
      sanitizeGroupSlug(item.name),
    ].filter(Boolean);
    let slug = slugParts.join("-");
    let kbId = `${prefix}${slug}`;
    if (usedKbIds.has(kbId)) {
      let suffix = 2;
      while (usedKbIds.has(`${prefix}${slug}-${suffix}`)) suffix++;
      kbId = `${prefix}${slug}-${suffix}`;
      slug = `${slug}-${suffix}`;
    }
    usedKbIds.add(kbId);

    // Extract title/description/aliases from entity markdown metadata
    let title: string | undefined;
    let description: string | undefined;
    const aliases: string[] = [];

    try {
      const scanned = deps.fsAdapter.scanPath(item.absPath, {
        extensions: input.extensions,
        ignore: input.ignore,
      });
      if (scanned.length === 0) continue;

      const sorted = [...scanned].sort(
        (a, b) => pickMetadataFilePriority(a.relPath) - pickMetadataFilePriority(b.relPath)
      );
      for (const file of sorted.slice(0, 3)) {
        const ext = deps.fsAdapter.extname(file.absPath);
        if (ext !== ".md" && ext !== ".markdown" && ext !== ".txt") continue;
        const { content } = deps.fsAdapter.readFile(file.absPath);
        const meta = extractMarkdownMetadata(content);
        if (!title && meta.title) title = meta.title;
        if (!description && meta.description) description = meta.description;
        for (const a of meta.aliases) {
          if (!aliases.includes(a)) aliases.push(a);
        }
        if (title && description && aliases.length > 0) break;
      }
    } catch {
      // Proceed with fallback title if metadata extraction fails
    }

    const fallbackTitle = item.isFile
      ? item.name.replace(/\.[^.]+$/, "")
      : item.name;
    const finalTitle = title ?? fallbackTitle;
    const finalDescription = buildDescriptionWithMetadata(description, aliases, item.groupParts);

    if (aliases.length > 0) {
      deps.setAliases(kbId, aliases);
    }

    const res = await deps.registerKb({
      id: kbId,
      title: finalTitle,
      description: finalDescription,
      mode: input.mode,
      path: item.absPath,
      extensions: input.extensions,
      ignore: input.ignore,
      forceReindex: input.forceReindex,
      watch: false, // Group watcher on root handles dynamic adds, edits, and deletes cleanly
      maxSectionTokens: input.maxSectionTokens,
      overlapTokens: input.overlapTokens,
      tokenEstimator: input.tokenEstimator,
    });

    if (!previousMembers.has(kbId)) {
      addedKbs.push(kbId);
    }
    nextMembers.add(kbId);
    results.push(res);
  }

  const removedKbs: string[] = [];
  if (input.pruneDeleted !== false) {
    for (const prevId of previousMembers) {
      if (!nextMembers.has(prevId)) {
        deps.deleteKb(prevId);
        deps.deleteAliases(prevId);
        removedKbs.push(prevId);
      }
    }
  }

  deps.groupMembers.set(memberKey, nextMembers);

  return {
    rootPath,
    groups: results,
    addedKbs,
    removedKbs,
    totalGroups: results.length,
    totalChunks: results.reduce((sum, r) => sum + r.totalChunks, 0),
  };
}
