import type { ImageUrlContentPart } from "../types/message.js";

export interface ParsedDataUrl {
  mimeType: string;
  data: string;
}

/**
 * Parses a base64 `data:` URI leniently (handles uppercase prefixes, optional `;charset=...`
 * parameters, and embedded whitespace/newlines inside base64 payloads).
 * Returns `null` if the URL is not a valid base64 data URI.
 */
export function parseDataUrl(url: string): ParsedDataUrl | null {
  if (!url || typeof url !== "string") return null;
  if (!/^data:/i.test(url)) return null;
  const commaIdx = url.indexOf(",");
  if (commaIdx === -1) return null;

  const header = url.slice(5, commaIdx);
  if (!/;base64\b/i.test(header)) return null;

  const mimePart = header.split(";")[0]?.trim().toLowerCase() || "application/octet-stream";
  const data = url.slice(commaIdx + 1).replace(/\s+/g, "");
  if (!data) return null;

  return {
    mimeType: mimePart,
    data,
  };
}

/**
 * Pure runtime-agnostic `Uint8Array` → base64 encoder (safe for Node.js, Browsers,
 * Deno, and Cloudflare Workers without requiring `node:buffer`).
 */
export function bytesToBase64(bytes: Uint8Array): string {
  if (bytes.length === 0) return "";
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "";
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < len ? bytes[i + 1] : 0;
    const b2 = i + 2 < len ? bytes[i + 2] : 0;
    const triplet = (b0 << 16) | (b1 << 8) | b2;
    out += chars[(triplet >> 18) & 63];
    out += chars[(triplet >> 12) & 63];
    out += i + 1 < len ? chars[(triplet >> 6) & 63] : "=";
    out += i + 2 < len ? chars[triplet & 63] : "=";
  }
  return out;
}

/**
 * Builds a unified `ImageUrlContentPart` from a remote URL, base64 `data:` URI,
 * or raw `Uint8Array` bytes (automatically translated by OpenAI, Anthropic, and Gemini providers).
 */
export function createImagePart(
  input: string | Uint8Array,
  options?: { mimeType?: string; detail?: "auto" | "low" | "high" }
): ImageUrlContentPart {
  const url =
    typeof input === "string"
      ? input
      : `data:${options?.mimeType ?? "image/png"};base64,${bytesToBase64(input)}`;

  return {
    type: "image_url",
    image_url: options?.detail ? { url, detail: options.detail } : { url },
  };
}
