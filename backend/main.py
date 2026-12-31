import os
import sys
import time
import socket
import asyncio
import subprocess
import threading
import re
import traceback
from pathlib import Path
from datetime import datetime
from typing import Optional, Dict, Any, List
from contextlib import asynccontextmanager

from fastapi import FastAPI, WebSocket, WebSocketDisconnect, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse
from pydantic import BaseModel

# เพิ่ม Path ของโฟลเดอร์ backend, devices, services และโฟลเดอร์ราก
BACKEND_DIR = Path(__file__).resolve().parent
PROJECT_ROOT = BACKEND_DIR.parent
for p in [
    str(BACKEND_DIR),
    str(BACKEND_DIR / "devices"),
    str(BACKEND_DIR / "services"),
    str(PROJECT_ROOT),
]:
    if p not in sys.path:
        sys.path.insert(0, p)

try:
    import config
    EEG_SAMPLING_RATE = getattr(config, "EEG_SAMPLING_RATE", 250)
except Exception:
    EEG_SAMPLING_RATE = 250

DATA_EXPORTS_DIR = BACKEND_DIR / "data_exports"
DATA_EXPORTS_DIR.mkdir(parents=True, exist_ok=True)

from eye_calibration import EyeCalibrationEngine
from services.session_logger import SessionLogger
from services.calibration_store import CalibrationStore
from services.calibration_logic import FREQ_BASES, HARMONICS, build_trial_plan
from services import calibration_logic
from services import ssvep_psd

# เกณฑ์ Pass ของ Stim Calibration (snr | z) — Python และหน้าเว็บใช้ค่าเดียวกันผ่าน /api/calibration/config
_pm = str(getattr(config, "CALIBRATION_PASS_METHOD", "z") if "config" in globals() else "z").lower()
# calibration_store.py ใช้ services.calibration_logic โมดูลเดียวกัน -> หน้าเว็บ / Excel / DB ใช้เกณฑ์เดียวกัน
calibration_logic.PASS_METHOD = _pm if _pm in ("snr", "z") else "z"
calibration_logic.SNR_MIN = float(ssvep_psd.SNR_MIN)
import numpy as np

EEG_CHANNEL_NAMES = getattr(config, "EEG_CHANNELS", ["Pz", "O1", "O2"]) if "config" in globals() else ["Pz", "O1", "O2"]
from fastapi.responses import Response

# ---------------------------------------------------------------- ฐานข้อมูล + บัญชี + ทีม
# ข้อมูลทุกอย่างแยกตามทีม: data_exports/teams/team_<id>/ (services/workspace.py)
# ตัวแปรเดิมด้านล่าง (cal_engine, calibration_store, session_logger, session_recorder, participant_data,
# CALIB_RAW_DIR, CALIBRATION_XLSX_PATH) เป็น TeamProxy -> ชี้ไปยังทีมของผู้ใช้ที่ส่ง request นั้นอัตโนมัติ
from services import db as app_db
from services import db_sync
from services import auth as app_auth
from services.auth import AuthMiddleware, TeamProxy, current_team
from services.workspace import WorkspaceRegistry

# เปิด/ปิด MySQL + ระบบบัญชี: config.USE_DATABASE หรือ USE_DATABASE=0/1 ใน backend/.env (อ่านแล้วตอน import services.db)
_env_use_db = os.environ.get("USE_DATABASE", "").strip().lower()
USE_DATABASE = (_env_use_db in ("1", "true", "yes", "on")) if _env_use_db else bool(
    getattr(config, "USE_DATABASE", False) if "config" in globals() else False)
if USE_DATABASE:
    try:
        app_db.init_db()
    except Exception as _db_err:
        print("=" * 64)
        print(f"[DB] เชื่อมต่อ MySQL ไม่สำเร็จ: {_db_err}")
        print("     ตรวจว่า MySQL ทำงานอยู่ และตั้งค่า backend/.env แล้ว (คัดลอกจาก .env.example)")
        print("     ดูขั้นตอนใน DEPLOY_MYSQL_AUTH.md  (หรือปิดไว้ก่อน: USE_DATABASE=0)")
        print("=" * 64)
        raise SystemExit(1)
else:
    app_auth.DEFAULT_TEAM = 0   # ไม่มีการเข้าระบบ: ทุก request ใช้โฟลเดอร์ data_exports เดิม
    print("[DB] ปิดการใช้ฐานข้อมูลและระบบบัญชี (USE_DATABASE = False) — ข้อมูลอยู่ที่ backend/data_exports/")
TEAMS_DIR = DATA_EXPORTS_DIR / "teams"
_calib_xlsx = getattr(config, "CALIBRATION_XLSX_PATH", None) if "config" in globals() else None
LOCAL_CALIBRATION_XLSX = Path(_calib_xlsx) if _calib_xlsx else (DATA_EXPORTS_DIR / "Calibrate_Stim.xlsx")

cal_engine = TeamProxy(lambda tid: workspaces.get(tid), "cal_engine")

CALIBRATION_XLSX_PATH = TeamProxy(lambda tid: workspaces.get(tid), "calibration_xlsx_path")
CALIBRATION_SIMULATE = (os.environ.get("SSVEP_SIMULATE_EEG") == "1") or bool(
    getattr(config, "CALIBRATION_SIMULATE_EEG", False) if "config" in globals() else False)
calibration_store = TeamProxy(lambda tid: workspaces.get(tid), "calibration_store")
session_logger = TeamProxy(lambda tid: workspaces.get(tid), "session_logger")

# บันทึกสัญญาณต่อเนื่อง (ดิบ + กรองแล้ว + เหตุการณ์) -> data_exports/recordings/<รหัส>/{calibration|stimulation}/
from services.session_recorder import SessionRecorder
RECORDINGS_DIR = DATA_EXPORTS_DIR / "recordings"
session_recorder = TeamProxy(lambda tid: workspaces.get(tid), "session_recorder")
recording_owner = {"ws": None}

# โมเดลความล้า (O1 Alpha/Beta Ratio Skewness) — services/fatigue_online.py + online_fatigue.py + cwt_py.py
from services.fatigue_online import FatigueEngine
FATIGUE_SETTINGS_PATH = BACKEND_DIR / "services" / "Online_Feature_FS_O1_Alpha_Beta_Ratio_Skewness.json"
fatigue_engine = FatigueEngine(FATIGUE_SETTINGS_PATH)
workspaces = WorkspaceRegistry(TEAMS_DIR, BACKEND_DIR / "templates" / "Calibrate_Stim_template.xlsx",
                               str(FATIGUE_SETTINGS_PATH), fatigue_engine.settings_rows,
                               local_dir=None if USE_DATABASE else DATA_EXPORTS_DIR,
                               local_xlsx=None if USE_DATABASE else LOCAL_CALIBRATION_XLSX)

# ทะเบียนอาสาสมัครกลาง + จัดการไฟล์ / ถังขยะ (ลบถาวรอัตโนมัติเมื่อครบ 30 วัน)
from services.participant_data import ParticipantData
participant_data = TeamProxy(lambda tid: workspaces.get(tid), "participant_data")


class CalFramePayload(BaseModel):
    phase: str
    elapsed_sec: float
    left_ear: Optional[float] = None
    right_ear: Optional[float] = None
    is_valid: bool = False


class CalFinishPayload(BaseModel):
    participant_id: str = "SUB-01"
    session_id: str = "SESSION-01"


class CalSavePayload(BaseModel):
    participant_id: str
    session_id: str = ""
    left_open_ear: float
    right_open_ear: float
    left_closed_ear: float
    right_closed_ear: float
    left_ear_threshold: float
    right_ear_threshold: float
    valid_frame_rate: float
    validation_accuracy: float
    calibration_status: str


# ==============================================================================
# 1. ระบบเชื่อมต่อบอร์ดรับสัญญาณสมอง (Unicorn Hybrid Black + Auto LSL Launcher)
# ==============================================================================
class UnicornManager:
    def __init__(self):
        self.device = None
        self.lsl_process: Optional[subprocess.Popen] = None
        self.connected = False
        self.mode = "DISCONNECTED"
        self.device_name = "Unicorn EEG (Disconnected)"
        self.error_msg = ""

    def _find_lsl_streamer_script(self) -> Optional[Path]:
        candidates = [
            PROJECT_ROOT / "s3e1_bci_core.py",
            BACKEND_DIR / "s3e1_bci_core.py",
            BACKEND_DIR / "services" / "s3e1_bci_core.py",
        ]
        for path in candidates:
            if path.exists():
                return path
        return None

    def _start_lsl_streamer_background(self):
        """เปิดสคริปต์ดึงสัญญาณหมวก Unicorn -> LSL ในเบื้องหลังอัตโนมัติ"""
        script_path = self._find_lsl_streamer_script()
        if not script_path:
            print("[EEG] ไม่พบไฟล์ s3e1_bci_core.py")
            return
        try:
            env = os.environ.copy()
            env["PYTHONIOENCODING"] = "utf-8"
            self.lsl_process = subprocess.Popen(
                [sys.executable, "-u", str(script_path)],
                cwd=str(script_path.parent),
                env=env,
            )
            print(f"[EEG] เปิดตัวรับสัญญาณเบื้องหลัง ({script_path.name}) อัตโนมัติแล้ว")
            time.sleep(2.0)
        except Exception as e:
            print(f"[EEG] ไม่สามารถเปิดสคริปต์เบื้องหลังอัตโนมัติ: {e}")

    def initialize(self):
        self._start_lsl_streamer_background()

        try:
            from unicorn_eeg import UnicornEEGDevice  # type: ignore
            UnicornEEGDevice.recorder = session_recorder
            UnicornEEGDevice.fatigue_engine = fatigue_engine
            self.device = UnicornEEGDevice()
            self.device.connect(allow_simulation=False)
            raw_mode = getattr(self.device, "mode", "DISCONNECTED")
            self.connected = (raw_mode == "UNICORN_LIVE")
            self.mode = "UNICORN_LIVE" if self.connected else "DISCONNECTED"
            if self.connected:
                self.device_name = getattr(self.device, "device_name", "Core4_EEG (LSL: Pz, O1, O2)")
                print(f"[EEG] เชื่อมต่อ {self.device_name} สำเร็จ")
            else:
                self.device_name = "Unicorn EEG (Disconnected)"
                print("[EEG] ยังไม่พบหมวก Unicorn กำลังรอสัญญาณเชื่อมต่อจริง...")
        except Exception as e:
            self.connected = False
            self.mode = "DISCONNECTED"
            self.error_msg = str(e)
            print(f"[EEG] ยังไม่พบหมวก Unicorn: {e}")

    def _try_reconnect_if_needed(self):
        if self.connected and self.device is not None and getattr(self.device, "mode", "") == "UNICORN_LIVE":
            return
        try:
            if self.device is None:
                from unicorn_eeg import UnicornEEGDevice  # type: ignore
                UnicornEEGDevice.recorder = session_recorder
                UnicornEEGDevice.fatigue_engine = fatigue_engine
                self.device = UnicornEEGDevice()
            self.device.connect(allow_simulation=False)
            if getattr(self.device, "mode", "") == "UNICORN_LIVE":
                self.connected = True
                self.mode = "UNICORN_LIVE"
                self.device_name = getattr(self.device, "device_name", "Core4_EEG (LSL: Pz, O1, O2)")
                print(f"[EEG] เชื่อมต่อ LSL '{self.device_name}' สำเร็จแล้ว")
        except Exception:
            self.connected = False
            self.mode = "DISCONNECTED"

    def get_display_samples(self, since_seq):
        dev = self.device
        if dev is None or not self.connected or not hasattr(dev, "get_display_samples"):
            return [], since_seq
        try:
            return dev.get_display_samples(since_seq)
        except Exception:
            return [], since_seq

    def get_latest_packet(self) -> Dict[str, Any]:
        if self.device is not None:
            try:
                pkt = self.device.read_sample()
                if isinstance(pkt, dict) and "channels" in pkt:
                    is_live = (pkt.get("mode") == "UNICORN_LIVE")
                    self.mode = "UNICORN_LIVE" if is_live else "DISCONNECTED"
                    self.connected = is_live
                    qualities = pkt.get("quality", [0, 0, 0]) if is_live else [0, 0, 0]
                    avg_q = sum(qualities) / len(qualities) if qualities else 0
                    return {
                        "channels": pkt["channels"] if is_live else [0.0, 0.0, 0.0],
                        "quality": qualities,
                        "signal_quality_ok": is_live and (avg_q >= 60),
                        "mode": self.mode,
                        "connected": self.connected,
                        # วินาทีนับจากได้รับ sample ล่าสุด (None = ยังไม่เคยได้รับ) -> ใช้ตรวจสัญญาณหาย
                        "data_age_s": pkt.get("data_age_s"),
                    }
            except Exception:
                pass

        self.connected = False
        self.mode = "DISCONNECTED"
        return {
            "channels": [0.0, 0.0, 0.0],
            "quality": [0, 0, 0],
            "signal_quality_ok": False,
            "mode": "DISCONNECTED",
            "connected": False,
            "data_age_s": None,
        }

    def start_trial(self):
        if self.device is not None and hasattr(self.device, "start_trial_capture"):
            try:
                self.device.start_trial_capture()
            except Exception as e:
                print(f"[EEG] start_trial_capture error: {e}")

    def analyze_trial(self, condition: str, target_pos: str, target_modes: Optional[Dict[str, str]] = None) -> Dict[str, Any]:
        freq_mode = "Mixed" if ("Mixed" in condition or "Harmonic" in condition or "ผสม" in condition) else "Fundamental"

        if self.connected and self.device is not None and hasattr(self.device, "stop_and_analyze_trial"):
            try:
                res = self.device.stop_and_analyze_trial(freq_mode=freq_mode, target_modes=target_modes)
                if isinstance(res, dict) and res.get("predicted_pos"):
                    return {
                        "predicted_pos": res["predicted_pos"],
                        "confidence": res.get("cca_score", 0.0),
                        "cca_score": res.get("cca_score", 0.0),
                        "feedback_method": res.get("feedback_method"),
                        "methods": res.get("methods"),
                        "window_sec": res.get("window_sec"),
                        "source": "UNICORN_LIVE",
                    }
            except Exception as e:
                print(f"[EEG] stop_and_analyze_trial error: {e}")

        return {
            "predicted_pos": None,
            "confidence": 0.0,
            "cca_score": 0.0,
            "source": "DISCONNECTED",
        }

    def stop_capture_window(self):
        """คืนหน้าต่างสัญญาณดิบที่เก็บตั้งแต่ start_trial() (None ถ้าไม่มีหมวก)"""
        if self.connected and self.device is not None and hasattr(self.device, "stop_capture_window"):
            try:
                return self.device.stop_capture_window()
            except Exception as e:
                print(f"[EEG] stop_capture_window error: {e}")
        return None

    def close(self):
        if self.device is not None and hasattr(self.device, "disconnect"):
            try:
                self.device.disconnect()
            except Exception:
                pass
        if self.lsl_process is not None:
            try:
                self.lsl_process.terminate()
                self.lsl_process.wait(timeout=2)
            except Exception:
                try:
                    self.lsl_process.kill()
                except Exception:
                    pass
            self.lsl_process = None


eeg_manager = UnicornManager()


@asynccontextmanager
async def lifespan(app: FastAPI):
    print("=" * 64)
    print("กำลังเริ่มต้นระบบ SSVEP BCI & Fatigue Assessment Server...")
    eeg_manager.initialize()

    def _backfill_all():
        # ผล Calibration รุ่นก่อน -> คำนวณ class_scores จากสัญญาณดิบที่เก็บไว้ เพื่อใช้เกณฑ์ ก. ได้ทันที
        # (ทำทีละทีม; การสร้างพื้นที่ทีมจะล้างถังขยะที่ครบ 30 วันให้ด้วย)
        for tid in (app_db.all_team_ids() if USE_DATABASE else [0]):
            tok = current_team.set(tid)
            try:
                for p in calibration_store.list_participants():
                    try:
                        _backfill_class_scores(p["participant_id"])
                    except Exception:
                        traceback.print_exc()
            except Exception:
                traceback.print_exc()
            finally:
                current_team.reset(tok)
    threading.Thread(target=_backfill_all, daemon=True).start()
    print(f"โฟลเดอร์จัดเก็บข้อมูล Excel: {DATA_EXPORTS_DIR}")
    print("เปิดหน้าเว็บได้ที่: http://127.0.0.1:8000")
    print("=" * 64)
    yield
    print("กำลังปิดการเชื่อมต่ออุปกรณ์และโปรเซสทั้งหมด...")
    try:
        for ws in workspaces.loaded():
            ws.session_recorder.shutdown()   # ปิดไฟล์บันทึกที่ค้างอยู่ให้เรียบร้อยก่อนปิดอุปกรณ์
    except Exception:
        traceback.print_exc()
    eeg_manager.close()


app = FastAPI(
    title="SSVEP BCI & Mental Fatigue Assessment API",
    version="2.6.0",
    lifespan=lifespan,
)

# REST API ของแท็บ 04 ข้อมูลอาสาสมัคร / ถังขยะ / สถานะการบันทึก (routes/participants.py)
from routes import participants as participants_routes
app.include_router(participants_routes.init(participant_data, session_recorder, calibration_store))
# สมัคร / เข้าระบบ / ลืมรหัสผ่าน / บัญชี / ทีม / คำเชิญ
if USE_DATABASE:
    from routes import auth_routes
    app.include_router(auth_routes.router)
else:
    @app.get("/api/auth/me")
    def auth_disabled_me():
        """โหมดไม่ใช้ฐานข้อมูล: หน้าเว็บรู้ว่าไม่ต้องเข้าระบบ"""
        return {"auth_disabled": True, "user": {"id": 0, "email": "", "username": "เครื่องนี้"},
                "teams": [{"id": 0, "name": "เครื่องนี้ (ไม่ใช้ฐานข้อมูล)", "is_owner": True, "members": 1}],
                "current_team_id": 0, "invitations": [], "smtp_configured": False}

# หน้าเว็บและ API อยู่ origin เดียวกัน -> ไม่เปิด CORS ให้ทุกเว็บ (ถ้าต้องการให้ระบุใน .env: ALLOWED_ORIGINS)
_allowed = [o.strip() for o in os.environ.get("ALLOWED_ORIGINS", "").split(",") if o.strip()]
if not USE_DATABASE:
    # โหมดไม่ใช้ฐานข้อมูล = เหมือนเดิม (เปิดหน้าเว็บจากไฟล์ file:// ได้)
    app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_credentials=False,
                       allow_methods=["*"], allow_headers=["*"])
elif _allowed:
    app.add_middleware(CORSMiddleware, allow_origins=_allowed, allow_credentials=True,
                       allow_methods=["*"], allow_headers=["*"])
# ตรวจการเข้าระบบทุก request / WebSocket และกำหนดทีมที่ใช้งาน (services/auth.py)
if USE_DATABASE:
    app.add_middleware(AuthMiddleware)


class SessionExportPayload(BaseModel):
    filename: Optional[str] = None
    csv_content: Optional[str] = None
    subject_info: Optional[Dict[str, Any]] = None
    trial_logs: Optional[List[Dict[str, Any]]] = None
    fatigue_checkpoints: Optional[List[Dict[str, Any]]] = None
    fatigue_score: Optional[int] = None
    eye_fatigue_score: Optional[int] = None
    itr: Optional[Dict[str, Any]] = None   # ผล ITR จาก ITRCalculator (หน้าเว็บ) -> ชีต ITR_* ในรายงาน


# ==============================================================================
# 2. REST API ENDPOINTS
# ==============================================================================
@app.post("/api/cal/reset")
def cal_reset():
    cal_engine.reset_session()
    return {"status": "reset"}


@app.post("/api/cal/frame")
def cal_add_frame(payload: CalFramePayload):
    cal_engine.add_frame(
        phase=payload.phase,
        elapsed_sec=payload.elapsed_sec,
        left_ear=payload.left_ear,
        right_ear=payload.right_ear,
        is_valid=payload.is_valid,
    )
    return {"ok": True}


@app.post("/api/cal/finish")
def cal_finish(payload: CalFinishPayload):
    return cal_engine.evaluate_and_save(
        participant_id=payload.participant_id,
        session_id=payload.session_id,
    )


@app.post("/api/cal/save")
def cal_save(payload: CalSavePayload):
    return cal_engine.save_result(payload.model_dump() if hasattr(payload, "model_dump") else payload.dict())


@app.get("/api/cal/verify-set")
def cal_verify_set():
    return cal_engine.verify_before_set()


@app.get("/api/health")
def health_check():
    return {
        "status": "ok",
        "eeg_mode": eeg_manager.mode,
        "connected": eeg_manager.connected,
        "device": eeg_manager.device_name,
        "sampling_rate": EEG_SAMPLING_RATE,
    }


@app.post("/api/save-session")
def save_experiment_session(payload: SessionExportPayload):
    try:
        data = payload.model_dump() if hasattr(payload, "model_dump") else payload.dict()
        file_path = session_logger.save_session_excel(data)
        db_sync.save_session(data, str(file_path))
        return {
            "status": "saved",
            "filename": os.path.basename(file_path),
            "path": str(file_path),
        }
    except Exception as e:
        traceback.print_exc()
        raise HTTPException(status_code=500, detail=f"บันทึกไฟล์ Excel ไม่สำเร็จ: {e}")


# ==============================================================================
# 2.1 PERSONALIZED STIMULUS CALIBRATION
# ==============================================================================
class CalibrationSavePayload(BaseModel):
    subject: Optional[Dict[str, Any]] = None
    trials: List[Dict[str, Any]] = []
    locks: Optional[Dict[str, Any]] = None        # ล็อก Best Stim รายความถี่ (stim-calibration.js)
    round1_done: Optional[bool] = None            # ครบ 30 Trials รอบแรกแล้วหรือยัง
    trial_order: Optional[List[int]] = None       # ลำดับ TrID ที่สุ่มให้คนนี้ (stim-calibration.js)


class CalibrationDeltaPayload(BaseModel):
    delta: float


def _calibration_response(rec: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    out: Dict[str, Any] = {
        "delta": calibration_store.get_delta(),
        "excel": calibration_store.excel_status,
        "simulate": CALIBRATION_SIMULATE,
        "record": rec,
    }
    if rec:
        ev = calibration_store.evaluate(rec)
        out["evaluation"] = {"rows": {str(k): v for k, v in ev["rows"].items()},
                             "best": {str(k): v for k, v in ev["best"].items()},
                             "final": {str(k): v for k, v in ev["final"].items()},
                             "locked": {str(k): v for k, v in ev.get("locked", {}).items()},
                             "fallback": {str(k): v for k, v in ev.get("fallback", {}).items()},
                             "recal": {str(k): v for k, v in ev.get("recal", {}).items()}}
    return out


CALIB_RAW_DIR = TeamProxy(lambda tid: workspaces.get(tid), "calib_raw_dir")


def _save_calibration_raw(status: Dict[str, Any], window, source: str, res: Dict[str, Any]) -> None:
    """เก็บสัญญาณดิบของแต่ละ Trial ใน Stim Calibration เป็น CSV (ใช้ตรวจสอบย้อนหลัง)
    data_exports/calibration/raw_eeg/<participant>/Tr01_CBFun_6Hz.csv : time_s, Pz, O1, O2
    และพิมพ์ SNR แยกรายช่องที่หน้าต่าง console เพื่อดูว่าช่องไหนมี SSVEP"""
    import csv
    import re as _re
    arr = np.asarray(window, dtype=float)
    pid = _re.sub(r"[^A-Za-z0-9_-]+", "_", str(status.get("participant_id") or "UNKNOWN")) or "UNKNOWN"
    tr = int(status.get("tr_id") or 0)
    stim = _re.sub(r"[^A-Za-z0-9]+", "", str(status.get("stim_id") or "Stim"))
    fb = status.get("freq_base")
    folder = CALIB_RAW_DIR / pid
    folder.mkdir(parents=True, exist_ok=True)
    names = list(EEG_CHANNEL_NAMES)[: arr.shape[1]] if arr.ndim == 2 else ["signal"]
    path = folder / f"Tr{tr:02d}_{stim}_{fb}Hz.csv"
    with open(path, "w", newline="", encoding="utf-8") as fh:
        w = csv.writer(fh)
        w.writerow(["time_s"] + names)
        for i, row in enumerate(arr if arr.ndim == 2 else arr[:, None]):
            w.writerow([f"{i / ssvep_psd.FS:.4f}"] + [f"{float(v):.4f}" for v in row])
    # SNR แยกรายช่อง (วิธีเดียวกับค่า SNR ในตาราง แต่ใช้ทีละช่องแทนค่าเฉลี่ย O1/O2)
    per_ch = []
    if arr.ndim == 2:
        for ci, name in enumerate(names):
            r = ssvep_psd.analyze_calibration_trial(arr[:, ci], fb, status.get("freq_type") or "Fundamental")
            per_ch.append(f"{name}={r.get('snr')}")
    print(f"[Calib RAW] {pid} Tr{tr:02d} {stim} {fb}Hz n={len(arr)} ({len(arr) / ssvep_psd.FS:.2f}s) "
          f"SNR O1O2avg={res.get('snr')} | " + " ".join(per_ch) + f" | {source} -> {path.name}")


def _analyze_calibration_phase(status: Dict[str, Any], elapsed_sec: float) -> Dict[str, Any]:
    """วิเคราะห์ 1 Trial ของ Stim Calibration (เรียกใน thread แยก) — วิธีตาม FFT_PSD_Classification_SecondEven.m"""
    window = eeg_manager.stop_capture_window()
    source = "UNICORN_LIVE" if window is not None else "DISCONNECTED"
    fb = float(status.get("freq_base") or 0)
    freq_type = status.get("freq_type") or ("Mix" if status.get("freq_harmonic") else "Fundamental")
    if window is None and CALIBRATION_SIMULATE:
        import random
        source = "SIMULATED"
        secs = max(2.0, min(float(elapsed_sec or 0), 60.0))
        fh = status.get("freq_harmonic")
        freqs = [fb] + ([float(fh)] if fh else [])
        window = ssvep_psd.synthesize_window(secs, freqs, amp_uv=random.uniform(0.2, 3.0))
    res = ssvep_psd.analyze_calibration_trial(window, fb, freq_type) if window is not None else {}
    gap = getattr(eeg_manager.device, "last_capture_gap", None) if source == "UNICORN_LIVE" else None
    if gap:
        res = {**res, "data_gap": bool(gap.get("data_gap")), "max_gap_s": gap.get("max_gap_s")}
    if window is not None:
        try:
            _save_calibration_raw(status, window, source, res)
        except Exception:
            traceback.print_exc()
    return {"type": "CALIB_RESULT", "tr_id": status.get("tr_id"), "stim_id": status.get("stim_id"),
            "freq_base": status.get("freq_base"), "source": source, **res}


@app.get("/api/calibration/config")
def calibration_config():
    return {"delta": calibration_store.get_delta(), "trial_plan": build_trial_plan(),
            "freq_bases": FREQ_BASES, "harmonics": HARMONICS, "simulate": CALIBRATION_SIMULATE,
            "xlsx_path": str(CALIBRATION_XLSX_PATH), "excel": calibration_store.excel_status,
            "pass_method": calibration_logic.PASS_METHOD, "snr_min": calibration_logic.SNR_MIN,
            "max_recal_rounds": calibration_logic.MAX_RECAL_ROUNDS,
            "fallback_weak_z": calibration_logic.FALLBACK_WEAK_Z, "fallback_weak_snr": calibration_logic.FALLBACK_WEAK_SNR}


def _backfill_class_scores(pid: str):
    """ข้อมูล Calibration รุ่นก่อน (ไม่มี class_scores) -> คำนวณจากสัญญาณดิบ raw_eeg/<pid>/TrXX_*.csv ถ้ามี
    เพื่อให้ใช้เกณฑ์ ก. (z-score) ได้โดยไม่ต้อง Calibrate ใหม่"""
    rec = calibration_store.get_participant(pid)
    if not rec:
        return None
    folder = CALIB_RAW_DIR / re.sub(r"[^A-Za-z0-9_-]+", "_", str(pid))
    if not folder.exists():
        return rec
    changed = []
    for t in rec["trials"]:
        if t.get("class_scores") or not (t.get("attempts") or 0):
            continue
        files = sorted(folder.glob(f"Tr{int(t['TrID']):02d}_*.csv"))
        if not files:
            continue
        try:
            arr = np.loadtxt(files[-1], delimiter=",", skiprows=1)[:, 1:]
            res = ssvep_psd.analyze_calibration_trial(arr, t["Freq_base"], t.get("Freq_type") or "Fundamental")
        except Exception:
            traceback.print_exc()
            continue
        if res.get("class_scores"):
            changed.append({"TrID": t["TrID"], "class_scores": res["class_scores"],
                            "target_psd": res.get("target_psd")})
    if changed:
        print(f"[Calibration] {pid}: คำนวณ class_scores ย้อนหลังจากสัญญาณดิบ {len(changed)} Trials")
        rec = calibration_store.save_participant(pid, {"trials": changed})
    return rec


@app.get("/api/calibration/participant/{pid}")
def calibration_get(pid: str):
    try:
        rec = _backfill_class_scores(pid)
    except Exception:
        traceback.print_exc()
        rec = calibration_store.get_participant(pid)
    return _calibration_response(rec)


@app.put("/api/calibration/participant/{pid}")
def calibration_save(pid: str, payload: CalibrationSavePayload):
    try:
        data = payload.model_dump() if hasattr(payload, "model_dump") else payload.dict()
        rec = calibration_store.save_participant(pid, data)
        out = _calibration_response(rec)
        db_sync.save_calibration(pid, rec, calibration_store.evaluate(rec), calibration_store.get_delta(),
                                 CALIB_RAW_DIR._target())
        return out
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.put("/api/calibration/delta")
def calibration_set_delta(payload: CalibrationDeltaPayload):
    try:
        res = calibration_store.set_delta(payload.delta)
        res["excel"] = calibration_store.excel_status
        return res
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.get("/api/calibration/excel-status")
def calibration_excel_status():
    return calibration_store.excel_status


@app.get("/api/calibration/summary")
def calibration_summary():
    return {"delta": calibration_store.get_delta(), "participants": calibration_store.summary(),
            "excel": calibration_store.excel_status}


@app.get("/api/calibration/xlsx")
def calibration_download():
    data = calibration_store.build_workbook_bytes()
    return Response(content=data,
                    media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                    headers={"Content-Disposition": f'attachment; filename="{CALIBRATION_XLSX_PATH.name}"',
                             "Cache-Control": "no-store"})


# ==============================================================================
# 3. WEBSOCKET REAL-TIME STREAMING (/ws/eeg และ /ws/stream)
# ==============================================================================
async def _handle_eeg_websocket(websocket: WebSocket):
    await websocket.accept()
    send_lock = asyncio.Lock()

    async def safe_send(data: Dict[str, Any]):
        async with send_lock:
            await websocket.send_json(data)

    exp_state = {
        "is_running": False,
        "phase": "IDLE",
        "condition": "",
        "trial_num": 0,
        "target_pos": "center",
    }
    subject_info = {}
    calib_capture: Dict[str, float] = {}
    loop = asyncio.get_running_loop()

    def _pid(status: Dict[str, Any]) -> str:
        return str(status.get("participant_id") or subject_info.get("subject_id") or subject_info.get("id") or "UNKNOWN")

    async def _fatigue_trial(job: Dict[str, Any]):
        try:
            rec = await loop.run_in_executor(fatigue_engine.executor, fatigue_engine.process_job, job)
            await safe_send({"type": "FATIGUE_TRIAL", "condition": job["condition"], "trial_num": job["trial"],
                             "record": rec})
        except Exception:
            traceback.print_exc()

    async def _fatigue_rating(msg: Dict[str, Any]):
        try:
            rec = await loop.run_in_executor(
                fatigue_engine.executor, fatigue_engine.rating, _pid(msg), str(msg.get("condition") or ""),
                int(msg.get("mental") or 3), int(msg.get("eye") or 3), int(msg.get("after_trial") or 0),
                msg.get("perclos"), bool(msg.get("commit")))
            await safe_send({"type": "FATIGUE_LEVEL", "request_id": msg.get("request_id"),
                             "commit": bool(msg.get("commit")), "record": rec})
        except Exception as e:
            traceback.print_exc()
            await safe_send({"type": "FATIGUE_LEVEL", "request_id": msg.get("request_id"), "error": str(e)})

    # ส่งสถานะเริ่มต้นทันทีที่เชื่อมต่อ
    await safe_send({
        "type": "STATUS",
        "unicorn_connected": eeg_manager.connected,
        "device": eeg_manager.device_name,
    })

    async def receive_from_frontend():
        try:
            while True:
                msg = await websocket.receive_json()
                if not isinstance(msg, dict):
                    continue

                msg_type = msg.get("type")
                if msg_type == "SUBJECT_INFO" and isinstance(msg.get("data"), dict):
                    subject_info.update(msg["data"])
                    continue

                # ประเมินความล้าทุก 5 trial: คะแนนจิตใจ/ตา + PERCLOS -> ระดับ + Advice จากโมเดล
                if msg_type == "FATIGUE_RATING":
                    asyncio.create_task(_fatigue_rating(msg))
                    continue

                # ผู้ถูกทดสอบเลือกพัก -> trial ถัดไปเริ่ม baseline group ใหม่ (G#R#) เหมือนช่วงพักใน offline
                if msg_type == "FATIGUE_REST":
                    try:
                        fatigue_engine.mark_rest(_pid(msg), str(msg.get("condition") or ""),
                                                 int(msg.get("resume_trial") or 0))
                    except Exception as e:
                        print(f"[FATIGUE_REST] {e}")
                    continue

                # เริ่ม/หยุดบันทึกสัญญาณต่อเนื่อง (หน้าเว็บส่งมาเมื่อกดเริ่มดูตัวกระตุ้น / จบ / หยุด)
                if msg_type == "RECORDING":
                    action = str(msg.get("action") or "").lower()
                    if action == "start":
                        meta = dict(msg.get("meta") or {})
                        meta.setdefault("subject", dict(subject_info))
                        info = await asyncio.to_thread(session_recorder.start, msg.get("kind") or "stimulation",
                                                       msg.get("participant_id") or subject_info.get("id")
                                                       or subject_info.get("subject_id") or "UNKNOWN", meta)
                        recording_owner["ws"] = websocket
                    elif action == "mark":
                        session_recorder.mark(str(msg.get("event") or "MARK"), note=msg.get("note"),
                                              trial=msg.get("trial"), tr_id=msg.get("tr_id"))
                        info = session_recorder.status()
                    else:
                        saved = await asyncio.to_thread(session_recorder.stop, msg.get("reason") or "stop")
                        _record_files_to_db(saved)
                        recording_owner["ws"] = None
                        info = {**session_recorder.status(), "saved": saved}
                    await safe_send({"type": "RECORDING_STATUS", **info})
                    continue

                # รองรับทั้งรูปแบบ {type: "EXP_STATUS", data: {...}} และรูปแบบส่งตรง
                status_data = msg.get("data") if (msg_type == "EXP_STATUS" and isinstance(msg.get("data"), dict)) else msg

                prev_phase = exp_state.get("phase")
                if "target_modes" not in status_data:
                    exp_state["target_modes"] = None
                exp_state.update(status_data)
                curr_phase = exp_state.get("phase")
                if curr_phase != prev_phase:
                    session_recorder.mark_from_status(status_data)   # เหตุการณ์สำหรับไฟล์บันทึกต่อเนื่อง (ใช้ข้อมูลของข้อความนี้เท่านั้น)
                    # โมเดลความล้า: marker STIM / จบ trial (เฉพาะการทดลองจริง ไม่รวม Stim Calibration)
                    try:
                        job = fatigue_engine.on_phase(status_data, _pid(status_data))
                    except Exception:
                        traceback.print_exc()
                        job = None
                    if job:
                        asyncio.create_task(_fatigue_trial(job))

                if curr_phase == "STIM" and prev_phase != "STIM":
                    eeg_manager.start_trial()

                # ---------- Personalized Stimulus Calibration ----------
                if curr_phase == "CALIB_STIM" and prev_phase != curr_phase:
                    calib_capture["started"] = time.time()
                    eeg_manager.start_trial()
                if curr_phase == "CALIB_STIM_END" and prev_phase != curr_phase:
                    payload = await asyncio.to_thread(_analyze_calibration_phase, dict(exp_state),
                                                      time.time() - calib_capture.get("started", time.time()))
                    await safe_send(payload)

                if curr_phase == "TRIAL_END":
                    result = await asyncio.to_thread(
                        eeg_manager.analyze_trial,
                        condition=exp_state.get("condition", ""),
                        target_pos=exp_state.get("target_pos", "center"),
                        target_modes=exp_state.get("target_modes") or None,
                    )
                    await safe_send({
                        "type": "TRIAL_RESULT",
                        "trial_num": exp_state.get("trial_num", 0),
                        **result,
                    })
        except WebSocketDisconnect:
            pass
        except Exception:
            pass

    receiver_task = asyncio.create_task(receive_from_frontend())
    reconnect_tick = 0
    disp_seq = None  # ลำดับ sample ล่าสุดที่ส่งให้กราฟของ client นี้แล้ว

    try:
        while True:
            # ลองค้นหาสตรีม LSL ใหม่ทุก ๆ ~2 วินาที หากยังไม่เชื่อมต่อ
            if not eeg_manager.connected:
                reconnect_tick += 1
                if reconnect_tick >= 50:
                    reconnect_tick = 0
                    await asyncio.to_thread(eeg_manager._try_reconnect_if_needed)

            eeg_pkt = eeg_manager.get_latest_packet()
            if eeg_pkt["connected"]:
                if disp_seq is None:
                    _, disp_seq = eeg_manager.get_display_samples(None)
                    eeg_samples = []
                else:
                    eeg_samples, disp_seq = eeg_manager.get_display_samples(disp_seq)
            else:
                disp_seq, eeg_samples = None, []

            await safe_send({
                "type": "EEG_DATA",
                "timestamp": datetime.now().isoformat(),
                "unicorn_connected": eeg_pkt["connected"],
                "signal_quality_ok": eeg_pkt["signal_quality_ok"],
                "channels": eeg_pkt["channels"],
                "samples": eeg_samples,
                "quality": eeg_pkt["quality"],
                "data_age_s": eeg_pkt.get("data_age_s"),
                "recording": session_recorder.is_active(),
                "eeg": eeg_pkt,
                "experiment": exp_state,
            })
            # ส่งที่ ~50Hz เพื่อให้กราฟลื่นไหลและอัปเดตสถานะไว
            await asyncio.sleep(0.02)
    except WebSocketDisconnect:
        pass
    except Exception:
        pass
    finally:
        receiver_task.cancel()
        # หน้าเว็บที่สั่งบันทึกปิด/หลุด -> ปิดไฟล์ให้เรียบร้อย (ข้อมูลไม่หาย)
        if recording_owner.get("ws") is websocket and session_recorder.is_active():
            recording_owner["ws"] = None
            _record_files_to_db(await asyncio.to_thread(session_recorder.stop, "websocket_closed"))


def _record_files_to_db(saved):
    """ไฟล์บันทึกสัญญาณต่อเนื่อง (.mat / .csv) -> เก็บ path ลงตาราง data_files"""
    if not isinstance(saved, dict):
        return
    files = []
    if saved.get("mat"):
        files.append(("recording_mat", saved["mat"]))
    for pth in saved.get("csv") or []:
        files.append(("recording_csv", pth))
    db_sync.add_files(saved.get("participant_id"), files,
                      {k: saved.get(k) for k in ("kind", "reason", "started_at", "duration_s")})


@app.websocket("/ws/eeg")
async def websocket_eeg(websocket: WebSocket):
    await _handle_eeg_websocket(websocket)


@app.websocket("/ws/stream")
async def websocket_stream(websocket: WebSocket):
    await _handle_eeg_websocket(websocket)


# ==============================================================================
# 4. SERVE FRONTEND STATIC FILES (HTML / CSS / JS)
# ==============================================================================
FRONTEND_DIR = PROJECT_ROOT / "frontend"
if not FRONTEND_DIR.exists():
    FRONTEND_DIR = PROJECT_ROOT


@app.get("/")
def serve_index():
    index_file = FRONTEND_DIR / "index.html"
    if index_file.exists():
        return FileResponse(str(index_file))
    return {"message": "SSVEP BCI Backend Server is running."}


@app.get("/subject_display.html")
def serve_subject_display():
    sub_file = FRONTEND_DIR / "subject_display.html"
    if sub_file.exists():
        return FileResponse(str(sub_file))
    raise HTTPException(status_code=404, detail="subject_display.html not found")


if FRONTEND_DIR.exists():
    app.mount("/", StaticFiles(directory=str(FRONTEND_DIR), html=True), name="frontend")


def _is_port_in_use(host: str, port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.3)
        return s.connect_ex((host, port)) == 0


if __name__ == "__main__":
    import uvicorn

    HOST = os.environ.get("HOST", "127.0.0.1")   # ใช้ผ่านอินเทอร์เน็ต: คงไว้ 127.0.0.1 แล้วให้ reverse proxy (HTTPS) ส่งต่อมา
    PORT = int(os.environ.get("PORT", "8000"))

    if os.name == "nt" and _is_port_in_use(HOST, PORT):
        try:
            cmd = f"Get-NetTCPConnection -LocalPort {PORT} -ErrorAction SilentlyContinue | ForEach-Object {{ Stop-Process -Id $_.OwningProcess -Force }}"
            subprocess.run(["powershell", "-NoProfile", "-Command", cmd], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            time.sleep(0.6)
        except Exception:
            pass

    uvicorn.run("main:app", host=HOST, port=PORT, reload=False)