CREATE TABLE `retention_policies` (
	`version` integer PRIMARY KEY NOT NULL,
	`author` text NOT NULL,
	`created_at` integer NOT NULL,
	`policy` text NOT NULL,
	CONSTRAINT "retention_policy_json" CHECK(json_valid(policy))
);
