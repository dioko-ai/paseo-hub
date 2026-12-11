CREATE TABLE "slack_posted_threads" (
	"organization_id" text NOT NULL,
	"project_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"channel_id" text NOT NULL,
	"thread_ts" text NOT NULL,
	"continuation_key" text NOT NULL,
	"trigger_name" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "slack_posted_threads_connection_id_channel_id_thread_ts_pk" PRIMARY KEY("connection_id","channel_id","thread_ts")
);
--> statement-breakpoint
ALTER TABLE "slack_posted_threads" ADD CONSTRAINT "slack_posted_threads_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slack_posted_threads" ADD CONSTRAINT "slack_posted_threads_connection_id_slack_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."slack_connections"("id") ON DELETE cascade ON UPDATE no action;