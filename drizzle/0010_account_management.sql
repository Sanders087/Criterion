ALTER TABLE `accounts` ADD `status` text DEFAULT 'active' NOT NULL CONSTRAINT `accounts_status_values` CHECK (`status` IN ('active','blocked','archived'));--> statement-breakpoint
ALTER TABLE `accounts` ADD `management_version` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `admin_events` ADD `reason_code` text;
