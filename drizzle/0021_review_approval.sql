CREATE TABLE `review_approvals` (
	`order_id` text NOT NULL,
	`number` integer NOT NULL,
	`revision` integer NOT NULL,
	`reviewer_id` text NOT NULL,
	`recipient` text NOT NULL,
	`token` text NOT NULL,
	`request_id` text NOT NULL,
	`confirmed_at` integer NOT NULL,
	`body` text NOT NULL,
	PRIMARY KEY(`order_id`, `number`),
	FOREIGN KEY (`order_id`) REFERENCES `order_reviews`(`order_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `review_approval_request` ON `review_approvals` (`order_id`,`request_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `review_approval_draft` ON `review_approvals` (`order_id`,`revision`);--> statement-breakpoint
CREATE TABLE `review_previews` (
	`order_id` text PRIMARY KEY NOT NULL,
	`token` text NOT NULL,
	`reviewer_id` text NOT NULL,
	`revision` integer NOT NULL,
	`number` integer NOT NULL,
	`digest` text NOT NULL,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`order_id`) REFERENCES `order_reviews`(`order_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `review_previews_token_unique` ON `review_previews` (`token`);