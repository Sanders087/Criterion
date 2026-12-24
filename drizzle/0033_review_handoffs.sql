CREATE TABLE `review_handoffs` (
	`order_id` text NOT NULL,
	`handoff` integer NOT NULL,
	`snapshot` text NOT NULL,
	`submitted_at` integer NOT NULL,
	`request_id` text,
	`change_id` text,
	`reason` text,
	`draft` text,
	`draft_revision` integer,
	PRIMARY KEY(`order_id`, `handoff`),
	FOREIGN KEY (`order_id`) REFERENCES `order_reviews`(`order_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `review_handoff_request` ON `review_handoffs` (`order_id`,`request_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `review_handoff_change` ON `review_handoffs` (`order_id`,`change_id`);--> statement-breakpoint
ALTER TABLE `order_reviews` ADD `handoff` integer DEFAULT 1 NOT NULL;