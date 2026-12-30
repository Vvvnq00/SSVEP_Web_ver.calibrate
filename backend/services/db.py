"""
services/db.py — ฐานข้อมูล MySQL (SQLAlchemy 2 + PyMySQL)

ตั้งค่าใน backend/.env (ดู .env.example):
    DATABASE_URL=mysql+pymysql://ssvep:รหัสผ่าน@127.0.0.1:3306/ssvep?charset=utf8mb4
สร้างตารางอัตโนมัติเมื่อเปิด server (create_all) — ไม่ย้ายข้อมูลเก่า (ตามที่ตกลง)

สิ่งที่เก็บใน DB: บัญชีผู้ใช้, session เข้าระบบ, ทีม, สมาชิก, คำเชิญ, token รีเซ็ตรหัสผ่าน,
อาสาสมัคร, ผล Calibration (ราย Trial), การทดลอง (session), trial log, คะแนนความล้า, และ "path" ของไฟล์
สัญญาณดิบ (.mat/.csv) — ตัวไฟล์ยังอยู่ในโฟลเดอร์ data_exports/teams/team_<id>/ เหมือนเดิม
"""
from __future__ import annotations

import os
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path
from typing import Iterator, Optional

from sqlalchemy import (JSON, Boolean, DateTime, Float, ForeignKey, Integer, String, Text, UniqueConstraint,
                        create_engine, inspect, select, text)
from sqlalchemy.orm import DeclarativeBase, Mapped, Session, mapped_column, relationship, sessionmaker

BACKEND_DIR = Path(__file__).resolve().parent.parent


def load_env(path: Path = BACKEND_DIR / ".env") -> None:
    """อ่านไฟล์ .env แบบง่าย (KEY=VALUE) — ค่าที่ตั้งใน environment จริงมีสิทธิ์เหนือกว่า"""
    if not path.exists():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        k, v = k.strip(), v.strip().strip('"').strip("'")
        if k and k not in os.environ:
            os.environ[k] = v


load_env()


def now() -> datetime:
    return datetime.utcnow().replace(microsecond=0)


class Base(DeclarativeBase):
    pass


# ---------------------------------------------------------------- บัญชี / การเข้าระบบ
class User(Base):
    __tablename__ = "users"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    email: Mapped[str] = mapped_column(String(190), unique=True, index=True)   # เก็บเป็นตัวพิมพ์เล็ก
    username: Mapped[str] = mapped_column(String(100))
    password_hash: Mapped[str] = mapped_column(String(100))
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, server_default=text("1"))   # 0 = ลบบัญชีแล้ว (Soft Delete)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=now)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=now, onupdate=now)
    memberships: Mapped[list["Membership"]] = relationship(back_populates="user", cascade="all, delete-orphan")


class AuthSession(Base):
    __tablename__ = "auth_sessions"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True, index=True)   # sha256 ของ token ใน cookie
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=now)
    expires_at: Mapped[datetime] = mapped_column(DateTime)
    user_agent: Mapped[Optional[str]] = mapped_column(String(255), nullable=True)
    ip: Mapped[Optional[str]] = mapped_column(String(64), nullable=True)


class PasswordReset(Base):
    __tablename__ = "password_resets"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=now)
    expires_at: Mapped[datetime] = mapped_column(DateTime)
    used_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)


# ---------------------------------------------------------------- ทีม
class Team(Base):
    __tablename__ = "teams"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    name: Mapped[str] = mapped_column(String(150))
    owner_id: Mapped[int] = mapped_column(ForeignKey("users.id"), index=True)   # เจ้าของทีม (ลบออกจากทีมไม่ได้)
    # 1 = เจ้าของอนุญาตให้สมาชิกทั่วไปเพิ่ม/ลบสมาชิกได้ (ค่าเริ่มต้น 0 = เจ้าของเท่านั้น)
    allow_member_manage: Mapped[bool] = mapped_column(Boolean, default=False, server_default=text("0"))
    created_at: Mapped[datetime] = mapped_column(DateTime, default=now)
    deleted_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)   # ลบทีมแบบ Soft Delete (ข้อมูลยังอยู่ครบ)
    memberships: Mapped[list["Membership"]] = relationship(back_populates="team", cascade="all, delete-orphan")


class Membership(Base):
    __tablename__ = "memberships"
    __table_args__ = (UniqueConstraint("team_id", "user_id", name="uq_team_user"),)
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    team_id: Mapped[int] = mapped_column(ForeignKey("teams.id", ondelete="CASCADE"), index=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    role: Mapped[str] = mapped_column(String(20), default="member")   # owner | member (สิทธิ์ใช้งานเท่ากัน)
    added_by: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=now)
    team: Mapped[Team] = relationship(back_populates="memberships")
    user: Mapped[User] = relationship(back_populates="memberships")


class Invitation(Base):
    """คำเชิญเข้าทีม — เชิญอีเมลที่ยังไม่มีบัญชีได้ (ตารางเดิมชื่อ invitations: คัดลอกมาแล้ว ไม่ลบตารางเดิม)"""
    __tablename__ = "team_invitations"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    team_id: Mapped[int] = mapped_column(ForeignKey("teams.id", ondelete="CASCADE"), index=True)
    email: Mapped[str] = mapped_column(String(190), index=True)
    invited_by: Mapped[int] = mapped_column(ForeignKey("users.id"))
    status: Mapped[str] = mapped_column(String(20), default="pending")   # pending|accepted|declined|cancelled
    created_at: Mapped[datetime] = mapped_column(DateTime, default=now)
    responded_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)


# ---------------------------------------------------------------- ข้อมูลการทดลอง (แยกตามทีม)
class Participant(Base):
    __tablename__ = "participants"
    __table_args__ = (UniqueConstraint("team_id", "code", name="uq_team_participant"),)
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    team_id: Mapped[int] = mapped_column(ForeignKey("teams.id", ondelete="CASCADE"), index=True)
    code: Mapped[str] = mapped_column(String(64))   # รหัสอาสาสมัคร เช่น SUB-1
    age: Mapped[Optional[str]] = mapped_column(String(20), nullable=True)
    gender: Mapped[Optional[str]] = mapped_column(String(30), nullable=True)
    receive_feedback: Mapped[Optional[bool]] = mapped_column(Boolean, nullable=True)
    calibrate_first: Mapped[Optional[bool]] = mapped_column(Boolean, nullable=True)
    info: Mapped[Optional[dict]] = mapped_column(JSON, nullable=True)
    created_by: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=now)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=now, onupdate=now)
    deleted_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)   # อยู่ในถังขยะ


class CalibrationTrial(Base):
    """ผล Stim Calibration ราย Trial (upsert ทุกครั้งที่หน้าเว็บบันทึก)"""
    __tablename__ = "calibration_trials"
    __table_args__ = (UniqueConstraint("team_id", "participant_code", "tr_id", name="uq_calib_trial"),)
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    team_id: Mapped[int] = mapped_column(ForeignKey("teams.id", ondelete="CASCADE"), index=True)
    participant_code: Mapped[str] = mapped_column(String(64), index=True)
    tr_id: Mapped[int] = mapped_column(Integer)
    stim_id: Mapped[str] = mapped_column(String(20))
    freq_base: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    stim_frequency: Mapped[Optional[str]] = mapped_column(String(20), nullable=True)
    preference: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    rating_rt_ms: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    target_psd: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    noise_psd: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    snr: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    z: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    psd_threshold: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    detection_status: Mapped[Optional[str]] = mapped_column(String(30), nullable=True)
    pass_snr: Mapped[Optional[str]] = mapped_column(String(30), nullable=True)
    pass_z: Mapped[Optional[str]] = mapped_column(String(30), nullable=True)
    pass_method: Mapped[Optional[str]] = mapped_column(String(10), nullable=True)
    exclude: Mapped[bool] = mapped_column(Boolean, default=False)
    attempts: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    refresh_hz: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    dropped_pct: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    effective_hz: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    raw_path: Mapped[Optional[str]] = mapped_column(String(500), nullable=True)   # ไฟล์ CSV สัญญาณดิบของ Trial
    metric_mean: Mapped[Optional[float]] = mapped_column(Float, nullable=True)    # z/SNR เฉลี่ยทุกรอบที่วัด
    n_measure: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    order_pos: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)      # ตำแหน่งในลำดับสุ่ม (1–30)
    last_seq: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)       # ลำดับที่วัดจริงครั้งล่าสุด
    history: Mapped[Optional[list]] = mapped_column(JSON, nullable=True)          # ผลวัดทุกรอบ
    recorded_at: Mapped[Optional[str]] = mapped_column(String(40), nullable=True)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=now, onupdate=now)


class CalibrationResult(Base):
    """ผลสรุป Best Stim รายความถี่ของอาสาสมัคร (ตามที่แสดงในหน้า Stim Calibration)"""
    __tablename__ = "calibration_results"
    __table_args__ = (UniqueConstraint("team_id", "participant_code", "freq_base", name="uq_calib_result"),)
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    team_id: Mapped[int] = mapped_column(ForeignKey("teams.id", ondelete="CASCADE"), index=True)
    participant_code: Mapped[str] = mapped_column(String(64), index=True)
    freq_base: Mapped[float] = mapped_column(Float)
    best_stim: Mapped[Optional[str]] = mapped_column(String(30), nullable=True)
    final_stim: Mapped[Optional[str]] = mapped_column(String(30), nullable=True)
    locked: Mapped[bool] = mapped_column(Boolean, default=False)
    delta: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    recal_rounds: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)      # Recalibrate ไปแล้วกี่รอบ
    is_fallback: Mapped[bool] = mapped_column(Boolean, default=False)                # เลือกแบบ Fallback (ไม่ผ่านเกณฑ์)
    fallback_mean: Mapped[Optional[float]] = mapped_column(Float, nullable=True)     # z (หรือ SNR) เฉลี่ยทุกรอบของตัวที่เลือก
    fallback_weak: Mapped[Optional[bool]] = mapped_column(Boolean, nullable=True)    # ต่ำกว่าเกณฑ์เตือน = ไม่มี SSVEP ชัด
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=now, onupdate=now)


class ExperimentSession(Base):
    __tablename__ = "experiment_sessions"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    team_id: Mapped[int] = mapped_column(ForeignKey("teams.id", ondelete="CASCADE"), index=True)
    participant_code: Mapped[str] = mapped_column(String(64), index=True)
    saved_by: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    excel_path: Mapped[Optional[str]] = mapped_column(String(500), nullable=True)
    subject_info: Mapped[Optional[dict]] = mapped_column(JSON, nullable=True)
    itr: Mapped[Optional[dict]] = mapped_column(JSON, nullable=True)
    n_trials: Mapped[int] = mapped_column(Integer, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=now)


class TrialLog(Base):
    __tablename__ = "trial_logs"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    session_id: Mapped[int] = mapped_column(ForeignKey("experiment_sessions.id", ondelete="CASCADE"), index=True)
    team_id: Mapped[int] = mapped_column(Integer, index=True)
    participant_code: Mapped[str] = mapped_column(String(64), index=True)
    condition: Mapped[Optional[str]] = mapped_column(String(60), nullable=True)
    block_no: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    trial_no: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    actual_target: Mapped[Optional[str]] = mapped_column(String(40), nullable=True)
    predicted_target: Mapped[Optional[str]] = mapped_column(String(40), nullable=True)
    target_frequency: Mapped[Optional[str]] = mapped_column(String(30), nullable=True)
    correct: Mapped[Optional[bool]] = mapped_column(Boolean, nullable=True)
    perclos: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    stim_duration_s: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    refresh_hz: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    dropped_pct: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    effective_hz: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    trial_end_time: Mapped[Optional[str]] = mapped_column(String(40), nullable=True)
    data: Mapped[Optional[dict]] = mapped_column(JSON, nullable=True)   # ฟิลด์ทั้งหมดจากหน้าเว็บ


class FatigueRating(Base):
    __tablename__ = "fatigue_ratings"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    session_id: Mapped[int] = mapped_column(ForeignKey("experiment_sessions.id", ondelete="CASCADE"), index=True)
    team_id: Mapped[int] = mapped_column(Integer, index=True)
    participant_code: Mapped[str] = mapped_column(String(64), index=True)
    condition: Mapped[Optional[str]] = mapped_column(String(60), nullable=True)
    after_trial: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    mental: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    eye: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    perclos: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    eeg_level: Mapped[Optional[str]] = mapped_column(String(40), nullable=True)
    will_continue: Mapped[Optional[str]] = mapped_column(String(40), nullable=True)
    rest_s: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    data: Mapped[Optional[dict]] = mapped_column(JSON, nullable=True)


class DataFile(Base):
    """ไฟล์สัญญาณ / รายงานบนดิสก์ (เก็บเฉพาะ path)"""
    __tablename__ = "data_files"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    team_id: Mapped[int] = mapped_column(ForeignKey("teams.id", ondelete="CASCADE"), index=True)
    participant_code: Mapped[Optional[str]] = mapped_column(String(64), index=True, nullable=True)
    kind: Mapped[str] = mapped_column(String(40))   # recording_mat | recording_csv | calib_raw_csv | session_xlsx
    path: Mapped[str] = mapped_column(String(500))
    size_bytes: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    meta: Mapped[Optional[dict]] = mapped_column(JSON, nullable=True)
    created_by: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=now)


# ---------------------------------------------------------------- engine
_engine = None
_SessionLocal: Optional[sessionmaker] = None
ENABLED = False   # True เมื่อ init_db สำเร็จ (โหมดไม่ใช้ฐานข้อมูล = False ตลอด)


def database_url() -> str:
    url = os.environ.get("DATABASE_URL", "").strip()
    if url:
        return url
    host = os.environ.get("DB_HOST", "127.0.0.1")
    port = os.environ.get("DB_PORT", "3306")
    name = os.environ.get("DB_NAME", "ssvep")
    user = os.environ.get("DB_USER", "ssvep")
    pw = os.environ.get("DB_PASSWORD", "")
    from urllib.parse import quote_plus
    return f"mysql+pymysql://{quote_plus(user)}:{quote_plus(pw)}@{host}:{port}/{name}?charset=utf8mb4"


def ensure_schema(engine) -> None:
    """สร้างตารางที่ยังไม่มี + เพิ่มคอลัมน์ใหม่ให้ตารางเดิม (ADD COLUMN เท่านั้น ไม่ลบ/ไม่แก้ข้อมูลเดิม)
    ทำงานซ้ำได้ — ให้ผลเดียวกับ backend/sql/migration_v4_accounts_teams.sql"""
    before = set(inspect(engine).get_table_names())
    Base.metadata.create_all(engine)
    wanted = {"users": {"is_active": "TINYINT(1) NOT NULL DEFAULT 1"},
              "teams": {"allow_member_manage": "TINYINT(1) NOT NULL DEFAULT 0", "deleted_at": "DATETIME NULL"}}
    insp = inspect(engine)
    with engine.begin() as c:
        for table, cols in wanted.items():
            have = {x["name"] for x in insp.get_columns(table)}
            for col, ddl in cols.items():
                if col not in have:
                    c.execute(text(f"ALTER TABLE {table} ADD COLUMN {col} {ddl}"))
                    print(f"[DB] เพิ่มคอลัมน์ {table}.{col}")
        if "invitations" in before and "team_invitations" not in before:
            cols = "id, team_id, email, invited_by, status, created_at, responded_at"
            n = c.execute(text(f"INSERT INTO team_invitations ({cols}) SELECT {cols} FROM invitations")).rowcount
            print(f"[DB] คัดลอกคำเชิญเดิม {n} รายการ -> team_invitations (ตารางเดิมยังอยู่)")


def init_db(url: Optional[str] = None):
    global _engine, _SessionLocal
    url = url or database_url()
    kw = {"pool_pre_ping": True, "future": True}
    if url.startswith("mysql"):
        kw["pool_recycle"] = 3600
    _engine = create_engine(url, **kw)
    ensure_schema(_engine)
    _SessionLocal = sessionmaker(bind=_engine, expire_on_commit=False, future=True)
    global ENABLED
    ENABLED = True
    safe = url.split("@")[-1] if "@" in url else url
    print(f"[DB] เชื่อมต่อฐานข้อมูลแล้ว: {safe}")
    return _engine


@contextmanager
def session_scope() -> Iterator[Session]:
    if _SessionLocal is None:
        init_db()
    s = _SessionLocal()
    try:
        yield s
        s.commit()
    except Exception:
        s.rollback()
        raise
    finally:
        s.close()


def all_team_ids():
    with session_scope() as s:
        return [t for (t,) in s.execute(select(Team.id).where(Team.deleted_at.is_(None))).all()]
