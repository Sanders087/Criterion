CREATE TABLE `checkout_documents` (
	`order_id` text PRIMARY KEY NOT NULL,
	`document_id` text NOT NULL,
	`revision` integer NOT NULL,
	`sha256` text NOT NULL,
	`attachment` blob,
	`verification` text DEFAULT 'pending' NOT NULL,
	FOREIGN KEY (`order_id`) REFERENCES `payment_orders`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`document_id`) REFERENCES `documents`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "checkout_document_state" CHECK(verification IN ('pending','matched','changed','invalid','cancelled'))
);
--> statement-breakpoint
CREATE INDEX `checkout_documents_by_document` ON `checkout_documents` (`document_id`);
--> statement-breakpoint
-- Release transient copies even for orders closed by background reconciliation.
CREATE TRIGGER checkout_documents_closed AFTER UPDATE OF status ON payment_orders
WHEN NEW.status IN ('REJECTED','CANCELED','DEADLINE_EXPIRED','REVERSED','INIT_FAILED','REFUNDED')
BEGIN
  UPDATE checkout_documents SET attachment=NULL,verification='cancelled'
    WHERE order_id=NEW.id AND verification='pending';
END;
