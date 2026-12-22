import { describe, it, expect } from "vitest";
import {
  normalizeTagName,
  parseScopedTag,
  resolveSessionTags,
  normalizeKeywords,
  extractQueryKeywords,
  computeKeywordJaccard,
  computeTextBigramOverlap,
} from "../../src/memory/tag-utils.js";
import { InvalidRequestError } from "../../src/types/errors.js";

describe("tag-utils", () => {
  describe("normalizeTagName", () => {
    it("normalizes casing and whitespace", () => {
      expect(normalizeTagName("  Coding_TS-1.0 ")).toBe("coding_ts-1.0");
      expect(normalizeTagName("中文标签")).toBe("中文标签");
    });

    it("rejects empty, overly long, traversal, and illegal characters", () => {
      expect(() => normalizeTagName("")).toThrow(InvalidRequestError);
      expect(() => normalizeTagName("   ")).toThrow(InvalidRequestError);
      expect(() => normalizeTagName("a".repeat(65))).toThrow(InvalidRequestError);
      expect(() => normalizeTagName("..")).toThrow(InvalidRequestError);
      expect(() => normalizeTagName("foo..bar")).toThrow(InvalidRequestError);
      expect(() => normalizeTagName("foo/bar")).toThrow(InvalidRequestError);
      expect(() => normalizeTagName("foo;drop")).toThrow(InvalidRequestError);
      expect(() => normalizeTagName("foo bar")).toThrow(InvalidRequestError);
      expect(() => normalizeTagName("foo:bar")).toThrow(InvalidRequestError);
    });
  });

  describe("parseScopedTag", () => {
    it("binds bare tags to current user private scope", () => {
      const parsed = parseScopedTag("coding", "u1");
      expect(parsed).toEqual({
        raw: "coding",
        scope: "user:u1",
        scopeType: "user",
        scopeId: "u1",
        tag: "coding",
        isShared: false,
      });
    });

    it("accepts explicit self user scope", () => {
      const parsed = parseScopedTag("user:U1:prefs", "u1");
      expect(parsed.scope).toBe("user:u1");
      expect(parsed.tag).toBe("prefs");
      expect(parsed.isShared).toBe(false);
    });

    it("denies cross-tenant user scope access", () => {
      expect(() => parseScopedTag("user:other_user:secret", "u1")).toThrow(InvalidRequestError);
    });

    it("parses shared, org, project, and team scopes", () => {
      expect(parseScopedTag("shared:company-sop", "u1")).toEqual({
        raw: "shared:company-sop",
        scope: "shared",
        scopeType: "shared",
        tag: "company-sop",
        isShared: true,
      });
      expect(parseScopedTag("project:CRM:rules", "u1")).toEqual({
        raw: "project:CRM:rules",
        scope: "project:crm",
        scopeType: "project",
        scopeId: "crm",
        tag: "rules",
        isShared: true,
      });
      expect(parseScopedTag("org:acme:faq", "u1").scope).toBe("org:acme");
      expect(parseScopedTag("team:backend:runbook", "u1").scope).toBe("team:backend");
    });

    it("rejects malformed scoped tags", () => {
      expect(() => parseScopedTag("unknown:a:b", "u1")).toThrow(InvalidRequestError);
      expect(() => parseScopedTag("shared:a:b", "u1")).toThrow(InvalidRequestError);
      expect(() => parseScopedTag("project:onlyone", "u1")).toThrow(InvalidRequestError);
    });
  });

  describe("resolveSessionTags", () => {
    it("enforces allowSharedWrite: false by default", () => {
      expect(() =>
        resolveSessionTags("u1", {
          tags: ["shared:global", "personal"],
        })
      ).toThrow(InvalidRequestError);

      // Read shared + write private is allowed!
      const resolved = resolveSessionTags("u1", {
        readTags: ["shared:company-sop", "project:crm:notes", "personal"],
        writeTags: ["personal"],
      });
      expect(resolved.readTags).toHaveLength(3);
      expect(resolved.writeTags).toHaveLength(1);
      expect(resolved.writeTags[0].scope).toBe("user:u1");
    });

    it("allows shared writes when explicitly opted in", () => {
      const resolved = resolveSessionTags("u1", {
        tags: ["shared:team-kb"],
        allowSharedWrite: true,
      });
      expect(resolved.writeTags[0].isShared).toBe(true);
    });

    it("deduplicates equivalent tags and enforces maxTags", () => {
      const resolved = resolveSessionTags("u1", {
        tags: ["coding", "user:u1:coding", "Coding"],
      });
      expect(resolved.readTags).toHaveLength(1);

      const tooMany = Array.from({ length: 21 }, (_, i) => `tag_${i}`);
      expect(() => resolveSessionTags("u1", { tags: tooMany })).toThrow(InvalidRequestError);
    });
  });

  describe("normalizeKeywords & extractQueryKeywords", () => {
    it("normalizes, deduplicates, filters stopwords, and preserves technical identifiers", () => {
      const kws = normalizeKeywords([
        "  ERR_SQLITE_BUSY! ",
        "SKU-9021",
        "the",
        "我们",
        "暗黑模式",
        "暗黑模式",
        "a",
        "退款",
      ]);
      expect(kws).toEqual(["err_sqlite_busy", "sku-9021", "暗黑模式", "退款"]);
    });

    it("extracts CJK 2-grams/3-grams and identifiers from natural-language query", () => {
      const kws = extractQueryKeywords("上次退款报错 ERR_SQLITE_BUSY 怎么处理？");
      expect(kws).toContain("err_sqlite_busy");
      expect(kws).toContain("退款");
      expect(kws).toContain("报错");
    });

    it("computes Jaccard and bigram overlap accurately", () => {
      expect(computeKeywordJaccard(["a", "b", "c"], ["a", "b", "c", "d"])).toBeCloseTo(0.75);
      expect(computeTextBigramOverlap("用户偏好暗黑模式", "用户偏好暗黑主题")).toBeGreaterThan(0.5);
    });
  });
});
