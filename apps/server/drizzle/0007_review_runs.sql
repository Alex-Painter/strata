CREATE TABLE `review_findings` (
	`id` text PRIMARY KEY NOT NULL,
	`round_id` text NOT NULL,
	`position` integer NOT NULL,
	`label` text NOT NULL,
	`pr` integer NOT NULL,
	`verdict` text NOT NULL,
	`nature` text NOT NULL,
	`status` text NOT NULL,
	`status_note` text,
	`lenses` text NOT NULL,
	`title` text NOT NULL,
	`explanation` text NOT NULL,
	`example` text NOT NULL,
	`solution` text NOT NULL,
	`impact` text NOT NULL,
	`comment` text NOT NULL,
	`path` text,
	`line` integer,
	`side` text NOT NULL,
	`commit_oid` text,
	`how` text NOT NULL,
	`anchor` text NOT NULL,
	FOREIGN KEY (`round_id`) REFERENCES `review_rounds`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `review_findings_round_idx` ON `review_findings` (`round_id`);--> statement-breakpoint
CREATE TABLE `review_rounds` (
	`id` text PRIMARY KEY NOT NULL,
	`change_id` text NOT NULL,
	`number` integer NOT NULL,
	`status` text NOT NULL,
	`progress` text,
	`error` text,
	`model` text DEFAULT '' NOT NULL,
	`heads` text DEFAULT '{}' NOT NULL,
	`seen` text DEFAULT '{"hunks":[],"comments":[]}' NOT NULL,
	`skipped` text DEFAULT '[]' NOT NULL,
	`left_out` text DEFAULT '[]' NOT NULL,
	`notes` text DEFAULT '[]' NOT NULL,
	`changed` text,
	`created_at` integer NOT NULL,
	`finished_at` integer,
	`checked_at` integer,
	FOREIGN KEY (`change_id`) REFERENCES `changes`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `review_rounds_change_idx` ON `review_rounds` (`change_id`);--> statement-breakpoint
ALTER TABLE `pr_comments` ADD `finding_id` text;--> statement-breakpoint
CREATE INDEX `pr_comments_finding_idx` ON `pr_comments` (`finding_id`);