CREATE TABLE `vendor_aliases` (
	`id` varchar(26) NOT NULL,
	`vendor_id` varchar(26) NOT NULL,
	`name` varchar(300) NOT NULL,
	`created_at` timestamp NOT NULL,
	CONSTRAINT `vendor_aliases_id` PRIMARY KEY(`id`),
	CONSTRAINT `vendor_aliases_vendor_name_unique` UNIQUE(`vendor_id`,`name`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_uca1400_ai_ci;
--> statement-breakpoint
ALTER TABLE `vendors` ADD `legal_name` varchar(300);--> statement-breakpoint
ALTER TABLE `vendor_aliases` ADD CONSTRAINT `vendor_aliases_vendor_id_vendors_id_fk` FOREIGN KEY (`vendor_id`) REFERENCES `vendors`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `vendor_aliases_vendor_id_idx` ON `vendor_aliases` (`vendor_id`);--> statement-breakpoint
CREATE INDEX `vendor_aliases_name_idx` ON `vendor_aliases` (`name`);