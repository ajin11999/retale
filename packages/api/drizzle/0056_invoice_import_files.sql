CREATE TABLE `invoice_import_files` (
	`vendor_id` varchar(26) NOT NULL,
	`file_hash` varchar(64) NOT NULL,
	`review_id` varchar(26) NOT NULL,
	CONSTRAINT `invoice_import_files_vendor_id_file_hash_pk` PRIMARY KEY(`vendor_id`,`file_hash`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_uca1400_ai_ci;
--> statement-breakpoint
ALTER TABLE `invoice_import_files` ADD CONSTRAINT `invoice_import_files_vendor_id_vendors_id_fk` FOREIGN KEY (`vendor_id`) REFERENCES `vendors`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `invoice_import_files` ADD CONSTRAINT `invoice_import_files_review_id_invoice_reviews_id_fk` FOREIGN KEY (`review_id`) REFERENCES `invoice_reviews`(`id`) ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
INSERT INTO `invoice_import_files` (`vendor_id`, `file_hash`, `review_id`)
SELECT `vendor_id`, `file_hash`, `id` FROM `invoice_reviews`;
