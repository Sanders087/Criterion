CREATE TABLE `checkout_emails` (
	`order_id` text PRIMARY KEY NOT NULL,
	`account_id` text NOT NULL,
	`email` text NOT NULL,
	FOREIGN KEY (`order_id`) REFERENCES `payment_orders`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `checkout_emails_account` ON `checkout_emails` (`account_id`);--> statement-breakpoint
CREATE TABLE `login_links` (
	`token_hash` text PRIMARY KEY NOT NULL,
	`email` text NOT NULL,
	`account_id` text,
	`credential_hash` text,
	`management_version` integer,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `login_links_email` ON `login_links` (`email`);--> statement-breakpoint
CREATE INDEX `login_links_expiry` ON `login_links` (`expires_at`);--> statement-breakpoint
ALTER TABLE `sessions` ADD `login_method` text DEFAULT 'password' NOT NULL;