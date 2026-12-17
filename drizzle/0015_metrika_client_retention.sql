-- Preserve one-shot delivery state. Only a pending goal can still use ClientID.
CREATE TABLE `__new_metrika_payments` (
	`order_id` text PRIMARY KEY NOT NULL,
	`client_id` text,
	`state` text DEFAULT 'pending' NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`order_id`) REFERENCES `payment_orders`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "metrika_payment_state" CHECK("__new_metrika_payments"."state" IN ('pending','sending','sent','uncertain','rejected','expired'))
);
--> statement-breakpoint
INSERT INTO `__new_metrika_payments`("order_id", "client_id", "state", "updated_at") SELECT "order_id", CASE WHEN "state"='pending' THEN "client_id" ELSE NULL END, "state", "updated_at" FROM `metrika_payments`;--> statement-breakpoint
DROP TABLE `metrika_payments`;--> statement-breakpoint
ALTER TABLE `__new_metrika_payments` RENAME TO `metrika_payments`;--> statement-breakpoint
CREATE INDEX `metrika_payments_active` ON `metrika_payments` (`order_id`) WHERE client_id IS NOT NULL;