CREATE TABLE "workspace_settings" (
	"id" text PRIMARY KEY DEFAULT 'workspace' NOT NULL,
	"timezone" text NOT NULL,
	"default_customer_action" text NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_settings_singleton_check" CHECK ("workspace_settings"."id" = 'workspace'),
	CONSTRAINT "workspace_settings_customer_action_check" CHECK ("workspace_settings"."default_customer_action" in ('book', 'call', 'message', 'visit', 'none')),
	CONSTRAINT "workspace_settings_revision_check" CHECK ("workspace_settings"."revision" >= 1)
);
