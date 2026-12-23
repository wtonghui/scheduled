CREATE TABLE task_audit (
  id BIGINT NOT NULL AUTO_INCREMENT,
  tenant_id VARCHAR(191) NOT NULL,
  task_id VARCHAR(191) NOT NULL,
  actor_id VARCHAR(191) NULL,
  action VARCHAR(32) NOT NULL,
  version INT NOT NULL,
  subject VARCHAR(191) NULL,
  changes JSON NOT NULL,
  snapshot LONGBLOB NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (id),
  INDEX task_audit_tenant_id_task_id_id_idx (tenant_id,task_id,id)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
