-- Custom SQL migration file, put your code below! --
INSERT INTO "workspace_settings" ("id", "timezone", "default_customer_action") VALUES ('workspace', 'Europe/London', 'message') ON CONFLICT ("id") DO NOTHING;
