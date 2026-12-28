"""
services/workspace.py — ไฟล์ข้อมูลแยกตามทีม: data_exports/teams/team_<id>/
    calibration/participants/*.json, calibration/raw_eeg/<รหัส>/*.csv, Calibrate_Stim.xlsx,
    participants/, recordings/, _trash/, eye_calibration.csv, SSVEP_Session_*.xlsx
โครงสร้างภายในเหมือนโฟลเดอร์ data_exports เดิมทุกอย่าง (ข้อมูลเก่าไม่ถูกย้าย)
"""
from __future__ import annotations

import threading
import traceback
from pathlib import Path
from typing import Any, Dict


class TeamWorkspace:
    def __init__(self, team_id: int, root: Path, template_path: Path, fatigue_settings_path: str,
                 fatigue_settings_rows: Any, data_dir: Path = None, xlsx_path: Path = None):
        from eye_calibration import EyeCalibrationEngine
        from services.calibration_store import CalibrationStore
        from services.participant_data import ParticipantData
        from services.session_logger import SessionLogger
        from services.session_recorder import SessionRecorder

        self.team_id = team_id
        self.data_dir = Path(data_dir) if data_dir else Path(root) / f"team_{int(team_id)}"
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.calib_raw_dir = self.data_dir / "calibration" / "raw_eeg"
        self.calibration_xlsx_path = Path(xlsx_path) if xlsx_path else self.data_dir / "Calibrate_Stim.xlsx"
        self.cal_engine = EyeCalibrationEngine(csv_path=str(self.data_dir / "eye_calibration.csv"))
        self.calibration_store = CalibrationStore(data_dir=self.data_dir / "calibration", template_path=template_path,
                                                  xlsx_path=self.calibration_xlsx_path)
        self.session_logger = SessionLogger(export_dir=str(self.data_dir))
        self.session_logger.fatigue_settings_path = fatigue_settings_path
        self.session_logger.fatigue_settings_rows = fatigue_settings_rows
        self.session_recorder = SessionRecorder(self.data_dir / "recordings")
        self.participant_data = ParticipantData(self.data_dir, calibration_store=self.calibration_store,
                                                recorder=self.session_recorder)
        try:
            self.participant_data.purge_expired()
            self.participant_data.start_purge_thread()
        except Exception:
            traceback.print_exc()


class WorkspaceRegistry:
    def __init__(self, root: Path, template_path: Path, fatigue_settings_path: str, fatigue_settings_rows: Any,
                 local_dir: Path = None, local_xlsx: Path = None):
        """local_dir: โหมดไม่ใช้ฐานข้อมูล (USE_DATABASE = False) -> ทีม 0 = โฟลเดอร์ data_exports เดิม"""
        self.root = Path(root)
        self.local = (local_dir, local_xlsx)
        self._args = (template_path, fatigue_settings_path, fatigue_settings_rows)
        self._ws: Dict[int, TeamWorkspace] = {}
        self._lock = threading.Lock()

    def get(self, team_id: int) -> TeamWorkspace:
        team_id = int(team_id)
        ws = self._ws.get(team_id)
        if ws is None:
            with self._lock:
                ws = self._ws.get(team_id)
                if ws is None:
                    if team_id == 0 and self.local[0]:
                        ws = TeamWorkspace(0, self.root, *self._args, data_dir=self.local[0], xlsx_path=self.local[1])
                    else:
                        self.root.mkdir(parents=True, exist_ok=True)
                        ws = TeamWorkspace(team_id, self.root, *self._args)
                    self._ws[team_id] = ws
        return ws

    def loaded(self):
        return list(self._ws.values())
