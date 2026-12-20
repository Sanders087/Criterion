CREATE TABLE `contract_mail` (
	`order_id` text PRIMARY KEY NOT NULL,
	`state` text NOT NULL,
	`attachment` blob,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`provider_id` text,
	`last_error` text,
	FOREIGN KEY (`order_id`) REFERENCES `payment_orders`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "contract_mail_state" CHECK(state IN ('pending','sending','accepted','failed','cancelled'))
);
--> statement-breakpoint
CREATE INDEX `contract_mail_due` ON `contract_mail` (`next_at`) WHERE state IN ('pending','sending');