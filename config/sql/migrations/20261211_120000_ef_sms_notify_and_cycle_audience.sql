-- @scope: master   (hicaddata (officers) only)
-- Migration: ef_sms_notify_and_cycle_audience
-- Created: 2026-12-11T12:00:00.000Z
--
-- 1. ef_control.audience: who can fill while a window is open.
--      ALL         everyone not yet submitted (the normal rule)
--      NOT_FILLED  personnel who have not filled only (offered for Reopen)
-- 2. ef_sms_batches / ef_sms_recipients: log of "SMS personnel yet to fill"
--    sends from Emolument Admin, Control System. One batch per send; one
--    recipient row per personnel (sent, failed or skipped, with the reason).

-- UP
SET @col_exists = (
  SELECT COUNT(*)
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME   = 'ef_control'
    AND COLUMN_NAME  = 'audience'
);

SET @add_col = IF(
  @col_exists = 0,
  'ALTER TABLE ef_control ADD COLUMN audience VARCHAR(16) NOT NULL DEFAULT ''ALL''',
  'SELECT ''audience already exists, skipping'''
);

PREPARE stmt FROM @add_col;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

CREATE TABLE IF NOT EXISTS ef_sms_batches (
  id             INT          NOT NULL AUTO_INCREMENT,
  purpose        VARCHAR(32)  NOT NULL DEFAULT 'NOT_FILLED',
  is_test        TINYINT(1)   NOT NULL DEFAULT 0,
  formtype       VARCHAR(16)  NULL,
  ship           VARCHAR(100) NULL,
  message        TEXT         NOT NULL,
  message_hash   CHAR(64)     NOT NULL,
  sms_count      INT          NOT NULL DEFAULT 1,
  sender_id      VARCHAR(11)  NULL,
  channel        VARCHAR(16)  NULL,
  total_count    INT          NOT NULL DEFAULT 0,
  sent_count     INT          NOT NULL DEFAULT 0,
  failed_count   INT          NOT NULL DEFAULT 0,
  skipped_count  INT          NOT NULL DEFAULT 0,
  status         VARCHAR(16)  NOT NULL DEFAULT 'PENDING',
  last_error     TEXT         NULL,
  created_by     VARCHAR(50)  NULL,
  created_at     DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  completed_at   DATETIME     NULL,
  PRIMARY KEY (id),
  KEY idx_sms_batch_hash (message_hash),
  KEY idx_sms_batch_created (created_at)
);

CREATE TABLE IF NOT EXISTS ef_sms_recipients (
  id             INT          NOT NULL AUTO_INCREMENT,
  batch_id       INT          NOT NULL,
  service_no     VARCHAR(20)  NULL,
  full_name      VARCHAR(150) NULL,
  ship           VARCHAR(100) NULL,
  payrollclass   VARCHAR(5)   NULL,
  phone_raw      VARCHAR(60)  NULL,
  phone          VARCHAR(16)  NULL,
  status         VARCHAR(10)  NOT NULL DEFAULT 'PENDING',
  reason         VARCHAR(255) NULL,
  message_id     VARCHAR(64)  NULL,
  updated_at     DATETIME     NULL,
  PRIMARY KEY (id),
  KEY idx_sms_rcpt_batch_status (batch_id, status),
  KEY idx_sms_rcpt_service (service_no)
);

-- DOWN
DROP TABLE IF EXISTS ef_sms_recipients;
DROP TABLE IF EXISTS ef_sms_batches;

SET @col_exists = (
  SELECT COUNT(*)
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME   = 'ef_control'
    AND COLUMN_NAME  = 'audience'
);

SET @drop_col = IF(
  @col_exists = 1,
  'ALTER TABLE ef_control DROP COLUMN audience',
  'SELECT ''audience not present, skipping'''
);

PREPARE stmt FROM @drop_col;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
