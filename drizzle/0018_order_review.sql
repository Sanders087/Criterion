CREATE TABLE `order_reviews` (
	`order_id` text PRIMARY KEY NOT NULL,
	`reviewer_id` text,
	`state` text DEFAULT 'waiting' NOT NULL,
	`paid_at` integer NOT NULL,
	`due_at` integer NOT NULL,
	`deadline_rule` text DEFAULT 'weekdays-msk-2-v1' NOT NULL,
	`request_id` text,
	`submitted_at` integer,
	`version_number` integer,
	`document_revision` integer,
	`snapshot` text,
	FOREIGN KEY (`order_id`) REFERENCES `payment_orders`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "order_review_state" CHECK(state IN ('waiting','submitted','working','issued'))
);
--> statement-breakpoint
CREATE INDEX `order_review_queue` ON `order_reviews` (`state`,`due_at`);