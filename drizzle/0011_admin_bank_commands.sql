CREATE TABLE `admin_bank_commands` (
	`order_id` text NOT NULL,
	`request_id` text PRIMARY KEY NOT NULL,
	`action` text NOT NULL,
	`expected_status` text NOT NULL,
	`outcome` text DEFAULT 'pending' NOT NULL,
	`rejection_reported` integer DEFAULT false NOT NULL,
	`amount` integer NOT NULL,
	`actor` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`order_id`) REFERENCES `payment_orders`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "admin_bank_commands_outcome" CHECK("admin_bank_commands"."outcome" IN ('pending','completed','declined')),
	CONSTRAINT "admin_bank_commands_action" CHECK("admin_bank_commands"."action" IN ('close_or_refund','refund')),
	CONSTRAINT "admin_bank_commands_amount" CHECK("admin_bank_commands"."amount">0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `admin_bank_commands_pending` ON `admin_bank_commands` (`order_id`) WHERE outcome='pending';--> statement-breakpoint
CREATE INDEX `admin_bank_commands_by_order` ON `admin_bank_commands` (`order_id`,`created_at`);