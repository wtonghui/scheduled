-- CreateTable
CREATE TABLE `field_alias` (
  `id` VARCHAR(191) NOT NULL,
  `token_id` VARCHAR(191) NOT NULL,
  `label` VARCHAR(64) NOT NULL,
  `field` VARCHAR(128) NOT NULL,
  `value_map` JSON NULL,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `updated_at` DATETIME(6) NOT NULL,
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE UNIQUE INDEX `field_alias_token_id_label_key` ON `field_alias`(`token_id`, `label`);
CREATE INDEX `field_alias_token_id_idx` ON `field_alias`(`token_id`);

-- AddForeignKey
ALTER TABLE `field_alias` ADD CONSTRAINT `field_alias_token_id_fkey` FOREIGN KEY (`token_id`) REFERENCES `api_token`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
