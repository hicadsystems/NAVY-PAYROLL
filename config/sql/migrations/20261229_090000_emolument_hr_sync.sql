-- @scope: all   (py_wkemployees is in every payroll database; the rest only in hicaddata)
-- Migration: emolument_hr_sync
-- Created: 2026-12-29T09:00:00.000Z
--
-- Groundwork for copying confirmed emolument forms into the HR tables.
-- Every step checks first, so a database without the table is left alone.
--
-- 1. ef_emolument_forms.hr_synced_at: when the form was copied to HR.
--    NULL = not copied, including forms synced when sync only set a flag.
-- 2. py_emplhistory: phone, religion and next-of-kin phone, so a later HR
--    edit to them can be told apart from an older value.
-- 3. HOMEADDR to 255, email to 100. The payroll run copies HOMEADDR into
--    py_wkemployees (sp_extractrec_optimized), so that column must be
--    widened in EVERY payroll database or extraction fails on a long
--    address. Run with: npm run migrate:up all

-- UP

SET @do := (
  SELECT COUNT(*) FROM information_schema.TABLES
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ef_emolument_forms'
    AND NOT EXISTS (
      SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ef_emolument_forms' AND COLUMN_NAME = 'hr_synced_at')
);
SET @sql := IF(@do = 1,
  'ALTER TABLE `ef_emolument_forms` ADD COLUMN `hr_synced_at` DATETIME NULL DEFAULT NULL COMMENT ''Copied to hr_employees and family tables; NULL = not yet''',
  'SELECT ''ef_emolument_forms.hr_synced_at: nothing to add''');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @do := (
  SELECT COUNT(*) FROM information_schema.TABLES
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'py_emplhistory'
    AND NOT EXISTS (
      SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'py_emplhistory' AND COLUMN_NAME = 'gsm_number')
);
SET @sql := IF(@do = 1,
  'ALTER TABLE `py_emplhistory` ADD COLUMN `gsm_number` VARCHAR(15) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL',
  'SELECT ''py_emplhistory.gsm_number: nothing to add''');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @do := (
  SELECT COUNT(*) FROM information_schema.TABLES
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'py_emplhistory'
    AND NOT EXISTS (
      SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'py_emplhistory' AND COLUMN_NAME = 'religion')
);
SET @sql := IF(@do = 1,
  'ALTER TABLE `py_emplhistory` ADD COLUMN `religion` VARCHAR(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL',
  'SELECT ''py_emplhistory.religion: nothing to add''');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @do := (
  SELECT COUNT(*) FROM information_schema.TABLES
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'py_emplhistory'
    AND NOT EXISTS (
      SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'py_emplhistory' AND COLUMN_NAME = 'nokphone')
);
SET @sql := IF(@do = 1,
  'ALTER TABLE `py_emplhistory` ADD COLUMN `nokphone` VARCHAR(15) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL',
  'SELECT ''py_emplhistory.nokphone: nothing to add''');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- The working table first, so it is never narrower than its source.
SET @do := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'py_wkemployees'
    AND COLUMN_NAME = 'HOMEADDR'
    AND CHARACTER_MAXIMUM_LENGTH < 255
);
SET @sql := IF(@do = 1,
  'ALTER TABLE `py_wkemployees` MODIFY COLUMN `HOMEADDR` VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL',
  'SELECT ''py_wkemployees.HOMEADDR: already wide enough, or not here''');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @do := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'py_emplhistory'
    AND COLUMN_NAME = 'HOMEADDR'
    AND CHARACTER_MAXIMUM_LENGTH < 255
);
SET @sql := IF(@do = 1,
  'ALTER TABLE `py_emplhistory` MODIFY COLUMN `HOMEADDR` VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL',
  'SELECT ''py_emplhistory.HOMEADDR: already wide enough, or not here''');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @do := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'py_emplhistory'
    AND COLUMN_NAME = 'email'
    AND CHARACTER_MAXIMUM_LENGTH < 100
);
SET @sql := IF(@do = 1,
  'ALTER TABLE `py_emplhistory` MODIFY COLUMN `email` VARCHAR(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL',
  'SELECT ''py_emplhistory.email: already wide enough, or not here''');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @do := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hr_employees'
    AND COLUMN_NAME = 'HOMEADDR'
    AND CHARACTER_MAXIMUM_LENGTH < 255
);
SET @sql := IF(@do = 1,
  'ALTER TABLE `hr_employees` MODIFY COLUMN `HOMEADDR` VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL',
  'SELECT ''hr_employees.HOMEADDR: already wide enough, or not here''');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @do := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hr_employees'
    AND COLUMN_NAME = 'email'
    AND CHARACTER_MAXIMUM_LENGTH < 100
);
SET @sql := IF(@do = 1,
  'ALTER TABLE `hr_employees` MODIFY COLUMN `email` VARCHAR(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL',
  'SELECT ''hr_employees.email: already wide enough, or not here''');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- DOWN
-- HOMEADDR and email stay wide: narrowing them could cut stored values.
SET @do := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ef_emolument_forms'
    AND COLUMN_NAME = 'hr_synced_at'
);
SET @sql := IF(@do = 1,
  'ALTER TABLE `ef_emolument_forms` DROP COLUMN `hr_synced_at`',
  'SELECT ''ef_emolument_forms.hr_synced_at: not here''');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @do := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'py_emplhistory'
    AND COLUMN_NAME = 'gsm_number'
);
SET @sql := IF(@do = 1,
  'ALTER TABLE `py_emplhistory` DROP COLUMN `gsm_number`',
  'SELECT ''py_emplhistory.gsm_number: not here''');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @do := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'py_emplhistory'
    AND COLUMN_NAME = 'religion'
);
SET @sql := IF(@do = 1,
  'ALTER TABLE `py_emplhistory` DROP COLUMN `religion`',
  'SELECT ''py_emplhistory.religion: not here''');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @do := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'py_emplhistory'
    AND COLUMN_NAME = 'nokphone'
);
SET @sql := IF(@do = 1,
  'ALTER TABLE `py_emplhistory` DROP COLUMN `nokphone`',
  'SELECT ''py_emplhistory.nokphone: not here''');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
