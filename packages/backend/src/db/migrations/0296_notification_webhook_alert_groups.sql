-- Alert grouping per notification webhook: off by default, so existing webhooks keep sending each alert on its own.
ALTER TABLE "notification_webhooks" ADD COLUMN IF NOT EXISTS "group_alerts" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "notification_webhooks" ADD COLUMN IF NOT EXISTS "group_wait_seconds" integer DEFAULT 3 NOT NULL;--> statement-breakpoint
ALTER TABLE "notification_webhooks" ADD COLUMN IF NOT EXISTS "group_max_alerts" integer DEFAULT 15 NOT NULL;
