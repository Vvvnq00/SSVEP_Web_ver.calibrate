"""
services/session_recorder.py
บันทึกสัญญาณ EEG ต่อเนื่องทั้งช่วง (Session) พร้อมตารางเหตุการณ์ — ทางเลือก "ข."

  - เริ่มบันทึกอัตโนมัติเมื่อกดเริ่มดูตัวกระตุ้น (Stim Calibration หรือการทดลองจริง) และหยุดเมื่อจบ/หยุด
  - บันทึก 2 สตรีมพร้อมกัน (ถ้ามี):
        eeg_raw  : สัญญาณที่ยังไม่ผ่านตัวกรอง จากสตรีม LSL "Core4_EEG_RAW"
        eeg_filt : สัญญาณที่กรองแล้ว 4–45 Hz + notch จากสตรีม "Core4_EEG" (ชุดเดียวกับที่ระบบใช้คำนวณ)
  - ช่องสัญญาณ: Pz, O1, O2 (ช่องที่ 4 ถูกตัดทิ้ง)
  - เวลาเหตุการณ์ (Fixation / Cue / Stim / Trial end / Calibration stim / ...) ใช้นาฬิกา LSL (local_clock)
    เดียวกับ timestamp ของสัญญาณ จึงแปลงเป็นตำแหน่ง sample ได้ตรง
  - ระหว่างบันทึกเขียน CSV ต่อท้ายทีละช่วง (ข้อมูลไม่หายถ้าโปรแกรมปิดกลางคัน)
    เมื่อหยุดจะเขียนไฟล์ .mat (MATLAB v5 อ่านด้วย load() ได้ทันที) รวมทุกอย่างไว้ในไฟล์เดียว

โฟลเดอร์ผลลัพธ์
  data_exports/recordings/<รหัส>/calibration/<รหัส>_Calibration_<เวลา>.mat (+ _raw.csv, _filtered.csv, _events.csv)
  data_exports/recordings/<รหัส>/stimulation/<รหัส>_Stim_<เงื่อนไข>_<เวลา>.mat (+ csv)
"""
import csv
import json
import re
import threading
import time
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional

import numpy as np

try:
    from pylsl import StreamInlet, resolve_byprop, local_clock
    try:
        from pylsl import proc_clocksync, proc_dejitter
        LSL_FLAGS = proc_clocksync | proc_dejitter
    except Exception:  # pylsl รุ่นเก่า
        LSL_FLAGS = None
except ImportError:  # pragma: no cover
    StreamInlet = resolve_byprop = None
    LSL_FLAGS = None

    def local_clock():
        return time.monotonic()

try:
    from scipy.io import savemat
except Exception:  # pragma: no cover
    savemat = None

RAW_STREAM_NAME = "Core4_EEG_RAW"
CHANNELS = ["Pz", "O1", "O2"]
N_CH = len(CHANNELS)
FS = 250
FILTER_INFO = "eeg_filt: Bandpass 4-45 Hz + Bandstop 48-52 Hz + 58-62 Hz (gpype, s3e1_bci_core.py); eeg_raw: ไม่ผ่านตัวกรอง"
EVENT_FIELDS = ["time_s", "lsl_time", "sample_raw", "sample_filt", "type", "trial", "target_pos", "target_freq",
                "condition", "tr_id", "stim_id", "freq_base", "freq_harmonic", "freq_type", "note"]


def _safe(s: Any, default: str = "NA") -> str:
    s = re.sub(r"[^A-Za-z0-9_-]+", "_", str(s or "")).strip("_")
    return s or default


class _StreamBuffer:
    """เก็บ sample + timestamp ของสตรีมเดียว และเขียน CSV ต่อท้าย"""

    def __init__(self, csv_path: Path):
        self.rows: List[np.ndarray] = []
        self.ts: List[np.ndarray] = []
        self.n = 0
        self.csv_path = csv_path
        self._fh = open(csv_path, "w", newline="", encoding="utf-8")
        self._w = csv.writer(self._fh)
        self._w.writerow(["lsl_time"] + CHANNELS)
        self._last_flush = time.time()

    def add(self, rows: np.ndarray, ts: np.ndarray):
        rows = np.asarray(rows, dtype=np.float64)[:, :N_CH]
        ts = np.asarray(ts, dtype=np.float64)
        self.rows.append(rows)
        self.ts.append(ts)
        self.n += len(ts)
        for t, r in zip(ts, rows):
            self._w.writerow([f"{t:.6f}"] + [f"{v:.4f}" for v in r])
        if time.time() - self._last_flush > 1.0:
            self._fh.flush()
            self._last_flush = time.time()

    def arrays(self):
        if not self.rows:
            return np.zeros((0, N_CH)), np.zeros((0,))
        return np.vstack(self.rows), np.concatenate(self.ts)

    def close(self):
        try:
            self._fh.close()
        except Exception:
            pass


class SessionRecorder:
    def __init__(self, base_dir: Path):
        self.base_dir = Path(base_dir)
        self._lock = threading.Lock()
        self.active: Optional[Dict[str, Any]] = None
        self.last_saved: Optional[Dict[str, Any]] = None
        self._raw_inlet = None
        self._raw_thread: Optional[threading.Thread] = None
        self._raw_status = "not_found"
        self._stop_flag = False

    # ------------------------------------------------------------------ raw LSL stream
    def _ensure_raw_thread(self):
        if self._raw_thread and self._raw_thread.is_alive():
            return
        self._stop_flag = False
        self._raw_thread = threading.Thread(target=self._raw_loop, daemon=True)
        self._raw_thread.start()

    def _raw_loop(self):
        while not self._stop_flag:
            if self._raw_inlet is None:
                if resolve_byprop is None:
                    self._raw_status = "pylsl_missing"
                    return
                try:
                    streams = resolve_byprop("name", RAW_STREAM_NAME, timeout=1.5)
                except Exception:
                    streams = []
                if not streams:
                    self._raw_status = "not_found"
                    if self.active is None:
                        return  # ไม่ได้บันทึกอยู่ ไม่ต้องค้นต่อ
                    time.sleep(1.0)
                    continue
                try:
                    kw = {"max_buflen": 360}
                    if LSL_FLAGS is not None:
                        kw["processing_flags"] = LSL_FLAGS
                    self._raw_inlet = StreamInlet(streams[0], **kw)
                    self._raw_status = "connected"
                    print(f"[Recorder] เชื่อมต่อสตรีมสัญญาณดิบ '{RAW_STREAM_NAME}' แล้ว")
                except Exception as e:
                    print(f"[Recorder] เปิดสตรีมดิบไม่ได้: {e}")
                    time.sleep(1.0)
                    continue
            try:
                chunk, ts = self._raw_inlet.pull_chunk(timeout=0.05, max_samples=64)
            except Exception as e:
                print(f"[Recorder] อ่านสตรีมดิบผิดพลาด: {e}")
                self._raw_inlet = None
                self._raw_status = "lost"
                continue
            if ts:
                self._add("raw", np.asarray(chunk, dtype=np.float64), np.asarray(ts, dtype=np.float64))

    # ------------------------------------------------------------------ public API
    def is_active(self) -> bool:
        return self.active is not None

    def status(self) -> Dict[str, Any]:
        a = self.active
        out = {"recording": a is not None, "raw_stream": self._raw_status, "last_saved": self.last_saved}
        if a:
            out.update({"kind": a["kind"], "participant_id": a["participant_id"], "file_base": a["base"].name,
                        "started_at": a["started_iso"], "seconds": round(local_clock() - a["t0"], 1),
                        "n_raw": a["raw"].n, "n_filt": a["filt"].n, "n_events": len(a["events"])})
        return out

    def start(self, kind: str, participant_id: str, meta: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        """kind: 'calibration' | 'stimulation' — ถ้ามีการบันทึกค้างอยู่ จะปิดและบันทึกไฟล์เดิมก่อน"""
        if self.active is not None:
            self.stop("auto_stop_before_new")
        kind = "calibration" if str(kind).lower().startswith("calib") else "stimulation"
        pid = _safe(participant_id, "UNKNOWN")
        meta = dict(meta or {})
        stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        label = "Calibration" if kind == "calibration" else f"Stim_{_safe(meta.get('condition'), 'Run')}"
        folder = self.base_dir / pid / kind
        folder.mkdir(parents=True, exist_ok=True)
        base = folder / f"{pid}_{label}_{stamp}"
        ev_fh = open(str(base) + "_events.csv", "w", newline="", encoding="utf-8")
        ev_w = csv.writer(ev_fh)
        ev_w.writerow(["lsl_time"] + EVENT_FIELDS[4:])
        with self._lock:
            self.active = {
                "kind": kind, "participant_id": pid, "meta": meta, "base": base,
                "t0": local_clock(), "started_iso": datetime.now().isoformat(timespec="seconds"),
                "raw": _StreamBuffer(Path(str(base) + "_raw.csv")),
                "filt": _StreamBuffer(Path(str(base) + "_filtered.csv")),
                "events": [], "ev_fh": ev_fh, "ev_w": ev_w,
            }
        self._ensure_raw_thread()
        self.mark("RECORD_START", note=kind)
        print(f"[Recorder] เริ่มบันทึก {kind}: {base.name}")
        return self.status()

    def add_filtered(self, rows: np.ndarray, ts) -> None:
        """เรียกจากลูปรับสัญญาณของ devices/unicorn_eeg.py (สตรีมที่กรองแล้ว)"""
        if self.active is not None and ts is not None and len(ts):
            self._add("filt", rows, np.asarray(ts, dtype=np.float64))

    def _add(self, which: str, rows: np.ndarray, ts: np.ndarray):
        with self._lock:
            a = self.active
            if a is None:
                return
            keep = ts >= a["t0"] - 0.05  # ไม่เอาข้อมูลเก่าที่ค้างใน buffer ก่อนเริ่ม
            if not keep.any():
                return
            a[which].add(rows[keep], ts[keep])

    def mark(self, event_type: str, **fields) -> None:
        with self._lock:
            a = self.active
            if a is None:
                return
            t = local_clock()
            ev = {"lsl_time": t, "type": str(event_type)}
            for k in EVENT_FIELDS[5:]:
                v = fields.get(k)
                ev[k] = "" if v is None else v
            a["events"].append(ev)
            try:
                a["ev_w"].writerow([f"{t:.6f}"] + [ev.get(k, "") for k in EVENT_FIELDS[4:]])
                a["ev_fh"].flush()
            except Exception:
                pass

    def mark_from_status(self, status: Dict[str, Any]) -> None:
        """แปลงข้อความ EXP_STATUS จากหน้าเว็บเป็นเหตุการณ์ (เรียกเมื่อ phase เปลี่ยน)"""
        if self.active is None:
            return
        self.mark(
            status.get("phase") or "UNKNOWN",
            trial=status.get("trial_num"), target_pos=status.get("target_pos"), target_freq=status.get("target_freq"),
            condition=status.get("condition"), tr_id=status.get("tr_id"), stim_id=status.get("stim_id"),
            freq_base=status.get("freq_base"), freq_harmonic=status.get("freq_harmonic"),
            freq_type=status.get("freq_type"),
        )

    def stop(self, reason: str = "stop") -> Optional[Dict[str, Any]]:
        if self.active is None:
            return None
        self.mark("RECORD_STOP", note=reason)
        time.sleep(0.15)  # รอ sample ช่วงสุดท้ายที่ยังค้างในสตรีม
        with self._lock:
            a, self.active = self.active, None
        for k in ("raw", "filt"):
            a[k].close()
        try:
            a["ev_fh"].close()
        except Exception:
            pass
        info = self._write_mat(a, reason)
        self.last_saved = info
        print(f"[Recorder] บันทึกแล้ว ({reason}): {info.get('mat') or info.get('error')}")
        return info

    def shutdown(self):
        try:
            self.stop("server_shutdown")
        finally:
            self._stop_flag = True

    # ------------------------------------------------------------------ file output
    def _write_mat(self, a: Dict[str, Any], reason: str) -> Dict[str, Any]:
        base: Path = a["base"]
        t0 = a["t0"]
        raw, t_raw = a["raw"].arrays()
        filt, t_filt = a["filt"].arrays()
        evs = a["events"]
        ev_t = np.array([e["lsl_time"] for e in evs], dtype=float)
        s_raw = (np.searchsorted(t_raw, ev_t) + 1) if len(t_raw) else np.zeros(len(ev_t))   # ตำแหน่ง sample แบบ MATLAB (เริ่มที่ 1)
        s_filt = (np.searchsorted(t_filt, ev_t) + 1) if len(t_filt) else np.zeros(len(ev_t))

        def col(name, numeric=False):
            vals = [e.get(name, "") for e in evs]
            if numeric:
                out = []
                for v in vals:
                    try:
                        out.append(float(v))
                    except (TypeError, ValueError):
                        out.append(np.nan)
                return np.array(out, dtype=float).reshape(-1, 1)
            return np.array([str(v) for v in vals], dtype=object).reshape(-1, 1)

        events = {
            "time_s": (ev_t - t0).reshape(-1, 1), "lsl_time": ev_t.reshape(-1, 1),
            "sample_raw": np.asarray(s_raw, dtype=float).reshape(-1, 1),
            "sample_filt": np.asarray(s_filt, dtype=float).reshape(-1, 1),
            "type": col("type"), "trial": col("trial", True), "target_pos": col("target_pos"),
            "target_freq": col("target_freq"), "condition": col("condition"), "tr_id": col("tr_id", True),
            "stim_id": col("stim_id"), "freq_base": col("freq_base", True), "freq_harmonic": col("freq_harmonic", True),
            "freq_type": col("freq_type"), "note": col("note"),
        }
        duration = float((ev_t[-1] - t0)) if len(ev_t) else 0.0
        info = {
            "participant_id": a["participant_id"], "kind": a["kind"], "reason": reason,
            "started_at": a["started_iso"], "duration_s": round(duration, 2),
            "n_raw": int(len(t_raw)), "n_filt": int(len(t_filt)), "n_events": len(evs),
            "raw_available": bool(len(t_raw)),
            "csv": [str(base) + s for s in ("_raw.csv", "_filtered.csv", "_events.csv")],
        }
        meta = {k: ("" if v is None else (json.dumps(v, ensure_ascii=False) if isinstance(v, (dict, list)) else v))
                for k, v in a["meta"].items()}
        mdict = {
            "fs": float(FS), "channels": np.array(CHANNELS, dtype=object).reshape(1, -1),
            "kind": a["kind"], "participant_id": a["participant_id"], "started_at": a["started_iso"],
            "filter_info": FILTER_INFO, "stop_reason": reason,
            "eeg_raw": raw, "t_raw": (t_raw - t0).reshape(-1, 1),
            "eeg_filt": filt, "t_filt": (t_filt - t0).reshape(-1, 1),
            "raw_available": float(len(t_raw) > 0),
            "events": events, "meta": meta or {"none": ""},
        }
        if savemat is None:
            info["error"] = "scipy ไม่พร้อม — มีเฉพาะไฟล์ CSV"
            return info
        try:
            mat_path = str(base) + ".mat"
            savemat(mat_path, mdict, do_compression=True, long_field_names=True)
            info["mat"] = mat_path
        except Exception as e:  # CSV ยังอยู่ครบ
            info["error"] = f"เขียน .mat ไม่สำเร็จ: {e}"
        return info
