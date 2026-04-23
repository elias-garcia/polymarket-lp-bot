-- Add orderId + transaction-hash columns to dump-event tables.
--
-- Motivation: previously there was no way to correlate a position:dumped or
-- lp:dump-completed row back to the on-chain settlement tx(es), nor to the
-- CLOB order ID that executed the dump. Reconstructing a dump's full audit
-- trail required an ugly timestamp join. These columns close that gap.
--
--   • lp_dump_completed_events.transaction_hashes  — tx hash(es) from the
--     WS MINED message (FAK path) or the WS CONFIRMED message (passive-ASK
--     path).
--   • position_dumped_events.order_id              — the CLOB order ID that
--     executed the dump (FAK market order, or resting passive ASK).
--   • position_dumped_events.transaction_hashes    — same semantics as above.
--
-- All three columns are nullable so pre-migration rows remain valid.

ALTER TABLE "lp_dump_completed_events" ADD COLUMN "transaction_hashes" text[];
ALTER TABLE "position_dumped_events"  ADD COLUMN "order_id" text;
ALTER TABLE "position_dumped_events"  ADD COLUMN "transaction_hashes" text[];
