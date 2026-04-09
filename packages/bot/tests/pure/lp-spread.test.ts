import { describe, it, expect } from "vitest";
import { isMidpointSafeToQuote } from "../../src/pure/lp-spread";

describe("isMidpointSafeToQuote", () => {
  it("returns true for midpoints well within range", () => {
    expect(isMidpointSafeToQuote(0.5)).toBe(true);
    expect(isMidpointSafeToQuote(0.3)).toBe(true);
    expect(isMidpointSafeToQuote(0.7)).toBe(true);
  });

  it("returns true at the lower boundary (0.10)", () => {
    expect(isMidpointSafeToQuote(0.10)).toBe(true);
  });

  it("returns true at the upper boundary (0.90)", () => {
    expect(isMidpointSafeToQuote(0.90)).toBe(true);
  });

  it("returns false just below the lower boundary", () => {
    expect(isMidpointSafeToQuote(0.09)).toBe(false);
  });

  it("returns false just above the upper boundary", () => {
    expect(isMidpointSafeToQuote(0.91)).toBe(false);
  });
});
