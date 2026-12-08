ALTER TABLE `purchase_deliveries` ADD `use_preferred_locations` boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `stock_transfer_items` ADD `destination_location_id` varchar(26);--> statement-breakpoint
ALTER TABLE `stock_transfers` ADD `use_preferred_locations` boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `stock_transfer_items` ADD CONSTRAINT `stock_transfer_items_destination_location_id_locations_id_fk` FOREIGN KEY (`destination_location_id`) REFERENCES `locations`(`id`) ON DELETE restrict ON UPDATE no action;