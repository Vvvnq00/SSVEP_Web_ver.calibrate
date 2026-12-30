"""
services/participant_data.py
ทะเบียนอาสาสมัครกลาง + รวบรวมไฟล์ทั้งหมดของแต่ละคน + ดาวน์โหลด + ถังขยะ (ลบอัตโนมัติเมื่อครบ 30 วัน)

แหล่งข้อมูลของอาสาสมัคร 1 คน (ทุกเส้นทางอยู่ใต้ data_exports/)
  registration          participants/<รหัส>.json                     ข้อมูลลงทะเบียน (สร้างเมื่อกดลงทะเบียน)
  calibration_stim      calibration/participants/<รหัส>.json         ผล Stim Calibration (30 Trials)
  calibration_raw_eeg   calibration/raw_eeg/<รหัส>/TrXX_*.csv          สัญญาณ 6 วินาทีราย Trial
  recording             recordings/<รหัส>/{calibration,stimulation}/  สัญญาณต่อเนื่อง .mat + CSV
  report                *.xlsx ที่ชื่อมีรหัส (SSVEP_FullReport_<รหัส>_*, <รหัส>_SSVEP_Report_*, <รหัส>_trial_log ...)
  perclos_calibration   แถวของรหัสนี้ใน eye_calibration.csv (ไฟล์รวมทุกคน — แสดง/ลบเป็นรายการเสมือน)
ไฟล์รวมทุกคน Calibrate_Stim.xlsx สร้างใหม่จาก calibration/participants/*.json เสมอ (ลบ/กู้คืนแล้วสร้างใหม่อัตโนมัติ)
"""
import csv
import io
import json
import math
import re
import shutil
import threading
import time
import uuid
import zipfile
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional

TRASH_DAYS = 30
PERCLOS_VIRTUAL_ID = "virtual:eye_calibration"
REG_FIELDS = ("age", "gender", "receive_feedback", "calibrate_first")


def safe_pid(pid: str) -> str:
    return re.sub(r"[^A-Za-z0-9_-]+", "_", str(pid or "").strip())


def _now() -> str:
    return datetime.now().isoformat(timespec="seconds")


def _local_date(v) -> Optional[str]:
    """ISO time (เช่น ...Z จากเบราว์เซอร์) -> วันที่ตามเวลาเครื่อง"""
    s = str(v or "").strip()
    if not s[:4].isdigit():
        return None
    try:
        dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
        if dt.tzinfo is not None:
            dt = dt.astimezone()
        return dt.date().isoformat()
    except Exception:
        return s[:10]


def _num(v) -> Optional[float]:
    try:
        f = float(v)
        return f if math.isfinite(f) else None
    except (TypeError, ValueError):
        return None


class ParticipantData:
    def __init__(self, data_dir: Path, calibration_store=None, recorder=None):
        self.data_dir = Path(data_dir)
        self.reg_dir = self.data_dir / "participants"
        self.calib_dir = self.data_dir / "calibration" / "participants"
        self.raw_eeg_dir = self.data_dir / "calibration" / "raw_eeg"
        self.rec_dir = self.data_dir / "recordings"
        self.trash_dir = self.data_dir / "_trash"
        self.eye_csv = self.data_dir / "eye_calibration.csv"
        self.calibration_store = calibration_store
        self.recorder = recorder
        self._lock = threading.RLock()
        for d in (self.reg_dir, self.trash_dir):
            d.mkdir(parents=True, exist_ok=True)

    # ================================================================== registration
    def _reg_path(self, pid: str) -> Path:
        return self.reg_dir / f"{safe_pid(pid)}.json"

    def get_registration(self, pid: str) -> Optional[Dict[str, Any]]:
        f = self._reg_path(pid)
        if f.exists():
            try:
                return json.loads(f.read_text("utf-8"))
            except Exception:
                return None
        return None

    def register(self, info: Dict[str, Any]) -> Dict[str, Any]:
        pid = str(info.get("participant_id") or info.get("id") or "").strip()
        if not pid:
            raise ValueError("ไม่มีรหัสอาสาสมัคร")
        with self._lock:
            rec = self.get_registration(pid) or {"participant_id": pid, "registered_at": _now(), "sessions": []}
            for k in REG_FIELDS:
                if k in info:
                    rec[k] = info[k]
            rec.setdefault("sessions", []).append(_now())
            rec["sessions"] = rec["sessions"][-200:]
            rec["updated_at"] = _now()
            self._reg_path(pid).write_text(json.dumps(rec, ensure_ascii=False, indent=1), "utf-8")
            return rec

    def update_registration(self, pid: str, fields: Dict[str, Any]) -> Dict[str, Any]:
        """แก้ได้เฉพาะข้อมูลลงทะเบียน (อายุ เพศ ฟีดแบ๊ก โหมด Calibrate) — แก้รหัสไม่ได้"""
        with self._lock:
            rec = self.get_registration(pid) or self._registration_from_other_sources(pid) or {
                "participant_id": pid, "registered_at": None, "sessions": []}
            before = {k: rec.get(k) for k in REG_FIELDS}
            for k in REG_FIELDS:
                if k in fields:
                    rec[k] = fields[k]
            rec.setdefault("edit_history", []).append({"at": _now(), "before": before,
                                                       "after": {k: rec.get(k) for k in REG_FIELDS}})
            rec["updated_at"] = _now()
            self._reg_path(pid).write_text(json.dumps(rec, ensure_ascii=False, indent=1), "utf-8")
            # ให้ไฟล์ Calibration ใช้ข้อมูลชุดเดียวกัน (Calibrate_Stim.xlsx ถูกสร้างใหม่)
            cf = self.calib_dir / f"{safe_pid(pid)}.json"
            if cf.exists():
                try:
                    c = json.loads(cf.read_text("utf-8"))
                    sub = dict(c.get("subject") or {})
                    sub.update({"age": rec.get("age"), "gender": rec.get("gender"),
                                "receiveFeedback": rec.get("receive_feedback"),
                                "calibrateFirst": rec.get("calibrate_first")})
                    c["subject"] = sub
                    cf.write_text(json.dumps(c, ensure_ascii=False, indent=1), "utf-8")
                    self._refresh_calibration_excel()
                except Exception:
                    pass
            return rec

    def _registration_from_other_sources(self, pid: str) -> Optional[Dict[str, Any]]:
        a = self._registration_from_calibration(pid)
        b = self._registration_from_report(pid)
        if a and b:
            for k, v in b.items():
                if a.get(k) in (None, "", "-") and v not in (None, "", "-"):
                    a[k] = v
            return a
        return a or b

    def _registration_from_calibration(self, pid: str) -> Optional[Dict[str, Any]]:
        cf = self.calib_dir / f"{safe_pid(pid)}.json"
        if cf.exists():
            try:
                c = json.loads(cf.read_text("utf-8"))
                sub = c.get("subject") or {}
                return {"participant_id": pid, "age": sub.get("age"), "gender": sub.get("gender"),
                        "receive_feedback": sub.get("receiveFeedback"), "calibrate_first": sub.get("calibrateFirst"),
                        "registered_at": c.get("created_at"), "sessions": [], "source": "calibration"}
            except Exception:
                pass
        return None

    def _registration_from_report(self, pid: str) -> Optional[Dict[str, Any]]:
        rep = self._latest_report(pid)
        if rep:
            meta = self._read_report(rep).get("metadata") or {}
            return {"participant_id": pid, "age": meta.get("Age"), "gender": meta.get("Gender"),
                    "receive_feedback": (meta.get("Feedback_Mode") == "With Feedback") if meta.get("Feedback_Mode") else None,
                    "calibrate_first": None, "registered_at": meta.get("Exported_At"), "sessions": [], "source": "report"}
        return None

    # ================================================================== discovery
    def _report_files(self) -> List[Path]:
        return sorted(p for p in self.data_dir.glob("*.xlsx") if not p.name.startswith("Calibrate_Stim"))

    @staticmethod
    def _report_belongs(name: str, pid: str) -> bool:
        pat = r"(^|_)" + re.escape(pid) + r"_"
        return re.search(pat, name) is not None

    def _report_pid(self, name: str) -> Optional[str]:
        m = re.match(r"^SSVEP_FullReport_(.+?)_\d{4}-\d{2}-\d{2}T", name)
        if m:
            return m.group(1)
        m = re.match(r"^(.+?)_(SSVEP_Report|trial_log|target_summary|block_summary|condition_summary|full_report)", name)
        return m.group(1) if m else None

    def _eye_rows(self) -> List[Dict[str, str]]:
        if not self.eye_csv.exists():
            return []
        try:
            with open(self.eye_csv, newline="", encoding="utf-8-sig") as f:
                return list(csv.DictReader(f))
        except Exception:
            return []

    def all_ids(self) -> List[str]:
        ids = set()
        for d in (self.reg_dir, self.calib_dir):
            if d.exists():
                ids.update(p.stem for p in d.glob("*.json"))
        for d in (self.raw_eeg_dir, self.rec_dir):
            if d.exists():
                ids.update(p.name for p in d.iterdir() if p.is_dir())
        for p in self._report_files():
            pid = self._report_pid(p.name)
            if pid:
                ids.add(pid)
        for r in self._eye_rows():
            if r.get("Participant ID"):
                ids.add(safe_pid(r["Participant ID"]))
        return sorted(ids, key=lambda s: (re.sub(r"\d+", "", s), int(re.sub(r"\D", "", s) or 0), s))

    # ================================================================== files of one participant
    def files_for(self, pid: str) -> List[Dict[str, Any]]:
        sp = safe_pid(pid)
        items: List[Dict[str, Any]] = []

        def add(path: Path, category: str, label: str):
            st = path.stat()
            items.append({"id": path.relative_to(self.data_dir).as_posix(), "category": category, "label": label,
                          "name": path.name, "size": st.st_size,
                          "modified": datetime.fromtimestamp(st.st_mtime).isoformat(timespec="seconds")})

        f = self._reg_path(pid)
        if f.exists():
            add(f, "registration", "ข้อมูลลงทะเบียน")
        f = self.calib_dir / f"{sp}.json"
        if f.exists():
            add(f, "calibration_stim", "ผล Stim Calibration (30 Trials)")
        d = self.raw_eeg_dir / sp
        if d.exists():
            for p in sorted(d.glob("*.csv")):
                add(p, "calibration_raw_eeg", "สัญญาณราย Trial ของ Calibration (6 วินาที)")
        d = self.rec_dir / sp
        if d.exists():
            for p in sorted(d.rglob("*")):
                if p.is_file():
                    kind = "Calibration" if "calibration" in p.parts else "การกระตุ้นจริง"
                    add(p, "recording", f"บันทึกสัญญาณต่อเนื่อง ({kind})")
        for p in self._report_files():
            if self._report_belongs(p.name, sp):
                add(p, "report", "รายงานการทดลอง (Excel)")
        rows = [r for r in self._eye_rows() if safe_pid(r.get("Participant ID")) == sp]
        if rows:
            items.append({"id": PERCLOS_VIRTUAL_ID, "category": "perclos_calibration",
                          "label": f"Calibrate PERCLOS ({len(rows)} ครั้ง) — แถวใน eye_calibration.csv",
                          "name": f"{sp}_eye_calibration.csv", "size": None,
                          "modified": rows[-1].get("Timestamp")})
        return items

    def resolve_file(self, file_id: str) -> Path:
        p = (self.data_dir / file_id).resolve()
        if self.data_dir.resolve() not in p.parents or not p.is_file():
            raise FileNotFoundError(file_id)
        if self.trash_dir.resolve() in p.parents:
            raise FileNotFoundError(file_id)
        return p

    def eye_rows_csv(self, pid: str) -> bytes:
        rows = [r for r in self._eye_rows() if safe_pid(r.get("Participant ID")) == safe_pid(pid)]
        buf = io.StringIO()
        if rows:
            w = csv.DictWriter(buf, fieldnames=list(rows[0].keys()))
            w.writeheader()
            w.writerows(rows)
        return ("\ufeff" + buf.getvalue()).encode("utf-8")

    def build_zip(self, pid: str, file_ids: Optional[Iterable[str]] = None) -> bytes:
        """zip ไฟล์ของอาสาสมัคร (ทั้งหมด หรือเฉพาะที่เลือก) — โครงสร้างโฟลเดอร์เหมือนใน data_exports"""
        wanted = set(file_ids) if file_ids else None
        mem = io.BytesIO()
        sp = safe_pid(pid)
        with zipfile.ZipFile(mem, "w", zipfile.ZIP_DEFLATED) as z:
            for it in self.files_for(pid):
                if wanted is not None and it["id"] not in wanted:
                    continue
                if it["id"] == PERCLOS_VIRTUAL_ID:
                    z.writestr(f"{sp}/{it['name']}", self.eye_rows_csv(pid))
                    continue
                z.write(self.data_dir / it["id"], f"{sp}/{it['id']}")
            z.writestr(f"{sp}/summary.json", json.dumps(self.summary(pid), ensure_ascii=False, indent=1, default=str))
        return mem.getvalue()

    # ================================================================== shared files (รวมทุกคน)
    SHARED_FILES = (("Calibrate_Stim.xlsx", "ผล Stim Calibration ของทุกคน (Excel)"),
                    ("eye_calibration.csv", "Calibrate PERCLOS ของทุกคน"))

    def shared_files(self) -> List[Dict[str, Any]]:
        out = []
        for name, label in self.SHARED_FILES:
            p = self.data_dir / name
            if p.exists():
                st = p.stat()
                out.append({"name": name, "label": label, "size": st.st_size,
                            "modified": datetime.fromtimestamp(st.st_mtime).isoformat(timespec="seconds")})
        return out

    def shared_file_path(self, name: str) -> Path:
        if name not in {n for n, _ in self.SHARED_FILES}:
            raise FileNotFoundError(name)
        p = self.data_dir / name
        if not p.exists():
            raise FileNotFoundError(name)
        return p

    def build_zip_all(self) -> bytes:
        """ข้อมูลของอาสาสมัครทุกคน (แยกโฟลเดอร์ตามรหัส) + ไฟล์รวม + ตารางสรุปทุกคน"""
        mem = io.BytesIO()
        summaries = []
        with zipfile.ZipFile(mem, "w", zipfile.ZIP_DEFLATED) as z:
            for pid in self.all_ids():
                sp = safe_pid(pid)
                for it in self.files_for(pid):
                    if it["id"] == PERCLOS_VIRTUAL_ID:
                        z.writestr(f"{sp}/{it['name']}", self.eye_rows_csv(pid))
                    else:
                        z.write(self.data_dir / it["id"], f"{sp}/{it['id']}")
                s = self.summary(pid)
                summaries.append(s)
                z.writestr(f"{sp}/summary.json", json.dumps(s, ensure_ascii=False, indent=1, default=str))
            for f in self.shared_files():
                z.write(self.data_dir / f["name"], f"_shared/{f['name']}")
            z.writestr("_shared/participants_summary.csv", self._summary_csv(summaries))
        return mem.getvalue()

    @staticmethod
    def _summary_csv(summaries: List[Dict[str, Any]]) -> bytes:
        buf = io.StringIO()
        w = csv.writer(buf)
        w.writerow(["Participant_ID", "Age", "Gender", "Receive_Feedback", "Calibrate_First", "Experiment_Dates",
                    "Last_Modified", "Calibration_Trials", "Best_Stim", "Condition", "Trials", "Accuracy_Pct",
                    "Stim_ITR_bits_min", "Trial_ITR_bits_min", "PERCLOS_Mean", "Final_Mental_Fatigue", "Final_Eye_Fatigue"])
        for s in summaries:
            r = s.get("registration") or {}
            c = s.get("calibration") or {}
            ff = s.get("final_fatigue") or {}
            best = "; ".join(f"{k}Hz={v}" for k, v in (c.get("best") or {}).items())
            base = [s.get("participant_id"), r.get("age"), r.get("gender"), r.get("receive_feedback"),
                    r.get("calibrate_first"), " ".join(s.get("dates") or []), s.get("last_modified"),
                    c.get("trials_done"), best]
            conds = s.get("conditions") or [{}]
            for cd in conds:
                w.writerow(base + [cd.get("condition"), cd.get("trials"), cd.get("accuracy_pct"), cd.get("stim_itr"),
                                   cd.get("trial_itr"), cd.get("perclos_mean"), ff.get("mental"), ff.get("eye")])
        return ("\ufeff" + buf.getvalue()).encode("utf-8")

    # ================================================================== summary
    def _latest_report(self, pid: str) -> Optional[Path]:
        cands = [p for p in self._report_files() if self._report_belongs(p.name, safe_pid(pid))]
        full = [p for p in cands if "FullReport" in p.name or "SSVEP_Report" in p.name] or cands
        return max(full, key=lambda p: p.stat().st_mtime) if full else None

    @staticmethod
    def _read_report(path: Path) -> Dict[str, Any]:
        out: Dict[str, Any] = {}
        try:
            import openpyxl
            wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
            for ws in wb.worksheets:
                rows = list(ws.iter_rows(values_only=True))
                if not rows:
                    continue
                head = [str(h) if h is not None else "" for h in rows[0]]
                recs = [dict(zip(head, r)) for r in rows[1:] if any(v is not None for v in r)]
                out[ws.title] = recs
            wb.close()
        except Exception as e:
            out["error"] = str(e)
        out["metadata"] = (out.get("Metadata") or [{}])[0]
        return out

    @staticmethod
    def _wolpaw(n: int, p: float, t: float) -> Optional[float]:
        if not n or n <= 1 or not t or t <= 0:
            return None
        p = max(0.0, min(1.0, p))
        if p == 1:
            bits = math.log2(n)
        elif p <= 1 / n:
            bits = 0.0
        else:
            bits = math.log2(n) + p * math.log2(p) + (1 - p) * math.log2((1 - p) / (n - 1))
        return round(max(0.0, bits * 60 / t), 4)

    def summary(self, pid: str) -> Dict[str, Any]:
        sp = safe_pid(pid)
        reg = self.get_registration(pid) or self._registration_from_other_sources(pid) or {"participant_id": pid}
        out: Dict[str, Any] = {"participant_id": pid, "registration": reg, "registered_file": self._reg_path(pid).exists()}

        # ---- Stim Calibration
        calib = None
        cf = self.calib_dir / f"{sp}.json"
        if cf.exists():
            try:
                c = json.loads(cf.read_text("utf-8"))
                done = [t for t in c.get("trials", []) if (t.get("attempts") or 0) > 0]
                calib = {"trials_done": len(done), "updated_at": c.get("updated_at"), "created_at": c.get("created_at"),
                         "best": None}
                if self.calibration_store is not None:
                    ev = self.calibration_store.evaluate(self.calibration_store._migrate(c))
                    calib["best"] = {str(k): v for k, v in ev["final"].items()}
                    calib["passed"] = sum(1 for r in ev["rows"].values() if r["detection_status"] == "Pass")
            except Exception as e:
                calib = {"error": str(e)}
        out["calibration"] = calib

        # ---- PERCLOS calibration
        out["perclos_calibration"] = [
            {"timestamp": r.get("Timestamp"), "left_threshold": _num(r.get("Left EAR Threshold")),
             "right_threshold": _num(r.get("Right EAR Threshold")), "status": r.get("Calibration Status"),
             "accuracy": r.get("Validation Accuracy")}
            for r in self._eye_rows() if safe_pid(r.get("Participant ID")) == sp]

        # ---- recordings
        recs = []
        d = self.rec_dir / sp
        if d.exists():
            for p in sorted(d.rglob("*.mat")):
                recs.append({"file": p.relative_to(self.data_dir).as_posix(),
                             "kind": "calibration" if "calibration" in p.parts else "stimulation",
                             "modified": datetime.fromtimestamp(p.stat().st_mtime).isoformat(timespec="seconds"),
                             "size": p.stat().st_size})
        out["recordings"] = recs

        # ---- report: accuracy / ITR / PERCLOS / fatigue per condition
        rep_path = self._latest_report(pid)
        out["report_file"] = rep_path.name if rep_path else None
        conditions, checkpoints, final_fatigue, dates = [], [], {}, set()
        if rep_path:
            rep = self._read_report(rep_path)
            trials = rep.get("Trial_Log") or []
            itr_sheet = {r.get("Condition"): r for r in (rep.get("ITR_Condition") or [])}
            by_cond: Dict[str, List[Dict[str, Any]]] = {}
            for t in trials:
                by_cond.setdefault(str(t.get("Condition") or "-"), []).append(t)
                d = _local_date(t.get("Trial_End_Time"))
                if d:
                    dates.add(d)
            for cond, rows in by_cond.items():
                n = len(rows)
                correct = sum(1 for r in rows if _num(r.get("Correct_0_1")) == 1)
                p = correct / n if n else 0
                stim_t = [v for v in (_num(r.get("Stim_Duration_Sec")) for r in rows) if v]
                tot_t = [v for v in (_num(r.get("Total_Trial_Duration_Sec")) for r in rows) if v]
                perc = [v for v in (_num(r.get("PERCLOS")) for r in rows) if v is not None]
                its = itr_sheet.get(cond) or {}
                conditions.append({
                    "condition": cond, "trials": n, "correct": correct, "accuracy_pct": round(p * 100, 2) if n else None,
                    "stim_itr": _num(its.get("Stim_ITR_bits_min")) if its else self._wolpaw(5, p, sum(stim_t) / len(stim_t) if stim_t else 0),
                    "trial_itr": _num(its.get("Trial_ITR_bits_min")) if its else self._wolpaw(5, p, sum(tot_t) / len(tot_t) if tot_t else 0),
                    "itr_source": "report" if its else "computed",
                    "perclos_mean": round(sum(perc) / len(perc), 4) if perc else None,
                    "first": min((str(r.get("Trial_End_Time")) for r in rows), default=None),
                    "last": max((str(r.get("Trial_End_Time")) for r in rows), default=None),
                })
            for cp in rep.get("Fatigue_Checkpoints") or []:
                checkpoints.append({"condition": cp.get("Condition"), "trial": cp.get("Trial_No"),
                                    "mental": cp.get("Mental_Fatigue_1to5"), "eye": cp.get("Eye_Fatigue_1to5"),
                                    "eeg_level": cp.get("EEG_level"), "perclos": cp.get("PERCLOS_0to1"),
                                    "will_continue": cp.get("Will_Continue"), "timestamp": cp.get("Timestamp")})
            meta = rep.get("metadata") or {}
            final_fatigue = {"mental": meta.get("Final_Mental_Fatigue_1to5"), "eye": meta.get("Final_Eye_Fatigue_1to5"),
                             "exported_at": meta.get("Exported_At")}
        out["conditions"] = conditions
        out["fatigue_checkpoints"] = checkpoints
        out["final_fatigue"] = final_fatigue

        # ---- experiment dates (ทุกแหล่ง)
        for s in (reg.get("sessions") or []):
            dates.add(str(s)[:10])
        if cf.exists():   # วันที่ทำ Calibrate จริง (recorded_at ของแต่ละ Trial) — ไม่ใช้ updated_at ของไฟล์
            try:
                for t in json.loads(cf.read_text("utf-8")).get("trials", []):
                    d = _local_date(t.get("recorded_at"))
                    if d:
                        dates.add(d)
            except Exception:
                pass
        for r in recs:
            dates.add(r["modified"][:10])
        out["dates"] = sorted(d for d in dates if d and d != "None")
        files = self.files_for(pid)
        out["file_count"] = len(files)
        out["total_size"] = sum(f["size"] or 0 for f in files)
        stamps = [str(f.get("modified") or "") for f in files if f.get("modified")]
        if reg.get("updated_at"):
            stamps.append(str(reg["updated_at"]))
        out["last_modified"] = max((x for x in stamps if x[:4].isdigit()), default=None)
        return out

    def list_summaries(self) -> List[Dict[str, Any]]:
        out = []
        for pid in self.all_ids():
            try:
                s = self.summary(pid)
            except Exception as e:
                s = {"participant_id": pid, "error": str(e)}
            out.append(s)
        return out

    # ================================================================== trash
    def _refresh_calibration_excel(self):
        if self.calibration_store is not None:
            try:
                self.calibration_store.request_excel_write()
            except Exception:
                pass

    def trash(self, pid: str, file_ids: Optional[List[str]] = None, whole: bool = False) -> Dict[str, Any]:
        """ย้ายไฟล์ไปถังขยะ (data_exports/_trash/<id>/) — ลบถาวรอัตโนมัติเมื่อครบ 30 วัน"""
        sp = safe_pid(pid)
        rec = self.recorder
        if rec is not None and rec.is_active() and rec.status().get("participant_id") == sp:
            raise RuntimeError("กำลังบันทึกสัญญาณของอาสาสมัครคนนี้อยู่ — หยุดการบันทึกก่อนลบ")
        with self._lock:
            files = self.files_for(pid)
            ids = {f["id"] for f in files}
            chosen = ids if whole else (set(file_ids or []) & ids)
            if not chosen:
                raise ValueError("ไม่ได้เลือกไฟล์")
            tid = datetime.now().strftime("%Y%m%d_%H%M%S") + f"_{sp}_{uuid.uuid4().hex[:6]}"
            tdir = self.trash_dir / tid
            (tdir / "files").mkdir(parents=True)
            moved, calib_touched = [], False
            for fid in sorted(chosen):
                if fid == PERCLOS_VIRTUAL_ID:
                    removed = self._remove_eye_rows(sp, tdir / "eye_calibration_rows.csv")
                    moved.append({"id": fid, "rows": removed})
                    continue
                src = self.data_dir / fid
                dst = tdir / "files" / fid
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.move(str(src), str(dst))
                moved.append({"id": fid})
                if fid.startswith("calibration/participants/"):
                    calib_touched = True
            # ลบโฟลเดอร์ว่างที่เหลือ
            for base in (self.raw_eeg_dir / sp, self.rec_dir / sp):
                if base.exists():
                    for d in sorted((p for p in base.rglob("*") if p.is_dir()), key=lambda p: -len(p.parts)):
                        if not any(d.iterdir()):
                            d.rmdir()
                    if not any(base.iterdir()):
                        base.rmdir()
            deleted_at = datetime.now()
            manifest = {"trash_id": tid, "participant_id": pid, "scope": "participant" if whole else "files",
                        "deleted_at": deleted_at.isoformat(timespec="seconds"),
                        "purge_at": (deleted_at + timedelta(days=TRASH_DAYS)).isoformat(timespec="seconds"),
                        "items": moved}
            (tdir / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=1), "utf-8")
            if calib_touched:
                self._refresh_calibration_excel()
            return manifest

    def _remove_eye_rows(self, sp: str, dest: Path) -> int:
        rows = self._eye_rows()
        if not rows:
            return 0
        keep = [r for r in rows if safe_pid(r.get("Participant ID")) != sp]
        gone = [r for r in rows if safe_pid(r.get("Participant ID")) == sp]
        fields = list(rows[0].keys())
        with open(dest, "w", newline="", encoding="utf-8-sig") as f:
            w = csv.DictWriter(f, fieldnames=fields)
            w.writeheader()
            w.writerows(gone)
        with open(self.eye_csv, "w", newline="", encoding="utf-8-sig") as f:
            w = csv.DictWriter(f, fieldnames=fields)
            w.writeheader()
            w.writerows(keep)
        return len(gone)

    def list_trash(self) -> List[Dict[str, Any]]:
        out = []
        for d in sorted(self.trash_dir.iterdir(), reverse=True) if self.trash_dir.exists() else []:
            m = d / "manifest.json"
            if d.is_dir() and m.exists():
                try:
                    out.append(json.loads(m.read_text("utf-8")))
                except Exception:
                    pass
        return out

    def restore(self, trash_id: str) -> Dict[str, Any]:
        tdir = (self.trash_dir / trash_id).resolve()
        if self.trash_dir.resolve() not in tdir.parents or not (tdir / "manifest.json").exists():
            raise FileNotFoundError(trash_id)
        with self._lock:
            manifest = json.loads((tdir / "manifest.json").read_text("utf-8"))
            conflicts, calib_touched = [], False
            for it in manifest.get("items", []):
                fid = it["id"]
                if fid == PERCLOS_VIRTUAL_ID:
                    src = tdir / "eye_calibration_rows.csv"
                    if src.exists():
                        self._append_eye_rows(src)
                    continue
                src = tdir / "files" / fid
                dst = self.data_dir / fid
                if not src.exists():
                    continue
                if dst.exists():
                    conflicts.append(fid)
                    continue
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.move(str(src), str(dst))
                if fid.startswith("calibration/participants/"):
                    calib_touched = True
            if conflicts:
                manifest["items"] = [it for it in manifest["items"] if it["id"] in conflicts]
                (tdir / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=1), "utf-8")
            else:
                shutil.rmtree(tdir, ignore_errors=True)
            if calib_touched:
                self._refresh_calibration_excel()
            return {"restored": True, "conflicts": conflicts}

    def _append_eye_rows(self, src: Path):
        with open(src, newline="", encoding="utf-8-sig") as f:
            rows = list(csv.DictReader(f))
        if not rows:
            return
        existing = self._eye_rows()
        fields = list((existing[0] if existing else rows[0]).keys())
        with open(self.eye_csv, "w", newline="", encoding="utf-8-sig") as f:
            w = csv.DictWriter(f, fieldnames=fields)
            w.writeheader()
            w.writerows(existing + rows)

    def delete_forever(self, trash_id: Optional[str] = None) -> int:
        """ลบถาวรจากถังขยะ — ระบุ trash_id = รายการเดียว, None = ล้างถังขยะทั้งหมด"""
        with self._lock:
            items = self.list_trash()
            if trash_id is not None:
                items = [m for m in items if m.get("trash_id") == trash_id]
                if not items:
                    raise FileNotFoundError(trash_id)
            for m in items:
                shutil.rmtree(self.trash_dir / m["trash_id"], ignore_errors=True)
            return len(items)

    def purge_expired(self, days: int = TRASH_DAYS) -> int:
        n = 0
        now = datetime.now()
        for m in self.list_trash():
            try:
                purge_at = datetime.fromisoformat(m.get("purge_at"))
            except Exception:
                purge_at = now - timedelta(seconds=1)
            if purge_at <= now:
                shutil.rmtree(self.trash_dir / m["trash_id"], ignore_errors=True)
                n += 1
        if n:
            print(f"[Data] ลบถาวรรายการในถังขยะที่ครบ {days} วันแล้ว {n} รายการ")
        return n

    def start_purge_thread(self, interval_sec: int = 6 * 3600):
        def loop():
            while True:
                try:
                    self.purge_expired()
                except Exception:
                    pass
                time.sleep(interval_sec)
        threading.Thread(target=loop, daemon=True).start()
