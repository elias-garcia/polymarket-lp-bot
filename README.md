# Polymarket LP Bot

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/readme/cockpit-dark.png">
  <source media="(prefers-color-scheme: light)" srcset=".github/readme/cockpit-light.png">
  <img src=".github/readme/cockpit-light.png" alt="The dashboard's Cockpit: today's rewards, P&L, fills and active markets, and the markets being quoted in two columns, each with the order book, the bot's bids on YES and NO, recent trades and the rewards earned today.">
</picture>

A liquidity-rewards bot for [Polymarket](https://polymarket.com). It quotes both sides of the markets that pay the most in [liquidity rewards](https://docs.polymarket.com/developers/rewards/overview), earns those rewards for keeping orders inside the reward band, and exits any position it gets filled into before it turns into a directional bet. It comes with a dashboard to watch it and steer it.

It's a TypeScript monorepo with three packages: the bot, a Next.js dashboard and the shared Postgres schema, built between April and May 2026.

## How it works

1. **Pick markets.** The reward scanner reads every market with rewards, filters out the ones that start too soon, have a thin book or too little volume to exit, and keeps the top N by expected reward per dollar.
2. **Quote.** For each market the bot posts post-only BUY orders on YES and on NO at the best bid. Post-only means it is always the maker and never crosses the spread. A depth shield keeps enough USDC queued ahead of its orders so it isn't the first in line when the price moves. Orders are cancelled and reposted every 30 seconds, at an offset per market, to stay near the front of the queue.
3. **Unwind fills.** If an order gets filled, the market is tripped and stops quoting. The unwind engine first tries to sell passively, with a post-only order one tick inside the best ask, then falls back to a fill-and-kill sell when a stop-loss triggers, the event is about to start, or the market leaves its safe price range.
4. **Report.** Every event goes to Postgres, Telegram gets the fills and exits, and the dashboard shows it all live.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/readme/unwinding-dark.png">
  <source media="(prefers-color-scheme: light)" srcset=".github/readme/unwinding-light.png">
  <img src=".github/readme/unwinding-light.png" alt="Two positions being unwound: for each, the time left before a forced exit, the position and its P&L for each way out, and the order book with the bot's sell order in it.">
</picture>

Paper mode runs the whole loop on live Polymarket data with simulated fills and no real orders.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/readme/markets-dark.png">
  <source media="(prefers-color-scheme: light)" srcset=".github/readme/markets-light.png">
  <img src=".github/readme/markets-light.png" alt="The Markets page: the reward scanner's candidates ranked by expected reward per day, with rate, competition, share and 24h volume; active markets highlighted, skipped ones greyed out.">
</picture>

## Architecture

- **Engines and an event bus.** The bot is a set of small engines (tick, data feed, reward scanner, event schedule, spread, order manager, fill handler, unwind, snapshot) that talk only through a typed event bus. Emitting the wrong payload is a compile error.
- **One reducer for state.** All market, order and position state goes through a single pure reducer, so every transition can be tested without a network.
- **Pure functions for the maths.** Spread, depth shield, queue position, fill attribution, dump sizing and reward estimates live in `src/pure/` with no I/O.
- **Adapters at the edges.** CLOB REST and WebSocket, Gamma, rewards, chain, Postgres and Telegram are adapters, and paper mode swaps the trading ones for simulated versions.
- **Safe restarts.** On boot the reconciler cancels stale orders and rebuilds open positions from the database before quoting again. A supervisor process restarts or pauses the bot when the dashboard asks.

The bot has 773 unit tests across 38 files.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/readme/orders-dark.png">
  <source media="(prefers-color-scheme: light)" srcset=".github/readme/orders-light.png">
  <img src=".github/readme/orders-light.png" alt="The Orders page: today's placed, cancelled, filled and dumped orders, with market, side, price and size.">
</picture>

## Status

The bot isn't running anymore, and Polymarket has since retired version 1 of its Data API and its user-PnL API, which the scanner and the dashboard's History page use. Paper mode still starts and scans markets, but no market qualifies until those calls move to the new endpoints.

The screenshots show the dashboard with demo data seeded on top of a real scan: the markets and the order book are live, and the orders, fills and earnings are made up.

## Requirements

- Node 24
- PostgreSQL
- A Polygon wallet with USDC for live trading. Paper mode works with any private key.

Live mode places real orders with real money. Start in paper mode.

## Getting started

```sh
npm install

# The bot
cp packages/bot/.env.example packages/bot/.env   # TRADING_MODE=paper to start
npm start -w @polymarket/bot                     # builds, runs the migrations and starts the supervisor

# The dashboard, in another terminal
cp packages/dashboard/.env.example packages/dashboard/.env.local   # the database and the dashboard's login
npm run dev -w @polymarket/dashboard
```

The dashboard reads the bot's Polymarket credentials from the database, so start the bot once before opening it.

## Commands

Run them with `-w @polymarket/bot` or `-w @polymarket/dashboard`.

| Command               | Package   | What it does                                            |
| --------------------- | --------- | ------------------------------------------------------- |
| `npm start`           | bot       | Builds, migrates the database and starts the supervisor |
| `npm test`            | bot       | Runs the unit tests                                     |
| `npm run typecheck`   | both      | Type-checks                                             |
| `npm run lint`        | both      | Lints with ESLint                                       |
| `npm run db:generate` | bot       | Generates a migration from the schema                   |
| `npm run db:migrate`  | bot       | Applies the migrations                                  |
| `npm run db:export`   | bot       | Dumps the database to JSON for analysis                 |
| `npm run dev`         | dashboard | Starts the dashboard                                    |

## Configuration

- `packages/bot/.env`: trading mode, private key, RPC, optional proxy wallet and Telegram. See `.env.example`.
- `packages/bot/src/config.ts`: the strategy's defaults, each with a comment on why it has that value.
- The dashboard's Settings page: the values you tune while it runs, like the number of markets, depth shield, stop-loss and operating mode, plus buttons to pause and restart the bot. They are stored in the database.

## Where things live

- `packages/bot/src/engines/`: the engines.
- `packages/bot/src/pure/`: the strategy's maths, with no I/O.
- `packages/bot/src/core/`: event bus, state reducer, reconcilers and event logger.
- `packages/bot/src/adapters/`: Polymarket, chain, Postgres and Telegram.
- `packages/bot/src/dry-run/`: paper mode's simulated exchange and fill simulator.
- `packages/bot/src/supervisor.ts`: the process that starts, pauses and restarts the bot.
- `packages/db/`: the Drizzle schema shared by the bot and the dashboard.
- `packages/dashboard/`: the Next.js dashboard.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/readme/history-dark.png">
  <source media="(prefers-color-scheme: light)" srcset=".github/readme/history-light.png">
  <img src=".github/readme/history-light.png" alt="The History page: total rewards, all-time P&L and fills, and a list of daily reward payouts.">
</picture>

## License

[MIT](LICENSE)
