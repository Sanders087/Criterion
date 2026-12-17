ALTER TABLE `payment_orders` ADD `operation_id` text;--> statement-breakpoint
CREATE UNIQUE INDEX `payment_orders_operation_id` ON `payment_orders` (`operation_id`);--> statement-breakpoint
-- Historical orders retain their bank identifiers. The trace is an independent
-- opaque value used only inside Criterion, including after a process restart.
UPDATE payment_orders SET operation_id = 'o_' || lower(
  hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-' || hex(randomblob(2)) || '-' ||
  hex(randomblob(2)) || '-' || hex(randomblob(6))
) WHERE operation_id IS NULL;--> statement-breakpoint
-- Importers and older writers may omit this column.
CREATE TRIGGER payment_orders_assign_operation_id AFTER INSERT ON payment_orders
WHEN NEW.operation_id IS NULL
BEGIN
  UPDATE payment_orders SET operation_id = 'o_' || lower(
    hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-' || hex(randomblob(2)) || '-' ||
    hex(randomblob(2)) || '-' || hex(randomblob(6))
  ) WHERE id=NEW.id;
END;
