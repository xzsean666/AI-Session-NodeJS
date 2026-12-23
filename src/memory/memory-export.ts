import type { MemoryExportOptions, MemoryRecord } from "../types/memory.js";

/**
 * Formats memory records into either human-readable Markdown or JSON export output.
 */
export function formatMemoryRecordsExport(
  records: MemoryRecord[],
  options: MemoryExportOptions = {}
): string {
  if (options.format === "json") {
    return JSON.stringify(records, null, 2);
  }

  const lines: string[] = [
    `# Persistent Memories`,
    options.scope ? `*Scope: ${options.scope}*` : "*All Scopes*",
    "",
  ];

  for (const r of records) {
    const date = new Date(r.updatedAt || r.createdAt).toISOString().slice(0, 10);
    const pin = r.pinned ? " [PINNED]" : "";
    lines.push(`## [${r.kind}]${pin} (${date}) — ${r.scope}:${r.tags.join(",")}`);
    lines.push(r.summary);
    if (r.keywords.length > 0) {
      lines.push(`- Keywords: ${r.keywords.join(", ")}`);
    }
    lines.push(
      `- Importance: ${r.importance.toFixed(2)} | Hits: ${r.hitCount} | Status: ${r.status}`
    );
    lines.push("");
  }

  return lines.join("\n").trim();
}
