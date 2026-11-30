-- Foreign keys on text IDs must match the referenced column collation.
-- Upgraded databases can have a different default from their existing tables.
SELECT CONCAT('CHARACTER SET ', CHARACTER_SET_NAME, ' COLLATE ', COLLATION_NAME)
INTO @quick_pick_pos_id_collation
FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'points_of_sale' AND COLUMN_NAME = 'id';
--> statement-breakpoint
SELECT CONCAT('CHARACTER SET ', CHARACTER_SET_NAME, ' COLLATE ', COLLATION_NAME)
INTO @quick_pick_variant_id_collation
FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'product_variants' AND COLUMN_NAME = 'id';
--> statement-breakpoint
EXECUTE IMMEDIATE CONCAT(
	'CREATE TABLE IF NOT EXISTS `quick_pick_groups` (
	`pos_id` varchar(26) ',
	@quick_pick_pos_id_collation,
	' NOT NULL,
	`key` enum(''top_daily'',''fasteners'',''bearings'',''lubricants'',''brake_pads'',''electrical'') NOT NULL,
	`label_en` varchar(60) NOT NULL,
	`label_id` varchar(60) NOT NULL,
	`sort_order` int NOT NULL,
	`enabled` boolean NOT NULL DEFAULT true,
	`created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
	`updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT `quick_pick_groups_pos_id_key_pk` PRIMARY KEY(`pos_id`,`key`),
	CONSTRAINT `quick_pick_groups_pos_id_points_of_sale_id_fk` FOREIGN KEY (`pos_id`) REFERENCES `points_of_sale`(`id`) ON DELETE cascade,
	KEY `quick_pick_groups_pos_order_idx` (`pos_id`,`sort_order`,`key`)
)'
);
--> statement-breakpoint
EXECUTE IMMEDIATE CONCAT(
	'CREATE TABLE IF NOT EXISTS `quick_pick_items` (
	`pos_id` varchar(26) ',
	@quick_pick_pos_id_collation,
	' NOT NULL,
	`group_key` enum(''top_daily'',''fasteners'',''bearings'',''lubricants'',''brake_pads'',''electrical'') NOT NULL,
	`variant_id` varchar(26) ',
	@quick_pick_variant_id_collation,
	' NOT NULL,
	`sort_order` int NOT NULL,
	`display_style` enum(''badge'',''photo'') NOT NULL,
	`badge_text` varchar(48),
	`badge_tone` enum(''neutral'',''yellow'',''orange'') NOT NULL DEFAULT ''neutral'',
	`tile_label` varchar(80),
	CONSTRAINT `quick_pick_items_pos_id_group_key_variant_id_pk` PRIMARY KEY(`pos_id`,`group_key`,`variant_id`),
	CONSTRAINT `quick_pick_items_variant_id_product_variants_id_fk` FOREIGN KEY (`variant_id`) REFERENCES `product_variants`(`id`) ON DELETE cascade,
	CONSTRAINT `quick_pick_items_group_fk` FOREIGN KEY (`pos_id`,`group_key`) REFERENCES `quick_pick_groups`(`pos_id`,`key`) ON DELETE cascade,
	KEY `quick_pick_items_group_order_idx` (`pos_id`,`group_key`,`sort_order`,`variant_id`),
	KEY `quick_pick_items_variant_idx` (`variant_id`)
)'
);
--> statement-breakpoint
ALTER TABLE `points_of_sale` ADD COLUMN IF NOT EXISTS `quick_pick_revision` int DEFAULT 0 NOT NULL;
