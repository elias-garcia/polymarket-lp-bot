/**
 * Integration tests for `reconcileOrphanOrders` — the periodic
 * runtime sweep that cancels orders live on Polymarket but missing
 * from the bot's tracked-orderId set.
 *
 * Pure helper math (`findOrphanOrders`) is covered separately in
 * `tests/pure/orphan-orders.test.ts`. This file pins down the
 * impure orchestration: state assembly, unit normalization,
 * concurrent-tick guard, error handling, telegram firing.
 *
 * Each fix from the pre-push audit gets a regression test below.
 * If any of these fail in the future, the corresponding bug has
 * been re-introduced.
 */

import { describe, it, expect, vi } from "vitest";
import { reconcileOrphanOrders } from "../../src/core/reconciler";
import type { OpenOrder } from "../../src/adapters/http-clob";

const NOW_SEC = 1_730_000_000;

function makeLog() {
  const log = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    flush: vi.fn(async () => {}),
    child: () => log,
  } as const;
  return log as unknown as Parameters<typeof reconcileOrphanOrders>[0]["log"];
}

function makeNotifier() {
  const notify = vi.fn(async () => {});
  return {
    notify,
    adapter: { notify } as unknown as Parameters<typeof reconcileOrphanOrders>[0]["notifier"],
  };
}

function makeClob(open: ReadonlyArray<Partial<OpenOrder>> = []) {
  const getOpenOrders = vi.fn(async () => open);
  const cancelOrders = vi.fn(async (ids: ReadonlyArray<string>) => ({
    cancelled: [...ids],
    failed: [] as string[],
  }));
  return {
    getOpenOrders,
    cancelOrders,
    adapter: { getOpenOrders, cancelOrders } as unknown as Parameters<typeof reconcileOrphanOrders>[0]["clob"],
  };
}

function makeDb() {
  const insertOrderCancelledEvent = vi.fn(async () => {});
  return {
    insertOrderCancelledEvent,
    adapter: { insertOrderCancelledEvent } as unknown as Parameters<typeof reconcileOrphanOrders>[0]["db"],
  };
}

/**
 * Build a fake StateStore exposing whatever shape the reconciler
 * reads. We only touch `marketConfigs` and `markets[*].activeOrders`,
 * so the rest can be stubbed empty.
 */
function makeStore(opts: {
  marketConfigs: Record<string, unknown>;
  markets: Record<string, { activeOrders: Record<string, unknown> }>;
}) {
  const state = {
    markets: opts.markets,
    marketConfigs: opts.marketConfigs,
    openPositions: {},
  };
  return {
    getState: () => state,
  } as unknown as Parameters<typeof reconcileOrphanOrders>[0]["store"];
}

function openOrder(id: string, ageSec: number, market: string = "0xmarket1"): OpenOrder {
  return {
    id,
    market,
    tokenId: "tok_" + id,
    side: "BUY",
    originalSize: 100,
    sizeMatched: 0,
    price: 0.5,
    orderType: "GTC",
    createdAt: NOW_SEC - ageSec,
  };
}

function deps(overrides: {
  store?: ReturnType<typeof makeStore>;
  clob?: ReturnType<typeof makeClob>;
  db?: ReturnType<typeof makeDb>;
  notifier?: ReturnType<typeof makeNotifier>;
  log?: ReturnType<typeof makeLog>;
  getUnwindPassiveAskIds?: () => ReadonlySet<string>;
}) {
  return {
    clob: overrides.clob?.adapter ?? makeClob([]).adapter,
    store: overrides.store ?? makeStore({ marketConfigs: { "0xmarket1": {} }, markets: { "0xmarket1": { activeOrders: {} } } }),
    db: overrides.db?.adapter ?? makeDb().adapter,
    log: overrides.log ?? makeLog(),
    notifier: overrides.notifier?.adapter ?? makeNotifier().adapter,
    getUnwindPassiveAskIds: overrides.getUnwindPassiveAskIds ?? (() => new Set()),
    nowSec: () => NOW_SEC,
  };
}

describe("reconcileOrphanOrders — boot warmup guard", () => {
  it("skips entirely when marketConfigs is empty", async () => {
    const clob = makeClob([openOrder("anything", 600)]);
    const store = makeStore({ marketConfigs: {}, markets: {} });
    await reconcileOrphanOrders(deps({ clob, store }));
    expect(clob.getOpenOrders).not.toHaveBeenCalled();
    expect(clob.cancelOrders).not.toHaveBeenCalled();
  });
});

describe("reconcileOrphanOrders — happy path", () => {
  it("noops when every open order is tracked under an active market", async () => {
    const clob = makeClob([openOrder("o1", 600), openOrder("o2", 600)]);
    const store = makeStore({
      marketConfigs: { "0xmarket1": {} },
      markets: { "0xmarket1": { activeOrders: { o1: {}, o2: {} } } },
    });
    const notifier = makeNotifier();
    await reconcileOrphanOrders(deps({ clob, store, notifier }));
    expect(clob.getOpenOrders).toHaveBeenCalledTimes(1);
    expect(clob.cancelOrders).not.toHaveBeenCalled();
    expect(notifier.notify).not.toHaveBeenCalled();
  });
});

describe("reconcileOrphanOrders — orphan detection", () => {
  it("flags cross-market orphan: order's market not in marketConfigs", async () => {
    const clob = makeClob([openOrder("orphan1", 600, "0xremoved_market")]);
    const store = makeStore({
      marketConfigs: { "0xmarket1": {} },
      markets: {
        "0xmarket1": { activeOrders: {} },
        // The removed market lingers in state.markets (phase=DISABLED) per
        // reduceMarketRemoved, but it's stripped from marketConfigs.
        "0xremoved_market": { activeOrders: {} },
      },
    });
    const notifier = makeNotifier();
    await reconcileOrphanOrders(deps({ clob, store, notifier }));
    expect(clob.cancelOrders).toHaveBeenCalledWith(["orphan1"]);
    expect(notifier.notify).toHaveBeenCalledTimes(1);
  });

  it("flags same-market orphan: market is tracked but the orderId isn't in activeOrders", async () => {
    // Yesterday's failure mode: cancel returned 'success', local
    // state dropped the orderId, but the order is still live on
    // Polymarket. Market is still active.
    const clob = makeClob([openOrder("ghost", 600, "0xmarket1")]);
    const store = makeStore({
      marketConfigs: { "0xmarket1": {} },
      markets: { "0xmarket1": { activeOrders: { /* "ghost" deliberately missing */ } } },
    });
    await reconcileOrphanOrders(deps({ clob, store }));
    expect(clob.cancelOrders).toHaveBeenCalledWith(["ghost"]);
  });

  it("REGRESSION (audit fix #2): DISABLED-market activeOrders are NOT trusted", async () => {
    // reduceMarketRemoved keeps state.markets[m] around with stale
    // activeOrders if the cancel-on-removal failed. Trusting them
    // would defeat the orphan sweep — the very orderIds we want to
    // catch would appear as 'tracked'. The fix restricts the
    // tracked set to markets present in marketConfigs; this test
    // pins that down.
    const clob = makeClob([openOrder("stuck_in_disabled", 600, "0xremoved_market")]);
    const store = makeStore({
      marketConfigs: { "0xmarket1": {} },
      markets: {
        "0xmarket1": { activeOrders: {} },
        "0xremoved_market": {
          // The cancel-on-removal failed; the orderId is still in
          // activeOrders but the market is no longer in marketConfigs.
          activeOrders: { stuck_in_disabled: {} },
        },
      },
    });
    await reconcileOrphanOrders(deps({ clob, store }));
    expect(clob.cancelOrders).toHaveBeenCalledWith(["stuck_in_disabled"]);
  });

  it("does NOT flag tracked unwind passive ASKs (separate ownership from LP activeOrders)", async () => {
    // Passive ASK is owned by the unwind engine, not in
    // state.markets[*].activeOrders. The reconciler asks the unwind
    // engine via getUnwindPassiveAskIds.
    const clob = makeClob([openOrder("unwind_ask", 600)]);
    const store = makeStore({
      marketConfigs: { "0xmarket1": {} },
      markets: { "0xmarket1": { activeOrders: {} } },
    });
    await reconcileOrphanOrders(deps({
      clob, store,
      getUnwindPassiveAskIds: () => new Set(["unwind_ask"]),
    }));
    expect(clob.cancelOrders).not.toHaveBeenCalled();
  });

  it("suppresses orders within the grace window (in-flight POST race)", async () => {
    // Order on Polymarket but createdAt < 60s ago — assume it's in
    // flight from a recent POST whose state update hasn't landed yet.
    const clob = makeClob([openOrder("just_placed", 30 /* sec ago */, "0xmarket1")]);
    const store = makeStore({
      marketConfigs: { "0xmarket1": {} },
      markets: { "0xmarket1": { activeOrders: {} } },
    });
    await reconcileOrphanOrders(deps({ clob, store }));
    expect(clob.cancelOrders).not.toHaveBeenCalled();
  });
});

describe("reconcileOrphanOrders — REGRESSION (audit fix #1): createdAt unit normalization", () => {
  it("treats a millisecond-encoded createdAt correctly", async () => {
    // Polymarket's CLOB documents created_at as a Unix timestamp
    // but doesn't pin the unit; the dry-run adapter writes ms. If
    // the reconciler treated ms as sec, nowSec − ms_value would be
    // hugely negative, the grace check (negative < 60) would always
    // be true, and orphans would NEVER be flagged. The fix
    // auto-detects (>1e12 → ms, divide by 1000).
    //
    // Build an order with createdAt in MILLISECONDS, 10 minutes old.
    // 10 min * 60 * 1000 = 600_000 ms. NOW_MS = NOW_SEC * 1000.
    const NOW_MS = NOW_SEC * 1000;
    const orderMs: OpenOrder = {
      ...openOrder("stale_in_ms", 0),
      createdAt: NOW_MS - 600_000, // 10 min ago in ms
    };
    const clob = makeClob([orderMs]);
    const store = makeStore({
      marketConfigs: { "0xmarket1": {} },
      markets: { "0xmarket1": { activeOrders: {} } },
    });
    await reconcileOrphanOrders(deps({ clob, store }));
    // Should be flagged as orphan despite its ms-encoded createdAt.
    expect(clob.cancelOrders).toHaveBeenCalledWith(["stale_in_ms"]);
  });

  it("still treats second-encoded createdAt correctly (the documented unit)", async () => {
    const orderSec: OpenOrder = {
      ...openOrder("stale_in_sec", 0),
      createdAt: NOW_SEC - 600, // 10 min ago in sec
    };
    const clob = makeClob([orderSec]);
    const store = makeStore({
      marketConfigs: { "0xmarket1": {} },
      markets: { "0xmarket1": { activeOrders: {} } },
    });
    await reconcileOrphanOrders(deps({ clob, store }));
    expect(clob.cancelOrders).toHaveBeenCalledWith(["stale_in_sec"]);
  });
});

describe("reconcileOrphanOrders — REGRESSION (audit fix #3): concurrent-tick guard", () => {
  it("a second call while the first is in flight short-circuits without making CLOB calls", async () => {
    // Block the first getOpenOrders on a manually-resolved promise.
    // Fire a second reconcile while it's pending — must skip.
    let resolveFirst: ((v: ReadonlyArray<OpenOrder>) => void) | undefined;
    const firstPromise = new Promise<ReadonlyArray<OpenOrder>>((resolve) => {
      resolveFirst = resolve;
    });

    const getOpenOrders = vi.fn()
      .mockImplementationOnce(() => firstPromise)
      .mockImplementation(async () => []);
    const cancelOrders = vi.fn(async () => ({ cancelled: [] as string[], failed: [] as string[] }));
    const clob = {
      adapter: { getOpenOrders, cancelOrders } as unknown as Parameters<typeof reconcileOrphanOrders>[0]["clob"],
    };
    const store = makeStore({
      marketConfigs: { "0xmarket1": {} },
      markets: { "0xmarket1": { activeOrders: {} } },
    });

    // Kick off first call (pending on getOpenOrders)
    const firstCall = reconcileOrphanOrders({
      clob: clob.adapter,
      store,
      db: makeDb().adapter,
      log: makeLog(),
      notifier: makeNotifier().adapter,
      getUnwindPassiveAskIds: () => new Set(),
      nowSec: () => NOW_SEC,
    });

    // While first is still awaiting, second call must short-circuit
    // — getOpenOrders should NOT have been called twice.
    await reconcileOrphanOrders({
      clob: clob.adapter,
      store,
      db: makeDb().adapter,
      log: makeLog(),
      notifier: makeNotifier().adapter,
      getUnwindPassiveAskIds: () => new Set(),
      nowSec: () => NOW_SEC,
    });
    expect(getOpenOrders).toHaveBeenCalledTimes(1);

    // Unblock first call so it completes (cleanup).
    resolveFirst!([]);
    await firstCall;

    // Now the in-flight flag is clear, a third call DOES proceed.
    await reconcileOrphanOrders({
      clob: clob.adapter,
      store,
      db: makeDb().adapter,
      log: makeLog(),
      notifier: makeNotifier().adapter,
      getUnwindPassiveAskIds: () => new Set(),
      nowSec: () => NOW_SEC,
    });
    expect(getOpenOrders).toHaveBeenCalledTimes(2);
  });
});

describe("reconcileOrphanOrders — REGRESSION (audit fix #4): per-row audit error handling", () => {
  it("a single insert error doesn't bail the loop or block the telegram", async () => {
    const clob = makeClob([openOrder("orphan_a", 600), openOrder("orphan_b", 600)]);
    const store = makeStore({
      marketConfigs: { "0xmarket1": {} },
      markets: { "0xmarket1": { activeOrders: {} } },
    });
    // First insert throws; second succeeds.
    const insertOrderCancelledEvent = vi.fn()
      .mockRejectedValueOnce(new Error("DB error"))
      .mockResolvedValueOnce(undefined);
    const db = {
      insertOrderCancelledEvent,
      adapter: { insertOrderCancelledEvent } as unknown as Parameters<typeof reconcileOrphanOrders>[0]["db"],
    };
    const notifier = makeNotifier();

    await reconcileOrphanOrders(deps({ clob, store, db, notifier }));

    // Both inserts attempted (first failed, second succeeded).
    expect(insertOrderCancelledEvent).toHaveBeenCalledTimes(2);
    // Telegram still fires despite the failed insert.
    expect(notifier.notify).toHaveBeenCalledTimes(1);
  });
});

describe("reconcileOrphanOrders — REGRESSION (audit fix #5): notifier rejection is caught", () => {
  it("notifier.notify rejection is logged, not thrown", async () => {
    const clob = makeClob([openOrder("o1", 600)]);
    const store = makeStore({
      marketConfigs: { "0xmarket1": {} },
      markets: { "0xmarket1": { activeOrders: {} } },
    });
    const notify = vi.fn().mockRejectedValue(new Error("Telegram down"));
    const log = makeLog();

    // Should not throw despite notifier.notify rejecting.
    await expect(
      reconcileOrphanOrders({
        ...deps({ clob, store }),
        notifier: { notify } as unknown as Parameters<typeof reconcileOrphanOrders>[0]["notifier"],
        log,
      }),
    ).resolves.toBeUndefined();
    // Give the .catch handler one tick to land.
    await new Promise((r) => setTimeout(r, 0));
    // The warn log records the failure.
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.stringContaining("Telegram down") }),
      expect.stringContaining("telegram notify failed"),
    );
  });
});

describe("reconcileOrphanOrders — error tolerance", () => {
  it("getOpenOrders throwing is caught, no cancel called, no notify", async () => {
    const getOpenOrders = vi.fn().mockRejectedValue(new Error("CLOB down"));
    const cancelOrders = vi.fn();
    const store = makeStore({
      marketConfigs: { "0xmarket1": {} },
      markets: { "0xmarket1": { activeOrders: {} } },
    });
    const notifier = makeNotifier();
    await reconcileOrphanOrders({
      clob: { getOpenOrders, cancelOrders } as unknown as Parameters<typeof reconcileOrphanOrders>[0]["clob"],
      store,
      db: makeDb().adapter,
      log: makeLog(),
      notifier: notifier.adapter,
      getUnwindPassiveAskIds: () => new Set(),
      nowSec: () => NOW_SEC,
    });
    expect(cancelOrders).not.toHaveBeenCalled();
    expect(notifier.notify).not.toHaveBeenCalled();
  });

  it("cancelOrders throwing is caught, no audit row, no notify", async () => {
    const clob = makeClob([openOrder("orphan", 600)]);
    clob.cancelOrders.mockRejectedValueOnce(new Error("Cancel failed"));
    const db = makeDb();
    const notifier = makeNotifier();
    const store = makeStore({
      marketConfigs: { "0xmarket1": {} },
      markets: { "0xmarket1": { activeOrders: {} } },
    });
    await reconcileOrphanOrders(deps({ clob, store, db, notifier }));
    expect(db.insertOrderCancelledEvent).not.toHaveBeenCalled();
    expect(notifier.notify).not.toHaveBeenCalled();
  });
});
