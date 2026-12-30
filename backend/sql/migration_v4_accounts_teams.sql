-- =====================================================================================
-- SSVEP_Web — ปรับฐานข้อมูลสำหรับสิทธิ์ทีม / คำเชิญ / ลบบัญชีแบบ Soft Delete   (MySQL 8.0)
--
-- * ใช้เฉพาะ ALTER TABLE ... ADD COLUMN และ CREATE TABLE IF NOT EXISTS — ไม่มี DROP / DELETE
-- * รันซ้ำได้ (คอลัมน์ที่มีอยู่แล้วจะถูกข้าม)
-- * เปิด server รุ่นนี้ครั้งแรก ระบบจะทำให้อัตโนมัติถ้าบัญชี MySQL มีสิทธิ์ ALTER/CREATE
--
-- 1) สำรองข้อมูลก่อน:   mysqldump -u root -p --single-transaction ssvep > ssvep_backup.sql
-- 2) รันไฟล์นี้:         mysql -u root -p --default-character-set=utf8mb4 ssvep < backend/sql/migration_v4_accounts_teams.sql
-- =====================================================================================

-- ---------- users.is_active : 1 = ใช้งาน, 0 = ลบบัญชีแล้ว ----------
SET @q = IF((SELECT COUNT(*) FROM information_schema.COLUMNS
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'is_active') = 0,
            'ALTER TABLE users ADD COLUMN is_active TINYINT(1) NOT NULL DEFAULT 1',
            'SELECT ''users.is_active: exists'' AS info');
PREPARE st FROM @q; EXECUTE st; DEALLOCATE PREPARE st;

-- ---------- teams.allow_member_manage : 1 = สมาชิกทั่วไปเพิ่ม/ลบสมาชิกได้ ----------
SET @q = IF((SELECT COUNT(*) FROM information_schema.COLUMNS
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'teams' AND COLUMN_NAME = 'allow_member_manage') = 0,
            'ALTER TABLE teams ADD COLUMN allow_member_manage TINYINT(1) NOT NULL DEFAULT 0',
            'SELECT ''teams.allow_member_manage: exists'' AS info');
PREPARE st FROM @q; EXECUTE st; DEALLOCATE PREPARE st;

-- ---------- teams.deleted_at : ลบทีมแบบ Soft Delete (NULL = ใช้งานอยู่) ----------
SET @q = IF((SELECT COUNT(*) FROM information_schema.COLUMNS
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'teams' AND COLUMN_NAME = 'deleted_at') = 0,
            'ALTER TABLE teams ADD COLUMN deleted_at DATETIME NULL',
            'SELECT ''teams.deleted_at: exists'' AS info');
PREPARE st FROM @q; EXECUTE st; DEALLOCATE PREPARE st;

-- ---------- team_invitations : คำเชิญ (อีเมลที่ยังไม่มีบัญชีก็ได้) ----------
CREATE TABLE IF NOT EXISTS team_invitations (
    id           INT          NOT NULL AUTO_INCREMENT,
    team_id      INT          NOT NULL,
    email        VARCHAR(190) NOT NULL,
    invited_by   INT          NOT NULL,
    status       VARCHAR(20)  NOT NULL DEFAULT 'pending',   -- pending | accepted | declined | cancelled
    created_at   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
    responded_at DATETIME     NULL,
    PRIMARY KEY (id),
    KEY ix_team_invitations_team_id (team_id),
    KEY ix_team_invitations_email (email),
    CONSTRAINT fk_team_invitations_team FOREIGN KEY (team_id) REFERENCES teams (id) ON DELETE CASCADE,
    CONSTRAINT fk_team_invitations_user FOREIGN KEY (invited_by) REFERENCES users (id)
);

-- ---------- คัดลอกคำเชิญจากตารางเดิม (invitations) ครั้งเดียวตอนตารางใหม่ยังว่าง — ตารางเดิมไม่ถูกแก้ ----------
SET @q = IF((SELECT COUNT(*) FROM information_schema.TABLES
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invitations') = 1
            AND (SELECT COUNT(*) FROM team_invitations) = 0,
            'INSERT INTO team_invitations (id, team_id, email, invited_by, status, created_at, responded_at)
             SELECT id, team_id, email, invited_by, status, created_at, responded_at FROM invitations',
            'SELECT ''team_invitations: no copy needed'' AS info');
PREPARE st FROM @q; EXECUTE st; DEALLOCATE PREPARE st;
