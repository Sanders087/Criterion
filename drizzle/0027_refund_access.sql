CREATE TABLE `refund_access` (
	`order_id` text PRIMARY KEY NOT NULL,
	`version` integer NOT NULL,
	`pending` integer NOT NULL,
	`revoked` text NOT NULL,
	`updated_at` integer NOT NULL,
	`rule_version` integer NOT NULL,
	FOREIGN KEY (`order_id`) REFERENCES `payment_orders`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "refund_access_valid" CHECK(pending IN (0,1) AND json_valid(revoked))
);
--> statement-breakpoint
CREATE TABLE `refund_decisions` (
	`order_id` text NOT NULL,
	`version` integer NOT NULL,
	`request_id` text NOT NULL,
	`author` text NOT NULL,
	`reason` text NOT NULL,
	`revoked` text NOT NULL,
	`created_at` integer NOT NULL,
	`rule_version` integer NOT NULL,
	PRIMARY KEY(`order_id`, `version`),
	FOREIGN KEY (`order_id`) REFERENCES `payment_orders`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `refund_decisions_request_id_unique` ON `refund_decisions` (`request_id`);--> statement-breakpoint
DROP INDEX `consultation_bookings_slot_id_unique`;--> statement-breakpoint
DROP INDEX `consultation_bookings_start`;--> statement-breakpoint
ALTER TABLE `consultation_bookings` ADD `released_at` integer;--> statement-breakpoint
CREATE UNIQUE INDEX `active_consultation_slot` ON `consultation_bookings` (`slot_id`) WHERE released_at IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `consultation_bookings_start` ON `consultation_bookings` (`start_at`) WHERE released_at IS NULL;--> statement-breakpoint
ALTER TABLE `calendar_mock_events` ADD `cancelled_at` integer;
--> statement-breakpoint
-- Preserve evidence for historical imports which only have the original asset.
INSERT INTO order_service_events(id,order_id,actor,action,created_at)
SELECT lower(hex(randomblob(16))),p.id,'system','signature_recorded',cast(unixepoch('subsec')*1000 as integer)
FROM payment_orders p WHERE p.signature_file IS NOT NULL AND NOT EXISTS
  (SELECT 1 FROM order_service_events e WHERE e.order_id=p.id AND e.action IN ('signature','review_confirmed'));
--> statement-breakpoint
INSERT INTO order_service_events(id,order_id,actor,action,created_at)
SELECT lower(hex(randomblob(16))),p.id,'system','video_recorded',cast(unixepoch('subsec')*1000 as integer)
FROM payment_orders p WHERE (p.video_url IS NOT NULL OR EXISTS(
  SELECT 1 FROM order_video_chunks c WHERE c.upload_id=p.video_upload_id AND c.chunk_index=0))
  AND NOT EXISTS (SELECT 1 FROM order_service_events e WHERE e.order_id=p.id AND e.action='video');
--> statement-breakpoint
-- Existing partial refunds have no trusted allocation. Leave them pending.
INSERT INTO refund_access(order_id,version,pending,revoked,updated_at,rule_version)
SELECT id,1,1,'[]',updated_at,1 FROM payment_orders WHERE status='PARTIAL_REFUNDED';
--> statement-breakpoint
UPDATE consultation_bookings SET released_at=cast(unixepoch('subsec')*1000 as integer)
 WHERE status<>'completed' AND start_at>unixepoch('subsec')*1000
 AND order_id IN (SELECT id FROM payment_orders WHERE status='REFUNDED');
--> statement-breakpoint
UPDATE calendar_mock_events SET cancelled_at=cast(unixepoch('subsec')*1000 as integer)
 WHERE id IN (SELECT event_id FROM consultation_bookings WHERE released_at IS NOT NULL);
--> statement-breakpoint
UPDATE payment_orders SET consultation_status='revoked' WHERE status='REFUNDED'
 AND json_extract(package_snapshot,'$.consultationMinutes')>0 AND consultation_status<>'completed';
--> statement-breakpoint
UPDATE consultation_notifications SET state='cancelled' WHERE state IN ('sending','pending')
 AND order_id IN (SELECT id FROM payment_orders WHERE status='REFUNDED');
--> statement-breakpoint
UPDATE review_issue_mail SET state='cancelled' WHERE state IN ('sending','pending')
 AND order_id IN (SELECT id FROM payment_orders WHERE status='REFUNDED');
--> statement-breakpoint
UPDATE contract_mail SET state='cancelled' WHERE state IN ('sending','pending')
 AND order_id IN (SELECT id FROM payment_orders WHERE status='REFUNDED');
