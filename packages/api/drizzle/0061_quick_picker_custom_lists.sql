-- Widen both sides of the composite foreign key while keeping saved list keys.
SELECT CONCAT('CHARACTER SET ', CHARACTER_SET_NAME, ' COLLATE ', COLLATION_NAME)
INTO @quick_pick_group_key_collation
FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'quick_pick_groups' AND COLUMN_NAME = 'key';
--> statement-breakpoint
ALTER TABLE `quick_pick_items` DROP FOREIGN KEY IF EXISTS `quick_pick_items_group_fk`;
--> statement-breakpoint
EXECUTE IMMEDIATE CONCAT(
  'ALTER TABLE `quick_pick_groups` MODIFY COLUMN `key` varchar(64) ',
  @quick_pick_group_key_collation,
  ' NOT NULL'
);
--> statement-breakpoint
EXECUTE IMMEDIATE CONCAT(
  'ALTER TABLE `quick_pick_items` MODIFY COLUMN `group_key` varchar(64) ',
  @quick_pick_group_key_collation,
  ' NOT NULL, ADD CONSTRAINT `quick_pick_items_group_fk`
    FOREIGN KEY (`pos_id`, `group_key`) REFERENCES `quick_pick_groups` (`pos_id`, `key`) ON DELETE cascade'
);
