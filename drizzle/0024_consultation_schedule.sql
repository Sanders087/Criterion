CREATE TABLE `calendar_mock_events` (
	`id` text PRIMARY KEY NOT NULL,
	`start_at` integer NOT NULL,
	`end_at` integer NOT NULL,
	CONSTRAINT "calendar_mock_duration" CHECK(end_at > start_at)
);
--> statement-breakpoint
CREATE INDEX `calendar_mock_time` ON `calendar_mock_events` (`start_at`);--> statement-breakpoint
CREATE TABLE `consultation_bookings` (
	`order_id` text PRIMARY KEY NOT NULL,
	`slot_id` text NOT NULL,
	`start_at` integer NOT NULL,
	`zone` text NOT NULL,
	`method` text NOT NULL,
	`status` text NOT NULL,
	`request_id` text NOT NULL,
	`event_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`order_id`) REFERENCES `order_reviews`(`order_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`slot_id`) REFERENCES `consultation_slots`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "consultation_booking_status" CHECK(status IN ('pending','scheduled','completed')),
	CONSTRAINT "consultation_booking_method" CHECK(method IN ('meet','teams','telemost','whatsapp','telegram'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `consultation_bookings_slot_id_unique` ON `consultation_bookings` (`slot_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `consultation_bookings_event_id_unique` ON `consultation_bookings` (`event_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `consultation_bookings_start` ON `consultation_bookings` (`start_at`);--> statement-breakpoint
CREATE TABLE `consultation_slots` (
	`id` text PRIMARY KEY NOT NULL,
	`reviewer_id` text NOT NULL,
	`start_at` integer NOT NULL,
	`request_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`removed_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `consultation_slots_retry` ON `consultation_slots` (`reviewer_id`,`request_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `consultation_slots_active` ON `consultation_slots` (`reviewer_id`,`start_at`) WHERE removed_at IS NULL;