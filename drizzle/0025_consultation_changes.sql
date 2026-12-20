CREATE TABLE `consultation_changes` (
	`order_id` text NOT NULL,
	`request_id` text NOT NULL,
	`version` integer NOT NULL,
	`actor` text NOT NULL,
	`action` text NOT NULL,
	`slot_id` text,
	`booking_request` text NOT NULL,
	`previous_start` integer NOT NULL,
	`next_start` integer,
	`zone` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`order_id`, `request_id`),
	FOREIGN KEY (`order_id`) REFERENCES `order_reviews`(`order_id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "consultation_change_actor" CHECK(actor IN ('customer','reviewer')),
	CONSTRAINT "consultation_change_action" CHECK(action IN ('reschedule','cancel','no_show'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `consultation_changes_revision` ON `consultation_changes` (`order_id`,`version`);--> statement-breakpoint
CREATE TABLE `consultation_notifications` (
	`order_id` text NOT NULL,
	`request_id` text NOT NULL,
	`state` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`provider_id` text,
	PRIMARY KEY(`order_id`, `request_id`),
	FOREIGN KEY (`order_id`,`request_id`) REFERENCES `consultation_changes`(`order_id`,`request_id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "consultation_notification_state" CHECK(state IN ('pending','sending','accepted','failed','cancelled'))
);
--> statement-breakpoint
CREATE INDEX `consultation_notifications_due` ON `consultation_notifications` (`next_at`) WHERE state IN ('pending','sending');