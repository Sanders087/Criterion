CREATE TABLE `review_drafts` (
	`order_id` text PRIMARY KEY NOT NULL,
	`revision` integer NOT NULL,
	`body` text NOT NULL,
	`request_id` text NOT NULL,
	`updated_at` integer NOT NULL,
	`updated_by` text NOT NULL,
	FOREIGN KEY (`order_id`) REFERENCES `order_reviews`(`order_id`) ON UPDATE no action ON DELETE cascade
);
