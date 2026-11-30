CREATE TABLE IF NOT EXISTS `vendor_catalog_task_events` (
	`id` varchar(26) NOT NULL,
	`import_id` varchar(26) NOT NULL,
	`kind` enum('uploaded','requested','extracted','review_saved','failed','applied') NOT NULL,
	`user_id` varchar(26),
	`message` text NOT NULL,
	`revision` int,
	`draft_json` longtext,
	`created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT `vendor_catalog_task_events_id` PRIMARY KEY(`id`),
	CONSTRAINT `vendor_catalog_task_revision_unique` UNIQUE(`import_id`,`revision`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_uca1400_ai_ci;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `vendor_catalog_tasks` (
	`import_id` varchar(26) NOT NULL,
	`file_digest` varchar(64) NOT NULL,
	`revision` int NOT NULL DEFAULT 0,
	`run_id` varchar(26),
	`run_started_at` timestamp,
	CONSTRAINT `vendor_catalog_tasks_import_id` PRIMARY KEY(`import_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_uca1400_ai_ci;
--> statement-breakpoint
-- MariaDB commits DDL individually. A retry may find the new tables already created
-- with the database default, which can differ from the referenced ID columns.
ALTER TABLE `vendor_catalog_task_events`
	DROP FOREIGN KEY IF EXISTS `catalog_task_event_task_fk`,
	DROP FOREIGN KEY IF EXISTS `vendor_catalog_task_events_user_id_users_id_fk`;
--> statement-breakpoint
ALTER TABLE `vendor_catalog_tasks` DROP FOREIGN KEY IF EXISTS `catalog_task_import_fk`;
--> statement-breakpoint
ALTER TABLE `vendor_catalog_tasks` CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_uca1400_ai_ci;
--> statement-breakpoint
ALTER TABLE `vendor_catalog_task_events` CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_uca1400_ai_ci;
--> statement-breakpoint
ALTER TABLE `vendor_catalog_tasks` ADD CONSTRAINT `catalog_task_import_fk` FOREIGN KEY (`import_id`) REFERENCES `vendor_catalog_imports`(`id`) ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `vendor_catalog_task_events` ADD CONSTRAINT `catalog_task_event_task_fk` FOREIGN KEY (`import_id`) REFERENCES `vendor_catalog_tasks`(`import_id`) ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `vendor_catalog_task_events` ADD CONSTRAINT `vendor_catalog_task_events_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `vendor_catalog_task_events_import_idx` ON `vendor_catalog_task_events` (`import_id`,`id`);
--> statement-breakpoint
ALTER TABLE `agent_assignments` MODIFY COLUMN `task` enum('invoice_extraction','improvement_prompt_generation','rfq_drafting','vendor_pricelist_extraction') NOT NULL;
