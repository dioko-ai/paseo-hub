CREATE TABLE "slack_thread_statuses" (
	"connection_id" uuid NOT NULL,
	"channel_id" text NOT NULL,
	"thread_ts" text NOT NULL,
	"scheduled_at" timestamp with time zone NOT NULL,
	"retry_after" timestamp with time zone,
	"revision" integer DEFAULT 0 NOT NULL,
	"processing_attempted" boolean DEFAULT false NOT NULL,
	CONSTRAINT "slack_thread_statuses_connection_id_channel_id_thread_ts_pk" PRIMARY KEY("connection_id","channel_id","thread_ts")
);
--> statement-breakpoint
ALTER TABLE "slack_thread_statuses" ADD CONSTRAINT "slack_thread_statuses_connection_id_slack_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."slack_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "slack_thread_statuses_scheduled_idx" ON "slack_thread_statuses" USING btree ("scheduled_at");