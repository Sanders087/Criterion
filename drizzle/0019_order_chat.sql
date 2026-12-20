CREATE TABLE `order_chat_files` (
	`id` text PRIMARY KEY NOT NULL,
	`order_id` text NOT NULL,
	`seq` integer NOT NULL,
	`name` text NOT NULL,
	`mime` text NOT NULL,
	`size` integer NOT NULL,
	`digest` text NOT NULL,
	`bytes` blob NOT NULL,
	FOREIGN KEY (`order_id`,`seq`) REFERENCES `order_messages`(`order_id`,`seq`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `order_chat_file_message` ON `order_chat_files` (`order_id`,`seq`);--> statement-breakpoint
CREATE TABLE `order_chat_mail` (
	`order_id` text NOT NULL,
	`seq` integer NOT NULL,
	`state` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`provider_id` text,
	`last_error` text,
	PRIMARY KEY(`order_id`, `seq`),
	FOREIGN KEY (`order_id`,`seq`) REFERENCES `order_messages`(`order_id`,`seq`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "order_chat_mail_state" CHECK(state IN ('pending','sending','accepted','failed','cancelled'))
);
--> statement-breakpoint
CREATE INDEX `order_chat_mail_due` ON `order_chat_mail` (`next_at`) WHERE state IN ('pending','sending');--> statement-breakpoint
CREATE TABLE `order_chat_reads` (
	`order_id` text NOT NULL,
	`participant` text NOT NULL,
	`read_through` integer NOT NULL,
	PRIMARY KEY(`order_id`, `participant`),
	FOREIGN KEY (`order_id`) REFERENCES `order_reviews`(`order_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `order_messages` (
	`order_id` text NOT NULL,
	`seq` integer NOT NULL,
	`author` text NOT NULL,
	`kind` text NOT NULL,
	`text` text NOT NULL,
	`created_at` integer NOT NULL,
	`request_id` text,
	PRIMARY KEY(`order_id`, `seq`),
	FOREIGN KEY (`order_id`) REFERENCES `order_reviews`(`order_id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "order_message_author" CHECK(author IN ('customer','reviewer','system'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `order_message_retry` ON `order_messages` (`order_id`,`author`,`request_id`);
--> statement-breakpoint
INSERT INTO order_messages(order_id,seq,author,kind,text,created_at)
  SELECT order_id,1,'system','submitted','Версия '||version_number||' передана Андрею',submitted_at
  FROM order_reviews WHERE state<>'waiting' AND submitted_at IS NOT NULL;
