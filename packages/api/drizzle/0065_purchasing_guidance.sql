CREATE TABLE `purchasing_guidance` (
	`id` varchar(26) NOT NULL,
	`scope` enum('product','variants') NOT NULL,
	`product_id` varchar(26),
	`product_name` varchar(300) NOT NULL,
	`vendor_id` varchar(26),
	`vendor_name` varchar(300),
	`status` enum('unavailable','backordered','discontinued','source_alternative') NOT NULL,
	`source_type` enum('supplier_report','manufacturer_notice','buyer_observation') NOT NULL,
	`source` varchar(300) NOT NULL,
	`reported_on` date NOT NULL,
	`notes` text,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`created_by_user_id` varchar(26),
	`retired_at` timestamp,
	`retired_by_user_id` varchar(26),
	`supersedes_id` varchar(26),
	CONSTRAINT `purchasing_guidance_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `purchasing_guidance_variants` (
	`id` varchar(26) NOT NULL,
	`guidance_id` varchar(26) NOT NULL,
	`variant_id` varchar(26),
	`sku` varchar(100) NOT NULL,
	`label` varchar(300),
	CONSTRAINT `purchasing_guidance_variants_id` PRIMARY KEY(`id`),
	CONSTRAINT `pgv_guidance_variant_unique` UNIQUE(`guidance_id`,`variant_id`)
);
--> statement-breakpoint
ALTER TABLE `purchasing_guidance` ADD CONSTRAINT `purchasing_guidance_product_id_products_id_fk` FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `purchasing_guidance` ADD CONSTRAINT `purchasing_guidance_vendor_id_vendors_id_fk` FOREIGN KEY (`vendor_id`) REFERENCES `vendors`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `purchasing_guidance` ADD CONSTRAINT `purchasing_guidance_created_by_user_id_users_id_fk` FOREIGN KEY (`created_by_user_id`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `purchasing_guidance` ADD CONSTRAINT `purchasing_guidance_retired_by_user_id_users_id_fk` FOREIGN KEY (`retired_by_user_id`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `purchasing_guidance` ADD CONSTRAINT `purchasing_guidance_supersedes_id_purchasing_guidance_id_fk` FOREIGN KEY (`supersedes_id`) REFERENCES `purchasing_guidance`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `purchasing_guidance_variants` ADD CONSTRAINT `purchasing_guidance_variants_variant_id_product_variants_id_fk` FOREIGN KEY (`variant_id`) REFERENCES `product_variants`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `purchasing_guidance_variants` ADD CONSTRAINT `pgv_guidance_fk` FOREIGN KEY (`guidance_id`) REFERENCES `purchasing_guidance`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `pg_product_idx` ON `purchasing_guidance` (`product_id`,`retired_at`);--> statement-breakpoint
CREATE INDEX `pg_vendor_idx` ON `purchasing_guidance` (`vendor_id`,`retired_at`);--> statement-breakpoint
CREATE INDEX `pgv_variant_idx` ON `purchasing_guidance_variants` (`variant_id`);