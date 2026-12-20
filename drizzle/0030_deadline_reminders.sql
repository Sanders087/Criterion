CREATE TABLE `deadline_reminders` (
	`order_id` text NOT NULL,
	`kind` text NOT NULL,
	`state` text NOT NULL,
	`attempts` integer NOT NULL,
	`next_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`provider_id` text,
	`last_error` text,
	`fingerprint` text NOT NULL,
	PRIMARY KEY(`order_id`, `kind`),
	FOREIGN KEY (`order_id`) REFERENCES `order_reviews`(`order_id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "deadline_reminders_kind" CHECK(kind IN ('customer_day','customer_soon','reviewer_soon','reviewer_overdue')),
	CONSTRAINT "deadline_reminders_state" CHECK(state IN ('pending','sending','accepted','failed','cancelled'))
);
--> statement-breakpoint
CREATE INDEX `deadline_reminders_due` ON `deadline_reminders` (`next_at`) WHERE state IN ('pending','sending');--> statement-breakpoint
CREATE INDEX `order_reviews_due` ON `order_reviews` (`due_at`,`order_id`);