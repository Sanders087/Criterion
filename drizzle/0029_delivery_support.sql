CREATE TABLE `delivery_actions` (
	`request_id` text PRIMARY KEY NOT NULL,
	`order_id` text NOT NULL,
	`actor` text NOT NULL,
	`action` text NOT NULL,
	`digest` text NOT NULL,
	`reason` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`order_id`) REFERENCES `payment_orders`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `delivery_actions_history` ON `delivery_actions` (`order_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `delivery_controls` (
	`order_id` text PRIMARY KEY NOT NULL,
	`version` integer DEFAULT 0 NOT NULL,
	`held` integer DEFAULT false NOT NULL,
	`requested_hash` text,
	`original_email` text,
	`original_account_id` text,
	FOREIGN KEY (`order_id`) REFERENCES `payment_orders`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `contract_mail` ADD `generation` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `contract_mail` ADD `window_start` integer;--> statement-breakpoint
ALTER TABLE `review_issue_mail` ADD `generation` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `review_issue_mail` ADD `window_start` integer;