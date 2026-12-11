CREATE TABLE "runtime_slack_app_activation" (
	"app_id" text PRIMARY KEY NOT NULL,
	"configuration_version" integer NOT NULL,
	"activated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"legacy" boolean DEFAULT false NOT NULL,
	CONSTRAINT "runtime_slack_app_activation_version_check" CHECK ("runtime_slack_app_activation"."configuration_version" >= 0)
);
--> statement-breakpoint
CREATE TABLE "runtime_slack_app_configuration" (
	"app_id" text PRIMARY KEY NOT NULL,
	"configuration" jsonb NOT NULL,
	"verified_external_identity" jsonb NOT NULL,
	"display_name" text,
	"version" integer DEFAULT 1 NOT NULL,
	"verified_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by_user_id" text,
	CONSTRAINT "runtime_slack_app_configuration_version_check" CHECK ("runtime_slack_app_configuration"."version" > 0)
);
--> statement-breakpoint
ALTER TABLE "slack_connections" DROP CONSTRAINT "slack_connections_team_id_unique";--> statement-breakpoint
ALTER TABLE "slack_connections" ADD COLUMN "legacy" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "runtime_slack_app_configuration" ADD CONSTRAINT "runtime_slack_app_configuration_updated_by_user_id_user_id_fk" FOREIGN KEY ("updated_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "runtime_slack_app_activation_legacy_unique" ON "runtime_slack_app_activation" USING btree ("legacy") WHERE "runtime_slack_app_activation"."legacy";--> statement-breakpoint
CREATE UNIQUE INDEX "slack_connections_application_team_unique" ON "slack_connections" USING btree ("provider_application_id","team_id");--> statement-breakpoint
CREATE INDEX "slack_connections_team_idx" ON "slack_connections" USING btree ("team_id");
--> statement-breakpoint
INSERT INTO "runtime_slack_app_configuration"
	("app_id", "configuration", "verified_external_identity", "display_name", "version", "verified_at", "updated_at", "updated_by_user_id")
SELECT "verified_external_identity" ->> 'id', "configuration", "verified_external_identity",
	"verified_external_identity" ->> 'name', "version", "verified_at", "updated_at", "updated_by_user_id"
FROM "runtime_provider_configuration"
WHERE "provider" = 'slack' AND jsonb_typeof("verified_external_identity" -> 'id') = 'string'
	AND "verified_external_identity" ->> 'id' <> '';
--> statement-breakpoint
INSERT INTO "runtime_slack_app_activation" ("app_id", "configuration_version", "activated_at", "legacy")
SELECT "provider_application_id", "configuration_version", "activated_at", true
FROM "runtime_provider_activation"
WHERE "provider" = 'slack';
--> statement-breakpoint
-- A direct upgrade can have saved credentials without an activation from an intermediate startup.
INSERT INTO "runtime_slack_app_activation" ("app_id", "configuration_version", "activated_at", "legacy")
SELECT "app_id", "version", "verified_at", true
FROM "runtime_slack_app_configuration"
WHERE NOT EXISTS (
  SELECT 1 FROM "runtime_provider_activation" WHERE "provider" = 'slack'
);
--> statement-breakpoint
UPDATE "slack_connections" SET "legacy" = true;
