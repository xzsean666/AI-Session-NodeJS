import { defaultTokenEstimator, type TokenEstimatorFn } from "../context/token-estimator.js";

export interface MarkdownSection {
  heading: string;
  level: number;
  breadcrumbs: string[];
  content: string;
  tokens: number;
}

export interface DocumentTOC {
  filePath: string;
  title: string;
  headings: Array<{ heading: string; level: number }>;
}

export interface MarkdownMetadata {
  title?: string;
  description?: string;
  aliases: string[];
}

function stripQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * Extracts optional YAML-like frontmatter (`title`, `description`, `aliases`/`tags`),
 * falling back to the first `# Heading` and opening paragraph for entity auto-registration.
 */
export function extractMarkdownMetadata(content: string): MarkdownMetadata {
  let title: string | undefined;
  let description: string | undefined;
  const aliases: string[] = [];
  let body = content;

  const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (fmMatch) {
    body = content.slice(fmMatch[0].length);
    const fmLines = fmMatch[1].split(/\r?\n/);
    let currentListKey: "aliases" | null = null;

    for (const rawLine of fmLines) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;

      if (currentListKey === "aliases" && trimmed.startsWith("- ")) {
        const val = stripQuotes(trimmed.slice(2));
        if (val && !aliases.includes(val)) aliases.push(val);
        continue;
      }

      const kv = rawLine.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/);
      if (!kv) {
        currentListKey = null;
        continue;
      }

      const key = kv[1].toLowerCase();
      const rawVal = kv[2].trim();
      currentListKey = null;

      if (key === "title" && rawVal) {
        title = stripQuotes(rawVal);
      } else if (key === "description" && rawVal) {
        description = stripQuotes(rawVal);
      } else if (key === "aliases" || key === "tags") {
        if (!rawVal) {
          currentListKey = "aliases";
        } else if (rawVal.startsWith("[") && rawVal.endsWith("]")) {
          const inner = rawVal.slice(1, -1);
          for (const part of inner.split(",")) {
            const val = stripQuotes(part);
            if (val && !aliases.includes(val)) aliases.push(val);
          }
        } else {
          for (const part of rawVal.split(",")) {
            const val = stripQuotes(part);
            if (val && !aliases.includes(val)) aliases.push(val);
          }
        }
      }
    }
  }

  if (!title || !description) {
    const cleaned = cleanMarkdown(body);
    let activeFence: FenceState | null = null;
    for (const rawLine of cleaned.split("\n")) {
      const fenceResult = updateFenceState(activeFence, rawLine);
      if (fenceResult.isFenceLine) {
        activeFence = fenceResult.next;
        continue;
      }
      if (activeFence) continue;
      const line = rawLine.trim();
      if (!line) continue;

      const hMatch = line.match(/^#\s+(.+)$/);
      if (hMatch) {
        if (!title) title = hMatch[1].trim();
        continue;
      }
      if (/^#{2,6}\s+/.test(line) || line.startsWith("|") || line.startsWith("---")) {
        continue;
      }
      if (!description) {
        const plain = line.replace(/^[-*+]\s+/, "").trim();
        if (plain.length >= 4) {
          description = plain.length > 160 ? `${plain.slice(0, 157)}...` : plain;
        }
      }
      if (title && description) break;
    }
  }

  return { title, description, aliases };
}

/**
 * Linear-time replacement for `![alt](url)` to prevent regex backtracking on malformed markdown.
 */
function stripMarkdownImages(input: string): string {
  let out = "";
  let i = 0;
  const len = input.length;
  while (i < len) {
    const start = input.indexOf("![", i);
    if (start === -1) {
      out += input.slice(i);
      break;
    }
    const closeBracket = input.indexOf("](", start + 2);
    if (closeBracket === -1) {
      out += input.slice(i);
      break;
    }
    // Check there is no newline/closing bracket before "](" to keep match tight
    const alt = input.slice(start + 2, closeBracket);
    if (alt.includes("]") || alt.includes("\n")) {
      out += input.slice(i, start + 2);
      i = start + 2;
      continue;
    }
    const closeParen = input.indexOf(")", closeBracket + 2);
    if (closeParen === -1 || input.slice(closeBracket + 2, closeParen).includes("\n")) {
      out += input.slice(i, start + 2);
      i = start + 2;
      continue;
    }
    out += input.slice(i, start) + alt;
    i = closeParen + 1;
  }
  return out;
}

interface FenceState {
  char: "`" | "~";
  len: number;
}

function updateFenceState(current: FenceState | null, line: string): { next: FenceState | null; isFenceLine: boolean } {
  const match = line.match(/^[ \t]{0,3}(`{3,}|~{3,})([\s\S]*)$/);
  if (!match) {
    return { next: current, isFenceLine: false };
  }
  const fenceChar = match[1][0] as "`" | "~";
  const fenceLen = match[1].length;
  const rest = match[2] ?? "";

  if (!current) {
    // CommonMark: backtick fence info string cannot contain backticks
    if (fenceChar === "`" && rest.includes("`")) {
      return { next: null, isFenceLine: false };
    }
    return { next: { char: fenceChar, len: fenceLen }, isFenceLine: true };
  }

  if (current.char === fenceChar && fenceLen >= current.len && /^[ \t\r]*$/.test(rest)) {
    return { next: null, isFenceLine: true };
  }
  return { next: current, isFenceLine: false };
}

/**
 * Clean up markdown noise: remove binary images, HTML comments, and extra whitespace.
 */
export function cleanMarkdown(content: string): string {
  return stripMarkdownImages(
    // Remove HTML comments
    content.replace(/<!--[\s\S]*?-->/g, "")
  )
    // Remove consecutive empty lines (more than 2)
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export interface MarkdownChunkOptions {
  tokenEstimator?: TokenEstimatorFn;
  /**
   * Maximum tokens allowed per section chunk. Defaults to 800.
   * If a section's text exceeds this limit, it is cleanly split by paragraphs into sub-chunks.
   */
  maxSectionTokens?: number;
  /**
   * Number of overlap tokens to carry over from the end of the previous chunk when sub-chunking.
   * Defaults to 60.
   */
  overlapTokens?: number;
}

/**
 * Splits a markdown document into semantic sections based on Markdown Headings (#, ##, ###).
 * Preserves hierarchical breadcrumbs for context. Automatically splits oversized chapters into
 * paragraph-aligned sub-chunks with overlap.
 */
export function chunkMarkdown(
  filePath: string,
  content: string,
  optionsOrEstimator: TokenEstimatorFn | MarkdownChunkOptions = defaultTokenEstimator
): MarkdownSection[] {
  const tokenEstimator =
    typeof optionsOrEstimator === "function"
      ? optionsOrEstimator
      : optionsOrEstimator.tokenEstimator ?? defaultTokenEstimator;
  const maxSectionTokens =
    typeof optionsOrEstimator === "object" && optionsOrEstimator.maxSectionTokens !== undefined
      ? optionsOrEstimator.maxSectionTokens
      : 800;
  const overlapTokens =
    typeof optionsOrEstimator === "object" && optionsOrEstimator.overlapTokens !== undefined
      ? optionsOrEstimator.overlapTokens
      : 60;

  const cleaned = cleanMarkdown(content);
  const lines = cleaned.split("\n");
  const sections: MarkdownSection[] = [];

  const headingStack: Array<{ heading: string; level: number }> = [];
  let currentHeading = "Overview";
  let currentLevel = 1;
  let currentLines: string[] = [];

  const flush = () => {
    const text = currentLines.join("\n").trim();
    if (text.length > 0) {
      const breadcrumbs = [filePath, ...headingStack.map((h) => h.heading)];
      const headingTitle = breadcrumbs.join(" > ");
      const rawTokens = tokenEstimator(`${headingTitle}\n${text}`);

      if (rawTokens <= maxSectionTokens) {
        sections.push({
          heading: headingTitle,
          level: currentLevel,
          breadcrumbs,
          content: text,
          tokens: rawTokens,
        });
      } else {
        // Sub-chunk oversized section by paragraphs
        const paragraphs = text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
        const subChunks: string[] = [];
        let currentSubParagraphs: string[] = [];
        let currentTokens = 0;

        for (const p of paragraphs) {
          const pTokens = tokenEstimator(p);
          if (currentTokens + pTokens > maxSectionTokens && currentSubParagraphs.length > 0) {
            subChunks.push(currentSubParagraphs.join("\n\n"));
            // Keep overlap if configured
            if (overlapTokens > 0 && currentSubParagraphs.length > 0) {
              const lastP = currentSubParagraphs[currentSubParagraphs.length - 1];
              if (tokenEstimator(lastP) <= overlapTokens) {
                currentSubParagraphs = [lastP, p];
                currentTokens = tokenEstimator(lastP) + pTokens;
                continue;
              }
            }
            currentSubParagraphs = [p];
            currentTokens = pTokens;
          } else {
            currentSubParagraphs.push(p);
            currentTokens += pTokens;
          }
        }

        if (currentSubParagraphs.length > 0) {
          subChunks.push(currentSubParagraphs.join("\n\n"));
        }

        const totalParts = subChunks.length;
        for (let idx = 0; idx < totalParts; idx++) {
          const partIndex = idx + 1;
          const subHeadingTitle = totalParts > 1 ? `${headingTitle} (Part ${partIndex}/${totalParts})` : headingTitle;
          const subContent = subChunks[idx];
          const subTokens = tokenEstimator(`${subHeadingTitle}\n${subContent}`);
          sections.push({
            heading: subHeadingTitle,
            level: currentLevel,
            breadcrumbs: [
              filePath,
              ...headingStack.map((h) => h.heading),
              ...(totalParts > 1 ? [`${currentHeading} (Part ${partIndex})`] : []),
            ],
            content: subContent,
            tokens: subTokens,
          });
        }
      }
    }
    currentLines = [];
  };

  const headingRegex = /^(#{1,6})\s+(.+)$/;
  let activeFence: FenceState | null = null;

  for (const line of lines) {
    const fenceResult = updateFenceState(activeFence, line);
    if (fenceResult.isFenceLine) {
      activeFence = fenceResult.next;
      currentLines.push(line);
      continue;
    }

    if (!activeFence) {
      const match = line.match(headingRegex);
      if (match) {
        flush();
        const level = match[1].length;
        const headingText = match[2].trim();

        // Adjust heading hierarchy stack
        while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= level) {
          headingStack.pop();
        }
        headingStack.push({ heading: headingText, level });

        currentHeading = headingText;
        currentLevel = level;
        continue;
      }
    }
    currentLines.push(line);
  }

  flush();

  // If no sections were extracted (e.g. no headings), split into overview section(s)
  if (sections.length === 0 && cleaned.length > 0) {
    currentLines = lines;
    currentHeading = filePath.split("/").pop() || filePath;
    flush();
  }

  return sections;
}

/**
 * Generates a lightweight Table of Contents (TOC) for a markdown file.
 */
export function extractMarkdownTOC(filePath: string, content: string): DocumentTOC {
  const lines = content.split("\n");
  const headings: Array<{ heading: string; level: number }> = [];
  let title = filePath;

  const headingRegex = /^(#{1,4})\s+(.+)$/;
  let activeFence: FenceState | null = null;

  for (const line of lines) {
    const fenceResult = updateFenceState(activeFence, line);
    if (fenceResult.isFenceLine) {
      activeFence = fenceResult.next;
      continue;
    }

    if (!activeFence) {
      const match = line.match(headingRegex);
      if (match) {
        const level = match[1].length;
        const text = match[2].trim();
        if (level === 1 && title === filePath) {
          title = text;
        }
        headings.push({ heading: text, level });
      }
    }
  }

  return {
    filePath,
    title,
    headings,
  };
}
