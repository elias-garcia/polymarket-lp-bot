ALTER TABLE "fill_events" RENAME TO "order_executions";--> statement-breakpoint
DROP INDEX "idx_fill_events_market";--> statement-breakpoint
DROP INDEX "idx_fill_events_order";--> statement-breakpoint
DROP INDEX "idx_fill_events_timestamp";--> statement-breakpoint
CREATE INDEX "idx_order_executions_market" ON "order_executions" USING btree ("market_id");--> statement-breakpoint
CREATE INDEX "idx_order_executions_order" ON "order_executions" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "idx_order_executions_timestamp" ON "order_executions" USING btree ("timestamp");