CREATE TABLE IF NOT EXISTS `order_dumps` (
	`id` varchar(26) NOT NULL,
	`client_dump_id` varchar(64),
	`raw_text` varchar(1000) NOT NULL,
	`status` enum('pending','processed','ignored_duplicate','dismissed') NOT NULL DEFAULT 'pending',
	`source` enum('pos','console','cast') NOT NULL DEFAULT 'pos',
	`pos_id` varchar(26),
	`captured_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
	`resolved_variant_id` varchar(26),
	`target_ref_type` enum('requisition','rfq','purchase'),
	`target_ref_id` varchar(26),
	`resolution_note` varchar(500),
	`created_by_user_id` varchar(26),
	`resolved_by_user_id` varchar(26),
	`resolved_at` timestamp,
	`created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
	`updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT `order_dumps_id` PRIMARY KEY(`id`),
	CONSTRAINT `order_dumps_client_id_unique` UNIQUE(`client_dump_id`)
);
--> statement-breakpoint
-- Align FK column collations with existing referenced PK columns across environments.
SELECT
  MAX(CASE WHEN TABLE_NAME = 'points_of_sale' THEN CONCAT('CHARACTER SET ', CHARACTER_SET_NAME, ' COLLATE ', COLLATION_NAME) END),
  MAX(CASE WHEN TABLE_NAME = 'product_variants' THEN CONCAT('CHARACTER SET ', CHARACTER_SET_NAME, ' COLLATE ', COLLATION_NAME) END),
  MAX(CASE WHEN TABLE_NAME = 'users' THEN CONCAT('CHARACTER SET ', CHARACTER_SET_NAME, ' COLLATE ', COLLATION_NAME) END)
INTO @od_pos_id_collation, @od_variant_id_collation, @od_user_id_collation
FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = DATABASE()
  AND COLUMN_NAME = 'id'
  AND TABLE_NAME IN ('points_of_sale', 'product_variants', 'users');
--> statement-breakpoint
EXECUTE IMMEDIATE CONCAT(
  'ALTER TABLE `order_dumps`
    MODIFY COLUMN `pos_id` varchar(26) ', @od_pos_id_collation, ' NULL,
    MODIFY COLUMN `resolved_variant_id` varchar(26) ', @od_variant_id_collation, ' NULL,
    MODIFY COLUMN `created_by_user_id` varchar(26) ', @od_user_id_collation, ' NULL,
    MODIFY COLUMN `resolved_by_user_id` varchar(26) ', @od_user_id_collation, ' NULL'
);
--> statement-breakpoint
ALTER TABLE `order_dumps` ADD CONSTRAINT `order_dumps_pos_id_points_of_sale_id_fk` FOREIGN KEY (`pos_id`) REFERENCES `points_of_sale`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `order_dumps` ADD CONSTRAINT `order_dumps_resolved_variant_id_product_variants_id_fk` FOREIGN KEY (`resolved_variant_id`) REFERENCES `product_variants`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `order_dumps` ADD CONSTRAINT `order_dumps_created_by_user_id_users_id_fk` FOREIGN KEY (`created_by_user_id`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `order_dumps` ADD CONSTRAINT `order_dumps_resolved_by_user_id_users_id_fk` FOREIGN KEY (`resolved_by_user_id`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `order_dumps_status_captured_idx` ON `order_dumps` (`status`,`captured_at`);--> statement-breakpoint
CREATE INDEX `order_dumps_variant_idx` ON `order_dumps` (`resolved_variant_id`);
