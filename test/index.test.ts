import { describe, it, expect } from "vitest";
import { VERSION } from "../src/index.js";

describe("AI Session SDK Package", () => {
  it("exports VERSION", () => {
    expect(VERSION).toBe("1.0.0");
  });
});
