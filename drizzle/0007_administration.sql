CREATE TABLE `admin_events` (
	`id` text PRIMARY KEY NOT NULL,
	`actor` text NOT NULL,
	`action` text NOT NULL,
	`target` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `admin_events_time` ON `admin_events` (`created_at`,`id`);--> statement-breakpoint
CREATE TABLE `admin_template_versions` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`version` integer NOT NULL,
	`template` text NOT NULL,
	`actor` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `admin_template_kind_version` ON `admin_template_versions` (`kind`,`version`);--> statement-breakpoint
CREATE TABLE `package_settings` (
	`id` integer PRIMARY KEY NOT NULL,
	`version` integer NOT NULL,
	`video_enabled` integer NOT NULL,
	`consultation_enabled` integer NOT NULL,
	`signature_terms` text NOT NULL,
	`video_terms` text NOT NULL,
	`consultation_terms` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `staff_roles` (
	`account_id` text NOT NULL,
	`role` text NOT NULL,
	PRIMARY KEY(`account_id`, `role`),
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
DROP INDEX `order_service_events_order`;--> statement-breakpoint
CREATE INDEX `order_service_events_order_time` ON `order_service_events` (`order_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `payment_orders_fulfillment` ON `payment_orders` (`created_at`,`id`) WHERE status IN ('CONFIRMED','PARTIAL_REFUNDED','REFUNDED') AND json_extract(package_snapshot,'$.signature')=1;