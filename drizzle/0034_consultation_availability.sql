CREATE TABLE `calendar_probes` (
	`id` integer PRIMARY KEY NOT NULL,
	`calendar_hash` text NOT NULL,
	`event_id` text NOT NULL,
	`start_at` integer NOT NULL,
	`target_at` integer NOT NULL,
	`lease` text NOT NULL,
	`lease_until` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `consultation_batches` (
	`reviewer_id` text NOT NULL,
	`request_id` text NOT NULL,
	`result` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`reviewer_id`, `request_id`)
);
--> statement-breakpoint
CREATE TABLE `consultation_plans` (
	`reviewer_id` text PRIMARY KEY NOT NULL,
	`version` integer NOT NULL,
	`weekly` text NOT NULL,
	`closed_dates` text NOT NULL
);
