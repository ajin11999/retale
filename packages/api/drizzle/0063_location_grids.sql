ALTER TABLE `locations` ADD `grid_cells` json;--> statement-breakpoint
ALTER TABLE `locations` ADD `grid_color` enum('blue','teal','amber','violet','rose','gray') DEFAULT 'blue' NOT NULL;--> statement-breakpoint
ALTER TABLE `locations` ADD `grid_revision` int DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `product_variants` ADD `preferred_location_id` varchar(26);--> statement-breakpoint
ALTER TABLE `product_variants` ADD CONSTRAINT `product_variants_preferred_location_id_locations_id_fk` FOREIGN KEY (`preferred_location_id`) REFERENCES `locations`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `product_variants_preferred_location_idx` ON `product_variants` (`preferred_location_id`);