CREATE TABLE `handoff_reminders` (
	`request_id` text PRIMARY KEY NOT NULL,
	`order_id` text NOT NULL,
	`actor` text NOT NULL,
	`state` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`provider_id` text,
	`last_error` text,
	`fingerprint` text NOT NULL,
	FOREIGN KEY (`order_id`) REFERENCES `order_reviews`(`order_id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "handoff_reminders_state" CHECK(state IN ('pending','sending','accepted','failed','cancelled'))
);
--> statement-breakpoint
CREATE INDEX `handoff_reminders_order` ON `handoff_reminders` (`order_id`,`updated_at`);--> statement-breakpoint
CREATE INDEX `handoff_reminders_due` ON `handoff_reminders` (`next_at`) WHERE state IN ('pending','sending');--> statement-breakpoint
CREATE UNIQUE INDEX `handoff_reminders_active` ON `handoff_reminders` (`order_id`) WHERE state IN ('pending','sending');