CREATE TABLE `agent_assignments` (
	`task` enum('invoice_extraction','improvement_prompt_generation') NOT NULL,
	`agent_id` varchar(26) NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
	`updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT `agent_assignments_task` PRIMARY KEY(`task`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_uca1400_ai_ci;
--> statement-breakpoint
CREATE TABLE `agents` (
	`id` varchar(26) NOT NULL,
	`name` varchar(100) NOT NULL,
	`api_kind` enum('openai_chat_completions') NOT NULL,
	`base_url` varchar(500) NOT NULL,
	`model` varchar(200) NOT NULL,
	`credential_ref` varchar(100) NOT NULL,
	`vision` boolean NOT NULL DEFAULT false,
	`text` boolean NOT NULL DEFAULT true,
	`created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
	`updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT `agents_id` PRIMARY KEY(`id`),
	CONSTRAINT `agents_name_unique` UNIQUE(`name`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_uca1400_ai_ci;
--> statement-breakpoint
CREATE TABLE `app_improvements` (
	`id` varchar(26) NOT NULL,
	`fingerprint` varchar(64) NOT NULL,
	`failure` varchar(300) NOT NULL,
	`expected` text NOT NULL,
	`reproduction` text NOT NULL,
	`status` enum('open','dismissed','resolved') NOT NULL DEFAULT 'open',
	`occurrences` int NOT NULL DEFAULT 1,
	`prompt` text,
	`created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
	`updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT `app_improvements_id` PRIMARY KEY(`id`),
	CONSTRAINT `app_improvements_fingerprint_unique` UNIQUE(`fingerprint`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_uca1400_ai_ci;
--> statement-breakpoint
CREATE TABLE `invoice_reviews` (
	`id` varchar(26) NOT NULL,
	`purchase_id` varchar(26) NOT NULL,
	`vendor_id` varchar(26) NOT NULL,
	`profile_id` varchar(26),
	`format` varchar(100) NOT NULL,
	`profile_version` int,
	`profile_expected_pages` int,
	`agent_id` varchar(26) NOT NULL,
	`agent_name` varchar(100) NOT NULL,
	`model` varchar(200) NOT NULL,
	`file_hash` varchar(64) NOT NULL,
	`invoice_key` varchar(64),
	`uploaded_pages` int NOT NULL,
	`extracted` json NOT NULL,
	`draft` json NOT NULL,
	`revision` int NOT NULL DEFAULT 1,
	`applied` boolean NOT NULL DEFAULT false,
	`created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
	`updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT `invoice_reviews_id` PRIMARY KEY(`id`),
	CONSTRAINT `invoice_reviews_purchaseId_unique` UNIQUE(`purchase_id`),
	CONSTRAINT `invoice_review_vendor_file` UNIQUE(`vendor_id`,`file_hash`),
	CONSTRAINT `invoice_review_vendor_number` UNIQUE(`vendor_id`,`invoice_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_uca1400_ai_ci;
--> statement-breakpoint
CREATE TABLE `vendor_invoice_profiles` (
	`id` varchar(26) NOT NULL,
	`vendor_id` varchar(26) NOT NULL,
	`format` varchar(100) NOT NULL,
	`version` int NOT NULL,
	`instructions` text NOT NULL,
	`expected_pages` int,
	`created_by_user_id` varchar(26),
	`created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
	`updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT `vendor_invoice_profiles_id` PRIMARY KEY(`id`),
	CONSTRAINT `invoice_layout_version` UNIQUE(`vendor_id`,`format`,`version`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_uca1400_ai_ci;
--> statement-breakpoint
ALTER TABLE `agent_assignments` ADD CONSTRAINT `agent_assignments_agent_id_agents_id_fk` FOREIGN KEY (`agent_id`) REFERENCES `agents`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `invoice_reviews` ADD CONSTRAINT `invoice_reviews_purchase_id_purchases_id_fk` FOREIGN KEY (`purchase_id`) REFERENCES `purchases`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `invoice_reviews` ADD CONSTRAINT `invoice_reviews_vendor_id_vendors_id_fk` FOREIGN KEY (`vendor_id`) REFERENCES `vendors`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `invoice_reviews` ADD CONSTRAINT `invoice_reviews_profile_id_vendor_invoice_profiles_id_fk` FOREIGN KEY (`profile_id`) REFERENCES `vendor_invoice_profiles`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `invoice_reviews` ADD CONSTRAINT `invoice_reviews_agent_id_agents_id_fk` FOREIGN KEY (`agent_id`) REFERENCES `agents`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `vendor_invoice_profiles` ADD CONSTRAINT `vendor_invoice_profiles_vendor_id_vendors_id_fk` FOREIGN KEY (`vendor_id`) REFERENCES `vendors`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `vendor_invoice_profiles` ADD CONSTRAINT `vendor_invoice_profiles_created_by_user_id_users_id_fk` FOREIGN KEY (`created_by_user_id`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action;