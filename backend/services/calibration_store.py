"""
services/calibration_store.py
ที่เก็บข้อมูล Personalized Stimulus Calibration + การเขียนไฟล์ Calibrate_Stim.xlsx

- ต้นฉบับข้อมูลจริง (source of truth) = JSON รายคนใน data_exports/calibration/participants/
- ไฟล์ Excel ถูกสร้างใหม่จาก Template ทุกครั้งแล้วเขียนทับไฟล์เดิม (ไฟล์เดียวสำหรับทุกคน)
    * คนใหม่  -> ต่อแถวท้ายสุด (เรียงตามเวลาบันทึกครั้งแรก)
    * ID เดิม -> แทนที่เฉพาะแถวของคนนั้น ลำดับเดิม
- ไม่มีสูตรในไฟล์ผล: ทุกเซลล์เป็นค่าที่ระบบคำนวณแล้ว
- สำรองไฟล์เดิมเป็น Calibrate_Stim.bak.xlsx ก่อนเขียนทับทุกครั้ง
- ถ้าไฟล์ถูกเปิดค้างใน Excel (เขียนไม่ได้) จะเก็บสถานะ pending และลองใหม่ทุก 5 วินาที
"""
import copy
import io
import json
import os
import re
import threading
import time
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional

import openpyxl
from openpyxl.formatting.formatting import ConditionalFormattingList
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter
from openpyxl.comments import Comment
from openpyxl.worksheet.cell_range import CellRange

# import ผ่าน package "services" ให้เป็นโมดูลเดียวกับที่ main.py ตั้งค่า PASS_METHOD (และ VS Code หาเจอ)
from services.calibration_logic import MAX_RECAL_ROUNDS, Z_MIN
from services.calibration_logic import (DEFAULT_DELTA, FREQ_BASES, build_trial_plan,
                               evaluate_participant)

# ชื่อชีตตามเทมเพลต Result_Calibrate_Stim.xlsx (ฉบับปรับใหม่)
SHEET_BEST = "Best Stim"
SHEET_CALIB = "Calibration"
SHEET_PSD = "PSD 2-4-6s"
SHEET_SUMMARY = "Summary Stimulation"
SHEET_RAW = "Raw Trials"
RAW_HEADERS = [
    "Participant_ID", "TrID", "StimID", "Stim_type", "Freq_type", "Freq_base (Hz)", "Freq_harmonic",
    "Stim Frequency (Hz)", "Preference (1–5)", "rating_rt_ms",
    "Target PSD Peak (µV²/Hz)", "PSD Threshold (µV²/Hz)", "Detection Status", "Δ PSD Peak (%)",
    "PSD 0-2s (µV²/Hz)", "PSD 2-4s (µV²/Hz)", "PSD 4-6s (µV²/Hz)", "Δ PSD 2s", "Δ PSD 4s", "Δ PSD 6s",
    "ไม่พิจารณา", "z-score", "ทดลอง (ครั้ง)", "δ", "Recorded_At",
    "ล็อกผล (Locked_At)", "สัญญาณขาดระหว่าง trial", "ข้อมูลขาดรวม (s)",
    "SNR", "Pass_SNR", "Pass_z", "Pass_Method",
    "Refresh จริง (Hz)", "เฟรมตก (%)", "Flicker จริง (Hz)", "เฟรม/ครึ่งรอบ", "หมายเหตุเฟรม",
    "ค่าเฉลี่ยทุกรอบ (z/SNR)", "จำนวนครั้งที่วัด", "ลำดับในชุดสุ่ม", "ลำดับที่วัดล่าสุด",
]
# สีพื้นของแต่ละ StimID ในชีต Best Stim (กำหนดโดยผู้วิจัย)
STIM_COLORS = {
    "Dot80Fun": "93C47D", "Dot80Mix": "D9EAD3",
    "Dot160Fun": "F6B26B", "Dot160Mix": "FCE5CD",
    "CBFun": "6FA8DC", "CBMix": "CFE2F3",
}
STIM_LIST = ["CBFun", "Dot80Fun", "Dot160Fun", "CBMix", "Dot80Mix", "Dot160Mix"]
TEMPLATE_DATA_LAST = 905      # Calibration / PSD 2-4-6s: แถวข้อมูล 6–905
TEMPLATE_BEST_LAST = 33       # Best Stim: แถวข้อมูล 4–33 (30 คน), แถว 34 = หมายเหตุ
EDITABLE_TRIAL_FIELDS = {
    "preference", "rating_rt_ms", "target_psd", "psd_threshold", "psd_0_2", "psd_2_4", "psd_4_6",
    "pred_label", "noise_psd", "snr", "class_scores", "exclude", "attempts", "recorded_at", "source",
    "data_gap", "max_gap_s",
    "history",   # ผลวัดทุกรอบ (ใช้หาค่าเฉลี่ยตอน Fallback)
    "last_seq",  # ลำดับที่วัดจริงครั้งล่าสุด (ลำดับ Trial สุ่มแยกรายคน)
    # จังหวะเฟรมของจอผู้ทดสอบ (frame_timing.js)
    "ftRefreshHz", "ftFrames", "ftDroppedFrames", "ftDroppedPct", "ftMaxFrameMs", "ftTargetFreqHz",
    "ftTargetEffHz", "ftTargetHalfCycleFrames", "ftMaxFreqErrHz", "ftEffHz", "ftNote",
}


def _order_pos(p: Dict[str, Any], tr_id) -> Optional[int]:
    """ตำแหน่งของ Trial ในลำดับสุ่มของคนนั้น (1–30) — ข้อมูลรุ่นก่อนไม่มีลำดับ = ว่าง"""
    order = p.get("trial_order") or []
    try:
        return order.index(int(tr_id)) + 1
    except (ValueError, TypeError):
        return None


def _safe_id(pid: str) -> str:
    s = re.sub(r"[^\w\-.]+", "_", str(pid).strip())
    return s or "UNKNOWN"


def _blank(v):
    return "" if v is None else v


class CalibrationStore:
    def __init__(self, data_dir: Path, template_path: Path, xlsx_path: Path):
        self.data_dir = Path(data_dir)
        self.part_dir = self.data_dir / "participants"
        self.part_dir.mkdir(parents=True, exist_ok=True)
        self.settings_path = self.data_dir / "settings.json"
        self.template_path = Path(template_path)
        self.xlsx_path = Path(xlsx_path)
        self.xlsx_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self.excel_status: Dict[str, Any] = {"state": "idle", "message": "", "saved_at": None}
        self._pending = False
        self._write_due: Optional[float] = None
        self._cached_values: Optional[Dict[str, Dict[str, Any]]] = None
        threading.Thread(target=self._writer_loop, daemon=True).start()

    # ------------------------------------------------------------------ settings
    def get_delta(self) -> float:
        try:
            return float(json.loads(self.settings_path.read_text("utf-8")).get("delta", DEFAULT_DELTA))
        except Exception:
            return DEFAULT_DELTA

    def set_delta(self, delta: float) -> Dict[str, Any]:
        delta = float(delta)
        if not (0 <= delta <= 1):
            raise ValueError("δ ต้องอยู่ระหว่าง 0 ถึง 1")
        with self._lock:
            before = {p["participant_id"]: evaluate_participant(p["trials"], self.get_delta(), p.get("locks"))["final"]
                      for p in self.list_participants()}
            self.settings_path.write_text(json.dumps({"delta": delta}), "utf-8")
            self.request_excel_write()
            changes = []
            for p in self.list_participants():
                after = evaluate_participant(p["trials"], delta, p.get("locks"))["final"]
                for fb in FREQ_BASES:
                    old = before.get(p["participant_id"], {}).get(fb, "")
                    if old != after.get(fb, ""):
                        changes.append({"participant_id": p["participant_id"], "freq_base": fb,
                                        "before": old, "after": after.get(fb, "")})
            return {"delta": delta, "changes": changes}

    # --------------------------------------------------------------- participants
    def _path(self, pid: str) -> Path:
        return self.part_dir / f"{_safe_id(pid)}.json"

    def list_participants(self) -> List[Dict[str, Any]]:
        items = []
        for f in self.part_dir.glob("*.json"):
            try:
                items.append(self._migrate(json.loads(f.read_text("utf-8"))))
            except Exception:
                continue
        items.sort(key=lambda p: (p.get("created_at") or "", p.get("participant_id") or ""))
        return items

    @staticmethod
    def _migrate(rec: Dict[str, Any]) -> Dict[str, Any]:
        """ไฟล์ JSON รุ่นก่อน: ตัด Baseline / FFT / peak / หน้าต่างสะสม / ITR ที่เลิกใช้แล้ว"""
        for t in rec.get("trials", []):
            for k in ("fft", "peak", "psd_2s", "psd_4s", "psd_6s", "itr"):
                t.pop(k, None)
        rec.pop("baseline", None)
        return rec

    def get_participant(self, pid: str) -> Optional[Dict[str, Any]]:
        f = self._path(pid)
        if not f.exists():
            return None
        return self._migrate(json.loads(f.read_text("utf-8")))

    def new_record(self, pid: str) -> Dict[str, Any]:
        trials = []
        for t in build_trial_plan():
            trials.append({**t, "preference": None, "rating_rt_ms": None, "target_psd": None,
                           "psd_threshold": None, "psd_0_2": None, "psd_2_4": None, "psd_4_6": None,
                           "pred_label": None, "noise_psd": None, "snr": None, "class_scores": None, "exclude": False, "attempts": 0,
                           "recorded_at": None, "source": None})
        return {"participant_id": pid, "subject": {}, "trials": trials,
                "created_at": None, "updated_at": None}

    def save_participant(self, pid: str, payload: Dict[str, Any]) -> Dict[str, Any]:
        pid = str(pid).strip()
        if not pid:
            raise ValueError("ไม่มี Participant_ID")
        with self._lock:
            rec = self.get_participant(pid) or self.new_record(pid)
            now = datetime.now().isoformat(timespec="seconds")
            rec["participant_id"] = pid
            if payload.get("subject"):
                rec["subject"] = payload["subject"]
            incoming = {int(t["TrID"]): t for t in payload.get("trials", []) if "TrID" in t}
            for t in rec["trials"]:
                src = incoming.get(int(t["TrID"]))
                if src:
                    for k in EDITABLE_TRIAL_FIELDS:
                        if k in src:
                            t[k] = src[k]
                    t["exclude"] = bool(t.get("exclude"))
            # การล็อก Best Stim (หน้าเว็บส่ง locks ทั้งชุดมาทุกครั้งที่บันทึก)
            if isinstance(payload.get("locks"), dict):
                rec["locks"] = {str(k): v for k, v in payload["locks"].items() if isinstance(v, dict)}
            order = payload.get("trial_order")
            if isinstance(order, list):
                ids = {int(t["TrID"]) for t in rec["trials"]}
                try:
                    order = [int(x) for x in order]
                except (TypeError, ValueError):
                    order = []
                if sorted(order) == sorted(ids):
                    rec["trial_order"] = order
            elif "trial_order" in payload and payload["trial_order"] is None and not any(
                    t.get("attempts") for t in rec["trials"]):
                rec.pop("trial_order", None)   # Calibrate ใหม่ทั้งหมด -> สุ่มใหม่
            if payload.get("round1_done") is not None:
                rec["round1_done"] = bool(payload.get("round1_done"))
            rec["created_at"] = rec.get("created_at") or now
            rec["updated_at"] = now
            self._path(pid).write_text(json.dumps(rec, ensure_ascii=False, indent=1), "utf-8")
            self.request_excel_write()
            return rec

    def evaluate(self, rec: Dict[str, Any]) -> Dict[str, Any]:
        return evaluate_participant(rec["trials"], self.get_delta(), rec.get("locks"))

    def summary(self) -> List[Dict[str, Any]]:
        delta = self.get_delta()
        out = []
        for p in self.list_participants():
            ev = evaluate_participant(p["trials"], delta, p.get("locks"))
            out.append({"participant_id": p["participant_id"], "best": ev["best"], "final": ev["final"]})
        return out

    # --------------------------------------------------------------------- excel
    def build_workbook_bytes(self) -> bytes:
        with self._lock:
            wb = self._build_workbook()
            buf = io.BytesIO()
            wb.save(buf)
            return buf.getvalue()

    def write_excel(self) -> Dict[str, Any]:
        with self._lock:
            try:
                data = self.build_workbook_bytes()
                tmp = self.xlsx_path.with_suffix(".tmp.xlsx")
                tmp.write_bytes(data)
                if self.xlsx_path.exists():
                    bak = self.xlsx_path.with_name(self.xlsx_path.stem + ".bak.xlsx")
                    try:
                        bak.write_bytes(self.xlsx_path.read_bytes())
                    except Exception:
                        pass
                os.replace(tmp, self.xlsx_path)
                self._pending = False
                self.excel_status = {"state": "saved", "message": f"บันทึก {self.xlsx_path.name} แล้ว",
                                     "saved_at": datetime.now().isoformat(timespec="seconds"),
                                     "path": str(self.xlsx_path)}
            except PermissionError:
                self._pending = True
                self.excel_status = {"state": "pending",
                                     "message": f"ไฟล์ {self.xlsx_path.name} ถูกเปิดค้างอยู่ ระบบจะบันทึกให้อัตโนมัติเมื่อปิดไฟล์ (ข้อมูลไม่หาย)",
                                     "saved_at": self.excel_status.get("saved_at"),
                                     "path": str(self.xlsx_path)}
            except Exception as e:  # pragma: no cover
                self._pending = True
                self.excel_status = {"state": "error", "message": f"เขียนไฟล์ Excel ไม่สำเร็จ: {e}",
                                     "saved_at": self.excel_status.get("saved_at"),
                                     "path": str(self.xlsx_path)}
            return self.excel_status

    def request_excel_write(self, delay_sec: float = 0.8):
        """ขอให้เขียนไฟล์ Excel (รวมหลายการแก้ไขที่เกิดติดกันเป็นการเขียนครั้งเดียว)"""
        self._write_due = time.time() + delay_sec
        if self.excel_status.get("state") not in ("pending", "error"):
            self.excel_status = {**self.excel_status, "state": "writing", "message": "กำลังอัปเดตไฟล์ Excel..."}

    def _writer_loop(self):
        last_retry = 0.0
        while True:
            time.sleep(0.2)
            now = time.time()
            due = self._write_due
            if due is not None and now >= due:
                self._write_due = None
                try:
                    self.write_excel()
                except Exception:
                    pass
            elif self._pending and now - last_retry >= 5:
                last_retry = now
                try:
                    self.write_excel()
                except Exception:
                    pass

    # ----------------------------------------------------------- workbook build
    def _build_workbook(self):
        wb = openpyxl.load_workbook(self.template_path)
        if self._cached_values is None:
            cached = openpyxl.load_workbook(self.template_path, data_only=True)
            self._cached_values = {ws.title: {c.coordinate: c.value for row in ws.iter_rows() for c in row
                                              if c.value is not None} for ws in cached.worksheets}
        # 1) แปลงทุกสูตรในไฟล์เป็นค่า (ไม่มีสูตรในไฟล์ผล -> เปิดได้ทั้ง Excel / LibreOffice / Google Sheets)
        for ws in wb.worksheets:
            cvals = self._cached_values.get(ws.title, {})
            for row in ws.iter_rows():
                for c in row:
                    v = c.value
                    if (isinstance(v, str) and v.startswith("=")) or type(v).__name__ in ("ArrayFormula", "DataTableFormula"):
                        c.value = cvals.get(c.coordinate)

        delta = self.get_delta()
        parts = self.list_participants()
        evals = [(p, evaluate_participant(p["trials"], delta, p.get("locks"))) for p in parts]

        self._fill_calibration(wb[SHEET_CALIB], evals, delta)
        self._fill_psd_246(wb[SHEET_PSD], evals, delta)
        self._fill_best(wb[SHEET_BEST], evals)
        self._fill_summary(wb[SHEET_SUMMARY], evals)
        self._fill_raw(wb[SHEET_RAW], evals, delta)
        return wb

    # ---------------------------------------------------------------- helpers
    @staticmethod
    def _clear_rows(ws, start_row: int, ncols: int, style_row: int):
        styles = [copy.copy(ws.cell(style_row, c)._style) for c in range(1, ncols + 1)]
        for r in range(start_row, ws.max_row + 1):
            for c in range(1, ncols + 1):
                ws.cell(r, c).value = None
        return styles

    @staticmethod
    def _apply_styles(ws, r: int, styles):
        for c, st in enumerate(styles, start=1):
            ws.cell(r, c)._style = copy.copy(st)

    @staticmethod
    def _retarget_cf(ws, fn):
        """สร้าง Conditional Formatting ใหม่โดยแปลงช่วงด้วย fn(range_str) -> range_str | None (None = ลบ)"""
        new = ConditionalFormattingList()
        for cf in ws.conditional_formatting:
            rng = fn(str(cf.sqref))
            if not rng:
                continue
            for rule in cf.rules:
                new.add(rng, rule)
        ws.conditional_formatting = new

    def _extend_rows(self, ws, template_last: int, new_last: int):
        """ขยาย CF / Data Validation / AutoFilter / Table ที่จบที่แถวสุดท้ายของเทมเพลต ให้ครอบข้อมูลทั้งหมด"""
        if new_last <= template_last:
            return
        pat = re.compile(rf"([A-Z]+){template_last}\b")
        sub = lambda rng: pat.sub(lambda m: f"{m.group(1)}{new_last}", rng)
        self._retarget_cf(ws, sub)
        for dv in ws.data_validations.dataValidation:
            dv.sqref = openpyxl.worksheet.cell_range.MultiCellRange(sub(str(dv.sqref)))
        if ws.auto_filter.ref:
            ws.auto_filter.ref = sub(ws.auto_filter.ref.replace("$", ""))
        for tbl in ws.tables.values():
            tbl.ref = sub(tbl.ref)

    @staticmethod
    def _trial_rows(p):
        return sorted(p["trials"], key=lambda x: x["TrID"])

    # ---------------------------------------------------------------- sheets
    def _fill_calibration(self, ws, evals, delta):
        ws["B3"] = delta
        styles = self._clear_rows(ws, 6, 11, 6)
        r = 6
        for p, ev in evals:
            for t in self._trial_rows(p):
                d = ev["rows"][t["TrID"]]
                vals = [p["participant_id"], t["Freq_base"], t["StimID"], t["Stim_Frequency"],
                        _blank(t.get("target_psd")), _blank(d.get("psd_threshold")),
                        _blank(t.get("attempts") or None), d["detection_status"],
                        _blank(t.get("preference")), _blank(d["delta_psd"]), bool(t.get("exclude"))]
                self._apply_styles(ws, r, styles)
                for c, v in enumerate(vals, start=1):
                    ws.cell(r, c).value = v
                r += 1
        self._extend_rows(ws, TEMPLATE_DATA_LAST, r - 1)

    def _fill_psd_246(self, ws, evals, delta):
        ws["B3"] = delta
        styles = self._clear_rows(ws, 6, 12, 6)
        r = 6
        for p, ev in evals:
            for t in self._trial_rows(p):
                d = ev["rows"][t["TrID"]]
                vals = [p["participant_id"], t["Freq_base"], t["StimID"], t["Stim_Frequency"],
                        _blank(t.get("psd_0_2")), _blank(t.get("psd_2_4")), _blank(t.get("psd_4_6")),
                        _blank(t.get("preference")), bool(t.get("exclude")),
                        _blank(d["delta_psd_2s"]), _blank(d["delta_psd_4s"]), _blank(d["delta_psd_6s"])]
                self._apply_styles(ws, r, styles)
                for c, v in enumerate(vals, start=1):
                    ws.cell(r, c).value = v
                r += 1
        self._extend_rows(ws, TEMPLATE_DATA_LAST, r - 1)

    @staticmethod
    def _chosen_pref(p, fb, stim_id):
        for t in p["trials"]:
            if int(t["Freq_base"]) == fb and t["StimID"] == stim_id:
                return t.get("preference")
        return None

    def _fill_best(self, ws, evals):
        """ชีต Best Stim: ผลจากเกณฑ์ PSD 6s เท่านั้น + Preference ของตัวที่เลือก + สีพื้นตาม StimID"""
        ncols = 12   # A..L
        merge_cols = 7   # หมายเหตุ merge A:G ตามเทมเพลต
        note = ws.cell(TEMPLATE_BEST_LAST + 1, 1).value
        note_style = [copy.copy(ws.cell(TEMPLATE_BEST_LAST + 1, c)._style) for c in range(1, ncols + 1)]
        for mr in list(ws.merged_cells.ranges):
            if mr.min_row >= 4:
                ws.unmerge_cells(str(mr))
        styles = self._clear_rows(ws, 4, ncols, 4)
        # ล้างสีพื้นเดิมในพื้นที่ข้อมูล (ใช้สไตล์แถว 4 ของเทมเพลต)
        for rr in range(4, max(ws.max_row, TEMPLATE_BEST_LAST + 1) + 1):
            self._apply_styles(ws, rr, styles)
        ws.cell(1, 1).value = "Best Stimulus — Personalized (0–6 วินาที)"
        ws.cell(2, 1).value = (f"เลือกจาก PSD ช่วง 0–6 s ที่ Pass (z ≥ {Z_MIN:g} เทียบ Trial อื่นของคนเดียวกัน) → Δ PSD ≤ δ → "
                               "Preference สูงสุด → PSD สูงสุด")
        r = 4
        for p, ev in evals:
            ws.cell(r, 1).value = p["participant_id"]
            ws.cell(r, 2).value = 6.0
            for i, fb in enumerate(FREQ_BASES):
                val = ev["final"].get(fb, "")
                cell = ws.cell(r, 3 + i)
                cell.value = val if val != "" else None
                color = STIM_COLORS.get(val)
                if color:
                    cell.fill = PatternFill(fill_type="solid", start_color="FF" + color, end_color="FF" + color)
                    cell.font = Font(name=cell.font.name, size=cell.font.sz, bold=True, color="FF1F2937")
                    cell.alignment = Alignment(horizontal="center", vertical="center")
                pref = self._chosen_pref(p, fb, val) if color else None
                ws.cell(r, 8 + i).value = _blank(pref) if pref is not None else None
                lk = ev.get("locked", {}).get(fb)
                fbk = ev.get("fallback", {}).get(fb)
                notes = []
                if lk is not None:
                    notes.append(f"🔒 ล็อกผลแล้ว {lk}")
                if fbk:
                    notes.append(f"Fallback: Recalibrate ครบ {MAX_RECAL_ROUNDS} รอบแล้วไม่มี Pass — เลือกจาก "
                                 f"{'z' if fbk.get('metric') != 'snr' else 'SNR'} เฉลี่ยทุกรอบสูงสุด = {fbk.get('mean')}"
                                 + (" ⚠ ไม่มี SSVEP ชัด" if fbk.get("weak") else ""))
                    cell.font = Font(name=cell.font.name, size=cell.font.sz, bold=True, italic=True,
                                     color="FFB42318" if fbk.get("weak") else "FF1F2937")
                cell.comment = Comment("\n".join(notes), "SSVEP_Web") if notes else None
            fbs = ev.get("fallback", {})
            ws.cell(r, 13).value = (", ".join(f"{fb} Hz{' ⚠' if fbs[fb].get('weak') else ''}" for fb in FREQ_BASES if fb in fbs)
                                    or None)
            r += 1
        ws.cell(3, 13).value = "Fallback (ไม่ผ่านเกณฑ์)"
        last_data = max(r - 1, TEMPLATE_BEST_LAST)
        # Table / CF ต้องครอบทุกแถวข้อมูล และห้ามมีเซลล์ merge อยู่ข้างใน Table
        self._extend_rows(ws, TEMPLATE_BEST_LAST, last_data)
        note_row = last_data + 1
        for c in range(1, ncols + 1):
            ws.cell(note_row, c)._style = copy.copy(note_style[c - 1])
            ws.cell(note_row, c).value = None
        ws.cell(note_row, 1).value = note
        ws.merge_cells(start_row=note_row, start_column=1, end_row=note_row, end_column=merge_cols)

    def _fill_summary(self, ws, evals):
        """ชีต Summary Stimulation: จำนวนคนที่ได้แต่ละ StimID (จากชีต Best Stim = เกณฑ์ 0–6 s)"""
        counts = {sid: {fb: 0 for fb in FREQ_BASES} for sid in STIM_LIST}
        prefs = {fb: [] for fb in FREQ_BASES}
        for p, ev in evals:
            for fb in FREQ_BASES:
                v = ev["final"].get(fb, "")
                if v in counts:
                    counts[v][fb] += 1
                    pv = self._chosen_pref(p, fb, v)
                    try:
                        prefs[fb].append(float(pv))
                    except (TypeError, ValueError):
                        pass
        grand = sum(sum(c.values()) for c in counts.values())
        for i, sid in enumerate(STIM_LIST):
            r = 3 + i
            ws.cell(r, 1).value = sid
            color = STIM_COLORS[sid]
            ws.cell(r, 1).fill = PatternFill(fill_type="solid", start_color="FF" + color, end_color="FF" + color)
            for j, fb in enumerate(FREQ_BASES):
                ws.cell(r, 2 + j).value = counts[sid][fb]
            tot = sum(counts[sid].values())
            ws.cell(r, 7).value = tot
            ws.cell(r, 8).value = (tot / grand) if grand else 0
        for j, fb in enumerate(FREQ_BASES):
            ws.cell(9, 2 + j).value = sum(counts[sid][fb] for sid in STIM_LIST)
        ws.cell(9, 7).value = grand
        ws.cell(9, 8).value = 1.0 if grand else 0
        ws.cell(9, 8).number_format = "0.0%"
        all_prefs = []
        for j, fb in enumerate(FREQ_BASES):
            vals = prefs[fb]
            all_prefs += vals
            cell = ws.cell(11, 2 + j)
            cell.value = round(sum(vals) / len(vals), 2) if vals else None
            cell.number_format = "0.00"
        ws.cell(11, 7).value = round(sum(all_prefs) / len(all_prefs), 2) if all_prefs else None
        ws.cell(11, 7).number_format = "0.00"

    def _fill_raw(self, ws, evals, delta):
        # ลบ Table ที่ค้างจากเทมเพลต (Table_3 ช่วง B4:D5) เพราะจะทับแถวข้อมูล -> Excel แจ้งไฟล์เสีย
        for name in list(ws.tables.keys()):
            del ws.tables[name]
        for c, h in enumerate(RAW_HEADERS, start=1):
            ws.cell(1, c).value = h
        head_styles = [copy.copy(ws.cell(1, c)._style) for c in range(1, len(RAW_HEADERS) + 1)]
        for rr in range(2, ws.max_row + 1):
            for c in range(1, len(RAW_HEADERS) + 1):
                ws.cell(rr, c).value = None
        r = 2
        for p, ev in evals:
            for t in self._trial_rows(p):
                d = ev["rows"][t["TrID"]]
                vals = [p["participant_id"], t["TrID"], t["StimID"], t["Stim_type"], t["Freq_type"], t["Freq_base"],
                        _blank(t.get("Freq_harmonic")), t["Stim_Frequency"], _blank(t.get("preference")),
                        _blank(t.get("rating_rt_ms")), _blank(t.get("target_psd")), _blank(d.get("psd_threshold")),
                        d["detection_status"], _blank(d["delta_psd"]), _blank(t.get("psd_0_2")),
                        _blank(t.get("psd_2_4")), _blank(t.get("psd_4_6")), _blank(d["delta_psd_2s"]),
                        _blank(d["delta_psd_4s"]), _blank(d["delta_psd_6s"]), bool(t.get("exclude")),
                        _blank(d.get("z")), _blank(t.get("attempts") or None), delta,
                        _blank(t.get("recorded_at")),
                        (("🔒 " + str(ev.get("locked", {}).get(int(t["Freq_base"])) or "")).strip()
                         if int(t["Freq_base"]) in ev.get("locked", {}) else None),
                        ("ใช่" if t.get("data_gap") else None), _blank(t.get("max_gap_s")),
                        _blank(d.get("snr")), _blank(d.get("pass_snr")), _blank(d.get("pass_z")),
                        _blank(d.get("pass_method")),
                        _blank(t.get("ftRefreshHz")), _blank(t.get("ftDroppedPct")), _blank(t.get("ftTargetEffHz")),
                        _blank(t.get("ftTargetHalfCycleFrames") or None), _blank(t.get("ftNote") or None),
                        _blank(d.get("metric_mean")), _blank(d.get("n_measure") or None),
                        _order_pos(p, t["TrID"]), _blank(t.get("last_seq"))]
                for c, v in enumerate(vals, start=1):
                    ws.cell(r, c).value = v
                for col in (14, 18, 19, 20):
                    ws.cell(r, col).number_format = "0.0%"
                for col in (11, 12, 15, 16, 17):
                    ws.cell(r, col).number_format = "0.0000"
                r += 1
        last = max(r - 1, 2)
        # สีของ StimID (คอลัมน์ C) ใช้กฎ CF เดิมของเทมเพลต แต่ย้ายช่วงให้ครอบข้อมูลจริง
        self._retarget_cf(ws, lambda rng: f"C2:C{last}")
        ws.auto_filter.ref = f"A1:{get_column_letter(len(RAW_HEADERS))}{last}"
