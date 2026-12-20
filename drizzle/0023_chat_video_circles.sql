ALTER TABLE `order_messages` ADD `video_id` text;--> statement-breakpoint
ALTER TABLE `order_video_uploads` ADD `circle` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `order_video_uploads` ADD `published_at` integer;--> statement-breakpoint
ALTER TABLE `order_video_uploads` ADD `duration_ms` integer;--> statement-breakpoint
ALTER TABLE `order_video_uploads` ADD `expires_at` integer;
--> statement-breakpoint
UPDATE `order_video_uploads` SET `circle`=1
WHERE EXISTS (SELECT 1 FROM order_reviews r JOIN payment_orders p ON r.order_id=p.id
  WHERE r.order_id=order_video_uploads.order_id AND p.video_upload_id IS NOT order_video_uploads.id);
