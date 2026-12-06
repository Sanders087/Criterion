CREATE TABLE `metrika_purchases` (
	`order_id` text PRIMARY KEY NOT NULL,
	`client_id` text NOT NULL,
	`transaction_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`confirmed_at` integer,
	`next_at` integer DEFAULT 0 NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`order_id`) REFERENCES `payment_orders`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `metrika_purchases_transaction_id_unique` ON `metrika_purchases` (`transaction_id`);--> statement-breakpoint
CREATE INDEX `metrika_purchases_due` ON `metrika_purchases` (`next_at`) WHERE confirmed_at IS NOT NULL;