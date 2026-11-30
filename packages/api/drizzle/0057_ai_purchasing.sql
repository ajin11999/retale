CREATE TABLE `invoice_review_sources` (
	`id` varchar(26) NOT NULL,
	`review_id` varchar(26) NOT NULL,
	`position` int NOT NULL,
	`name` varchar(255) NOT NULL,
	`media_type` varchar(100) NOT NULL,
	`digest` varchar(64) NOT NULL,
	`byte_size` int NOT NULL,
	`pasted_text` longtext,
	CONSTRAINT `invoice_review_sources_id` PRIMARY KEY(`id`),
	CONSTRAINT `invoice_review_source_position` UNIQUE(`review_id`,`position`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_uca1400_ai_ci;
--> statement-breakpoint
ALTER TABLE `agent_assignments` MODIFY COLUMN `task` enum('invoice_extraction','improvement_prompt_generation','rfq_drafting') NOT NULL;--> statement-breakpoint
ALTER TABLE `invoice_reviews` DROP FOREIGN KEY `invoice_reviews_purchase_id_purchases_id_fk`;--> statement-breakpoint
ALTER TABLE `invoice_reviews` MODIFY COLUMN `purchase_id` varchar(26);--> statement-breakpoint
ALTER TABLE `invoice_reviews` ADD CONSTRAINT `invoice_reviews_purchase_id_purchases_id_fk` FOREIGN KEY (`purchase_id`) REFERENCES `purchases`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `invoice_reviews` ADD `rfq_id` varchar(26);--> statement-breakpoint
ALTER TABLE `purchases` ADD `rfq_id` varchar(26);--> statement-breakpoint
ALTER TABLE `rfq_items` ADD `reorder_suggestion_id` varchar(26);--> statement-breakpoint
ALTER TABLE `invoice_reviews` ADD CONSTRAINT `invoice_reviews_rfqId_unique` UNIQUE(`rfq_id`);--> statement-breakpoint
ALTER TABLE `purchases` ADD CONSTRAINT `purchases_rfqId_unique` UNIQUE(`rfq_id`);--> statement-breakpoint
ALTER TABLE `invoice_review_sources` ADD CONSTRAINT `invoice_review_sources_review_id_invoice_reviews_id_fk` FOREIGN KEY (`review_id`) REFERENCES `invoice_reviews`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `invoice_reviews` ADD CONSTRAINT `invoice_reviews_rfq_id_request_for_quotations_id_fk` FOREIGN KEY (`rfq_id`) REFERENCES `request_for_quotations`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `purchases` ADD CONSTRAINT `purchases_rfq_id_request_for_quotations_id_fk` FOREIGN KEY (`rfq_id`) REFERENCES `request_for_quotations`(`id`) ON DELETE set null ON UPDATE no action;