import { describe, it, expect } from "vitest";
import {
  normalizeTagName,
  parseScopedTag,
  formatScopedTag,
  resolveSessionTags,
  normalizeKeywords,
  extractQueryKeywords,
  isStopword,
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

    it("covers boundary conditions for tag names, scoped formats, session tags, keywords, and similarity helpers", () => {
      // Exact 64-char tag accepted; 65 rejected; single dot and non-string rejected
      expect(normalizeTagName("a".repeat(64))).toBe("a".repeat(64));
      expect(() => normalizeTagName(".")).toThrow(InvalidRequestError);
      expect(() => normalizeTagName(123 as unknown as string)).toThrow(InvalidRequestError);

      // Empty tag / userId rejected; case-insensitive prefixes normalized
      expect(() => parseScopedTag("", "u1")).toThrow(InvalidRequestError);
      expect(() => parseScopedTag("coding", "")).toThrow(InvalidRequestError);
      expect(parseScopedTag("SHARED:Rules", "u1").scope).toBe("shared");
      expect(parseScopedTag("USER:U1:Prefs", "u1").scope).toBe("user:u1");
      expect(() => parseScopedTag("user:u1:a:b", "u1")).toThrow(InvalidRequestError);
      expect(() => parseScopedTag("org:onlyone", "u1")).toThrow(InvalidRequestError);
      expect(() => parseScopedTag("team:onlyone", "u1")).toThrow(InvalidRequestError);
      expect(formatScopedTag("user:u1", "coding")).toBe("user:u1:coding");

      // resolveSessionTags defaultTags, fallback ["default"], empty arrays, maxTags boundary, invalid array
      expect(resolveSessionTags("u1", {}).readTags.map((t) => t.tag)).toEqual(["default"]);
      expect(resolveSessionTags("u1", { defaultTags: ["global"] }).writeTags.map((t) => t.tag)).toEqual(["global"]);
      expect(resolveSessionTags("u1", { readTags: [], writeTags: [] })).toEqual({
        readTags: [],
        writeTags: [],
      });
      expect(resolveSessionTags("u1", { tags: Array.from({ length: 20 }, (_, i) => `t${i}`) }).readTags).toHaveLength(20);
      expect(() => resolveSessionTags("u1", { readTags: "coding" as unknown as string[] })).toThrow(InvalidRequestError);

      // normalizeKeywords edge cases & overrides
      expect(normalizeKeywords([])).toEqual([]);
      expect(normalizeKeywords(["ok", 42 as unknown as string, "a", "abcde", "valid1", "valid2"], {
        minLength: 3,
        maxLength: 5,
        maxCount: 2,
      })).toEqual(["abcde"]);
      expect(isStopword("The")).toBe(true);
      expect(isStopword("谢谢")).toBe(true);
      expect(isStopword("sqlite")).toBe(false);

      // extractQueryKeywords noise/empty/single-CJK & cap
      expect(extractQueryKeywords("")).toEqual([]);
      expect(extractQueryKeywords("!!! ??? ...")).toEqual([]);
      expect(extractQueryKeywords("你好 谢谢")).toEqual([]);
      expect(extractQueryKeywords("我")).toEqual([]);
      expect(extractQueryKeywords("人工智能大模型检索增强生成系统优化架构设计方案", { maxCount: 6 })).toHaveLength(6);

      // Japanese Han + Katakana runs & stopwords
      expect(isStopword("です")).toBe(true);
      expect(isStopword("お願いします")).toBe(true);
      const jaKws = extractQueryKeywords("ラーメンのメニューを予約したいです");
      expect(jaKws).toContain("ラーメン");
      expect(jaKws).toContain("メニュー");
      expect(jaKws).toContain("予約");
      expect(jaKws).not.toContain("です");

      // Similarity edge cases
      expect(computeKeywordJaccard([], [])).toBe(1);
      expect(computeKeywordJaccard(["a"], [])).toBe(0);
      expect(computeKeywordJaccard(["a"], ["b"])).toBe(0);
      expect(computeTextBigramOverlap("", "")).toBe(1);
      expect(computeTextBigramOverlap("abc", "")).toBe(0);
      expect(computeTextBigramOverlap("a", "b")).toBe(0);
      expect(computeTextBigramOverlap("Hello  World", "hello world")).toBe(1);
    });

    it("distributes keyword budget across multi-clause CJK queries without starving later clauses", () => {
      const longQuery =
        "我明天要去东京吃饭，帮我用日语写一句简短的餐厅留言，包含用餐时希望店家注意的事项和座位要求。不要编造个人信息，也不要实际发送。";
      const kws = extractQueryKeywords(longQuery, { maxCount: 32 });
      expect(kws).toContain("东京");
      expect(kws).toContain("座位");
      expect(kws).toContain("餐厅");
    });
  });
});
