/**
 * Regression test for the PostOnly field-name bug (Varillas/Mena incident).
 *
 * Polymarket's REST API expects the camelCase key `postOnly` in the order body.
 * We previously sent snake_case `post_only`, which the exchange silently
 * ignored — meaning every order we placed was effectively non-postOnly and
 * could match as a TAKER if the book crossed before the POST landed. This is
 * the root cause of the unintended taker fill on the Varillas/Mena market.
 *
 * The Polymarket clob-client TypeScript source confirms the camelCase schema:
 *   { order, owner, orderType, deferExec, postOnly }
 *
 * This test is intentionally a static source-level assertion: spinning up the
 * full http-clob adapter requires deriving L2 credentials over multiple HTTP
 * round-trips, which is overkill for verifying a single field name. Catching
 * the regression at the source level is faster and equally definitive.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const HTTP_CLOB_PATH = join(__dirname, "../../src/adapters/http-clob.ts");

describe("http-clob: PostOnly field name (regression)", () => {
  const source = readFileSync(HTTP_CLOB_PATH, "utf8");

  it("uses camelCase `postOnly` in the order placement body", () => {
    // Both the single (`postOrder`) and batch (`postOrders`) paths must emit
    // the camelCase key.
    const camelCaseHits = source.match(/\{\s*postOnly:\s*true\s*\}/g) ?? [];
    expect(camelCaseHits.length).toBeGreaterThanOrEqual(2);
  });

  it("never emits snake_case `post_only` in the order placement body", () => {
    // Match `post_only:` as it would appear in a JS object literal we send to
    // the API. Internal field names (req.postOnly, batch[i]?.postOnly) are
    // unaffected because they don't use snake_case.
    const snakeCaseHits = source.match(/\bpost_only\s*:/g) ?? [];
    expect(snakeCaseHits).toHaveLength(0);
  });
});
