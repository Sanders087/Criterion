CREATE TABLE `review_corrections` (
	`order_id` text NOT NULL,
	`number` integer NOT NULL,
	`reason` text NOT NULL,
	`request_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`reviewer_id` text NOT NULL,
	PRIMARY KEY(`order_id`, `number`),
	FOREIGN KEY (`order_id`,`number`) REFERENCES `review_issues`(`order_id`,`number`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `review_correction_request` ON `review_corrections` (`order_id`,`request_id`);--> statement-breakpoint
CREATE TABLE `review_issue_mail` (
	`order_id` text NOT NULL,
	`number` integer NOT NULL,
	`state` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`provider_id` text,
	`last_error` text,
	PRIMARY KEY(`order_id`, `number`),
	FOREIGN KEY (`order_id`,`number`) REFERENCES `review_issues`(`order_id`,`number`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "review_issue_mail_state" CHECK(state IN ('pending','sending','accepted','failed','cancelled'))
);
--> statement-breakpoint
CREATE INDEX `review_issue_mail_due` ON `review_issue_mail` (`next_at`) WHERE state IN ('pending','sending');--> statement-breakpoint
CREATE TABLE `review_issues` (
	`order_id` text NOT NULL,
	`number` integer NOT NULL,
	`docx` blob NOT NULL,
	`pdf` blob NOT NULL,
	`docx_hash` text NOT NULL,
	`pdf_hash` text NOT NULL,
	PRIMARY KEY(`order_id`, `number`),
	FOREIGN KEY (`order_id`,`number`) REFERENCES `review_approvals`(`order_id`,`number`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `order_messages` ADD `issue_number` integer;