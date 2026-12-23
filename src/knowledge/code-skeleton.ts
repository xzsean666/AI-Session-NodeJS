interface BraceScanState {
  inBlockComment: boolean;
  quote: "'" | '"' | "`" | null;
  templateExprDepths: number[];
}

function createBraceScanState(): BraceScanState {
  return { inBlockComment: false, quote: null, templateExprDepths: [] };
}

/**
 * Counts net `{` minus `}` delta in `str` while ignoring braces inside
 * single/double/template strings and `//` or `/* ... *\/` comments.
 * Handles multi-line comments/strings and `${...}` template interpolations via `state`.
 */
function countBraces(str: string, state: BraceScanState = createBraceScanState()): number {
  let diff = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    const next = str[i + 1];

    if (state.inBlockComment) {
      if (ch === "*" && next === "/") {
        state.inBlockComment = false;
        i++;
      }
      continue;
    }

    if (state.quote !== null) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (state.quote === "`" && ch === "$" && next === "{") {
        // Enter template expression interpolation
        state.templateExprDepths.push(0);
        state.quote = null;
        i++;
        continue;
      }
      if (ch === state.quote) {
        state.quote = null;
      }
      continue;
    }

    if (ch === "/" && next === "/") {
      // Rest of line is a line comment
      break;
    }
    if (ch === "/" && next === "*") {
      state.inBlockComment = true;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      state.quote = ch;
      continue;
    }

    if (ch === "{") {
      if (state.templateExprDepths.length > 0) {
        state.templateExprDepths[state.templateExprDepths.length - 1]++;
      } else {
        diff++;
      }
    } else if (ch === "}") {
      if (state.templateExprDepths.length > 0) {
        const top = state.templateExprDepths[state.templateExprDepths.length - 1];
        if (top === 0) {
          state.templateExprDepths.pop();
          state.quote = "`";
        } else {
          state.templateExprDepths[state.templateExprDepths.length - 1] = top - 1;
        }
      } else {
        diff--;
      }
    }
  }
  return diff;
}

/**
 * Extracts TypeScript / JavaScript definitions (interfaces, types, exported classes/functions)
 * and preserves class method/property signatures while removing implementation bodies to save up to 80% token space.
 */
export function extractCodeSkeleton(filePath: string, source: string): string {
  const ext = filePath.toLowerCase();
  const isTsOrJs =
    ext.endsWith(".ts") ||
    ext.endsWith(".tsx") ||
    ext.endsWith(".js") ||
    ext.endsWith(".mjs") ||
    ext.endsWith(".cjs");

  if (!isTsOrJs) {
    return source;
  }

  const lines = source.split("\n");
  const resultLines: string[] = [];
  let inDocComment = false;
  let braceDepth = 0;
  let capturingInterface = false;
  let capturingClass = false;
  let classBraceDepth = 0;
  let braceState = createBraceScanState();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    // 1. Preserve JSDoc comments
    if (trimmed.startsWith("/**")) {
      inDocComment = true;
      resultLines.push(line);
      if (trimmed.endsWith("*/")) {
        inDocComment = false;
      }
      continue;
    }
    if (inDocComment) {
      resultLines.push(line);
      if (trimmed.endsWith("*/")) {
        inDocComment = false;
      }
      continue;
    }

    // 2. Preserve imports/exports/types/interfaces
    if (
      trimmed.startsWith("import ") ||
      trimmed.startsWith("export type ") ||
      trimmed.startsWith("export interface ") ||
      trimmed.startsWith("type ") ||
      trimmed.startsWith("interface ")
    ) {
      resultLines.push(line);
      const lineBraceState = createBraceScanState();
      const net = countBraces(line, lineBraceState);
      if (net > 0 || lineBraceState.inBlockComment || lineBraceState.quote !== null) {
        capturingInterface = true;
        braceDepth = net;
        braceState = lineBraceState;
      }
      continue;
    }

    if (capturingInterface) {
      resultLines.push(line);
      braceDepth += countBraces(line, braceState);
      if (braceDepth <= 0 && !braceState.inBlockComment && braceState.quote === null) {
        capturingInterface = false;
        braceDepth = 0;
        braceState = createBraceScanState();
      }
      continue;
    }

    // 3. Class definitions: preserve class header and method signatures, omit bodies
    if (
      trimmed.startsWith("export class ") ||
      trimmed.startsWith("export abstract class ") ||
      trimmed.startsWith("export default class ") ||
      (!capturingClass && trimmed.startsWith("class "))
    ) {
      const lineBraceState = createBraceScanState();
      const net = countBraces(line, lineBraceState);
      if (net > 0 || trimmed.includes("{")) {
        capturingClass = true;
        classBraceDepth = net;
        braceState = lineBraceState;
        resultLines.push(line.split("{")[0].trimEnd() + " {");
      } else {
        resultLines.push(line);
      }
      continue;
    }

    if (capturingClass) {
      const netBraces = countBraces(line, braceState);
      classBraceDepth += netBraces;

      if (classBraceDepth <= 0 && !braceState.inBlockComment && braceState.quote === null) {
        capturingClass = false;
        classBraceDepth = 0;
        braceState = createBraceScanState();
        resultLines.push("}");
        continue;
      }

      // Check for class members (methods, properties, constructor)
      if (
        trimmed.startsWith("constructor") ||
        trimmed.startsWith("public ") ||
        trimmed.startsWith("private ") ||
        trimmed.startsWith("protected ") ||
        trimmed.startsWith("static ") ||
        trimmed.startsWith("async ") ||
        trimmed.startsWith("get ") ||
        trimmed.startsWith("set ") ||
        trimmed.startsWith("readonly ") ||
        /^[a-zA-Z_$][a-zA-Z0-9_$]*\s*\(/.test(trimmed)
      ) {
        if (trimmed.endsWith(";")) {
          resultLines.push(line);
        } else if (trimmed.includes("{")) {
          const sig = line.split("{")[0].trimEnd();
          resultLines.push(`${sig} { /* ... */ }`);
        } else {
          resultLines.push(line);
        }
      }
      continue;
    }

    // 4. Standalone exported functions or constants
    if (
      trimmed.startsWith("export function ") ||
      trimmed.startsWith("export async function ") ||
      trimmed.startsWith("export const ") ||
      trimmed.startsWith("export let ") ||
      trimmed.startsWith("export var ")
    ) {
      if (trimmed.endsWith(";")) {
        resultLines.push(line);
      } else if (trimmed.includes("{")) {
        const decl = line.split("{")[0].trimEnd();
        resultLines.push(`${decl} { /* implementation omitted */ }`);
      } else {
        resultLines.push(line);
      }
      continue;
    }
  }

  const skeleton = resultLines.join("\n").trim();
  return skeleton.length > 0 ? skeleton : source;
}
