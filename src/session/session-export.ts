import type { SessionData } from "../types/session.js";
import { formatSessionAsMarkdown } from "./session-helpers.js";

/**
 * Export the complete conversation snapshot as formatted Markdown or JSON string.
 */
export function exportSessionData(
  data: SessionData,
  format: "markdown" | "json" = "markdown"
): string {
  if (format === "json") {
    return JSON.stringify(data, null, 2);
  }
  return formatSessionAsMarkdown(data);
}
