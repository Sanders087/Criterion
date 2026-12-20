CREATE TABLE `calendar_jobs` (
	`event_id` text PRIMARY KEY NOT NULL,
	`order_id` text NOT NULL,
	`calendar_hash` text NOT NULL,
	`action` text NOT NULL,
	`state` text NOT NULL,
	`start_at` integer NOT NULL,
	`target_at` integer,
	`target_slot` text,
	`request_id` text NOT NULL,
	`version` integer NOT NULL,
	`actor` text NOT NULL,
	`meet_request` text,
	`meet` text NOT NULL,
	`sent` integer DEFAULT 0 NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_at` integer NOT NULL,
	`lease` text,
	`lease_until` integer,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`order_id`) REFERENCES `order_reviews`(`order_id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "calendar_job_action" CHECK(action IN ('create','check','move','cancel','meet','refund')),
	CONSTRAINT "calendar_job_state" CHECK(state IN ('pending','synced','conflict','closed')),
	CONSTRAINT "calendar_job_meet" CHECK(meet IN ('none','pending','ready','failed'))
);
--> statement-breakpoint
CREATE INDEX `calendar_jobs_due` ON `calendar_jobs` (`next_at`) WHERE state <> 'closed';--> statement-breakpoint
CREATE UNIQUE INDEX `calendar_jobs_active` ON `calendar_jobs` (`order_id`) WHERE state <> 'closed';--> statement-breakpoint
CREATE UNIQUE INDEX `calendar_jobs_target` ON `calendar_jobs` (`target_at`) WHERE target_at IS NOT NULL AND state <> 'closed';--> statement-breakpoint
CREATE TABLE `calendar_rooms` (
	`digest` text PRIMARY KEY NOT NULL,
	`event_id` text NOT NULL,
	FOREIGN KEY (`event_id`) REFERENCES `calendar_jobs`(`event_id`) ON UPDATE no action ON DELETE cascade
);
