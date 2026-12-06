DROP INDEX `analytics_installs_ext_first_idx`;--> statement-breakpoint
CREATE INDEX `analytics_installs_first_seen_idx` ON `analytics_installs` (`first_seen`,`tenant_id`,`extension_id`,`browser`);--> statement-breakpoint
DROP INDEX `licenses_tenant_idx`;--> statement-breakpoint
DROP INDEX `licenses_buyer_idx`;--> statement-breakpoint
DROP INDEX `licenses_plan_created_idx`;--> statement-breakpoint
CREATE INDEX `licenses_tenant_created_idx` ON `licenses` (`tenant_id`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `licenses_buyer_email_lower_idx` ON `licenses` (lower("buyer_email"),`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `licenses_plan_created_idx` ON `licenses` (`plan_id`,`created_at`,`id`);--> statement-breakpoint
DROP INDEX `magic_links_email_idx`;--> statement-breakpoint
CREATE INDEX `magic_links_email_lower_created_idx` ON `magic_links` (lower("email"),`created_at`);--> statement-breakpoint
DROP INDEX `subscriptions_tenant_idx`;--> statement-breakpoint
DROP INDEX `subscriptions_ext_email_idx`;--> statement-breakpoint
DROP INDEX `subscriptions_ext_created_idx`;--> statement-breakpoint
CREATE INDEX `subscriptions_tenant_created_idx` ON `subscriptions` (`tenant_id`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `subscriptions_buyer_email_lower_idx` ON `subscriptions` (lower("buyer_email"),`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `subscriptions_ext_created_idx` ON `subscriptions` (`extension_id`,`created_at`,`id`);