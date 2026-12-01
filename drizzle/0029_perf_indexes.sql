CREATE INDEX "books_owner_live_idx" ON "books" USING btree ("owner_id") WHERE "books"."archived_at" is null;--> statement-breakpoint
CREATE INDEX "legacy_bookmarks_book_id_idx" ON "legacy_bookmarks" USING btree ("book_id");--> statement-breakpoint
CREATE INDEX "listening_sessions_book_idx" ON "listening_sessions" USING btree ("book_id");--> statement-breakpoint
CREATE INDEX "media_assets_owner_idx" ON "media_assets" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "playback_action_receipts_book_idx" ON "playback_action_receipts" USING btree ("book_id");--> statement-breakpoint
CREATE INDEX "playback_actions_book_idx" ON "playback_actions" USING btree ("book_id");--> statement-breakpoint
CREATE INDEX "playback_device_sequences_book_idx" ON "playback_device_sequences" USING btree ("book_id");--> statement-breakpoint
CREATE INDEX "playback_states_user_updated_book_idx" ON "playback_states" USING btree ("user_id","updated_at","book_id");--> statement-breakpoint
CREATE INDEX "playback_states_book_idx" ON "playback_states" USING btree ("book_id");--> statement-breakpoint
CREATE INDEX "playback_states_continue_idx" ON "playback_states" USING btree ("user_id","updated_at" DESC NULLS LAST,"book_id" DESC NULLS LAST) WHERE "playback_states"."completed" is not true and "playback_states"."position_ms" > 0;--> statement-breakpoint
DROP INDEX "playback_states_user_updated_idx";