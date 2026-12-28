"""
services/fatigue_online.py
ต่อโมเดลความล้า (online_fatigue.py + cwt_py.py) เข้ากับการทดลองจริง — ไม่ใช้กับ Stim Calibration

ลำดับต่อ 1 trial
  1) รับสัญญาณดิบต่อเนื่องจากสตรีม LSL "Core4_EEG_RAW" (Pz, O1, O2 — ตัดช่องที่ 4)
     -> เก็บดิบ (2026-12-28: เอาตัวกรอง IIR แบบ BIOPAC ออกแล้ว)
     ถ้าไม่มีสตรีมดิบ ใช้สตรีม "Core4_EEG" (กรอง 4–45 Hz แล้ว — ไม่มีช่วง 1–4 Hz) แทน และบันทึกใน Signal_Source
  2) marker = เวลาที่ backend ได้รับสถานะ STIM (เริ่มกระพริบ) ด้วยนาฬิกา LSL (local_clock)
     ส่วน 13 s = [STIM − 7 s, STIM + 6 s]  (0–7 s = พักสายตา 6 s + Cue 1 s, 7–13 s = กระพริบ)
  3) หลังจบกระพริบ รอข้อมูลต่ออีก PAD_S วินาที แล้วลบค่าเฉลี่ย -> Butterworth 1–45 Hz อันดับ 4 (zero-phase)
     + notch 50 Hz Q 35 บนช่วงที่มีขอบเผื่อ PAD_S ทั้งสองข้าง -> ตัด 13 s (3,250 sample) -> OnlineFatigueSession
  4) ช่องว่างของข้อมูลในช่วง 13 s เกิน GAP_S -> "สัญญาณขาดระหว่าง trial" (ไม่ส่งเข้าโมเดล)
     วัดจาก timestamp ของ sample ในสตรีมดิบ ซึ่งเปิดแบบ clocksync อย่างเดียว (ไม่ dejitter)
     เพราะ dejitter ของ LSL ปรับ timestamp ให้เรียบตามจำนวน sample จึงซ่อนช่วงที่ข้อมูลหายได้
     ส่วนการที่ข้อมูลมาถึงช้าแต่ครบ (เครื่องช้าชั่วครู่) ไม่นับเป็นสัญญาณขาด
  5) SSVEP SNR ของช่วงกระพริบ (PSD เป้าหมาย ÷ bin ข้างเคียง, ฮาร์มอนิก 1–3, เฉลี่ย O1/O2)
  6) ทุก 5 trial: record_rating() -> ระดับ น้อย/กลาง/มาก + Advice

กลุ่ม baseline ของโมเดล = ทุก 30 trial ของเงื่อนไข (trial 1–30 = กลุ่ม 1, 31–60 = กลุ่ม 2)
งานทั้งหมดทำใน executor เธรดเดียว เพื่อให้ trial ถูกป้อนเข้าโมเดลตามลำดับ และ rating รอ trial ที่ค้างอยู่ก่อนเสมอ
"""
from __future__ import annotations

import copy
import math
import re
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Dict, List, Optional, Tuple

import numpy as np

try:
    from pylsl import StreamInlet, resolve_byprop, local_clock
    try:
        from pylsl import proc_clocksync
        LSL_FLAGS = proc_clocksync          # ไม่ใช้ dejitter: ต้องเห็นช่องว่างของข้อมูลจริง
    except Exception:  # pragma: no cover
        LSL_FLAGS = None
except ImportError:  # pragma: no cover
    StreamInlet = resolve_byprop = None
    LSL_FLAGS = None

    def local_clock():
        return time.monotonic()

try:
    from services import online_fatigue as of
    from services import ssvep_psd
except ImportError:  # รันจากโฟลเดอร์ services โดยตรง
    import online_fatigue as of
    import ssvep_psd

FS = of.FS
PRE_S = of.STIM_START_S          # 7 s ก่อนเริ่มกระพริบ
STIM_S = of.STIM_END_S - of.STIM_START_S   # 6 s
TRIAL_S = of.TRIAL_S             # 13 s
PAD_S = 3.0                      # ขอบเผื่อ filtfilt ทั้งสองข้าง (หลังกระพริบใช้ช่วง Feedback / พักสายตา trial ถัดไป)
WAIT_EXTRA_S = 3.0               # รอข้อมูลเพิ่มได้อีกเท่านี้ ถ้ายังไม่ครบก็คำนวณจากที่มี
GAP_S = 0.2                      # ช่องว่างของข้อมูลเกินนี้ = สัญญาณขาดระหว่าง trial
GROUP_TRIALS = 30                # กลุ่ม baseline ของโมเดล
BUFFER_S = 150.0
RAW_STREAM_NAME = "Core4_EEG_RAW"
CH_NAMES = ["Pz", "O1", "O2"]


def _json_safe(v):
    if isinstance(v, (np.floating, float)):
        f = float(v)
        return None if not math.isfinite(f) else f
    if isinstance(v, (np.integer,)):
        return int(v)
    if isinstance(v, (np.bool_,)):
        return bool(v)
    if isinstance(v, dict):
        return {k: _json_safe(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [_json_safe(x) for x in v]
    return v


def baseline_group(trial_no: int, rest_starts: Optional[List[int]] = None) -> str:
    """กลุ่ม baseline: ทุก GROUP_TRIALS trial (G1 = 1-30, G2 = 31-60, ...) และเริ่มกลุ่มใหม่หลังพัก
    (rest_starts = trial แรกหลังกลับมาจากพัก) -> 'G1', 'G1R1', 'G2', ..."""
    t = max(int(trial_no or 1), 1)
    g = (t - 1) // GROUP_TRIALS + 1
    g_start = (g - 1) * GROUP_TRIALS + 1
    n_rest = sum(1 for r in (rest_starts or []) if g_start < r <= t)
    return f"G{g}" + (f"R{n_rest}" if n_rest else "")


def parse_target_freq(text: Any) -> Tuple[Optional[int], str, str]:
    """'6 Hz' -> (6, 'Fundamental', '6') ; '6, 18 Hz' -> (6, 'Mix', '6+18')"""
    nums = re.findall(r"\d+(?:\.\d+)?", str(text or ""))
    if not nums:
        return None, "Fundamental", ""
    fb = int(round(float(nums[0])))
    if len(nums) >= 2:
        return fb, "Mix", f"{nums[0]}+{nums[1]}"
    return fb, "Fundamental", nums[0]


class _Ring:
    """เก็บ (timestamp, Pz/O1/O2) ล่าสุด BUFFER_S วินาที"""

    def __init__(self):
        self._lock = threading.Lock()
        self._ts: List[np.ndarray] = []
        self._x: List[np.ndarray] = []
        self.last_ts = None
        self.last_arrival = 0.0

    def add(self, ts: np.ndarray, x: np.ndarray):
        if not len(ts):
            return
        with self._lock:
            self._ts.append(np.asarray(ts, float))
            self._x.append(np.asarray(x, float))
            self.last_ts = float(ts[-1])
            self.last_arrival = time.monotonic()
            cut = self.last_ts - BUFFER_S
            while self._ts and self._ts[0][-1] < cut:
                self._ts.pop(0)
                self._x.pop(0)

    def segment(self, t0: float, t1: float):
        with self._lock:
            parts = [(t, x) for t, x in zip(self._ts, self._x) if t[-1] >= t0 and t[0] <= t1]
        if not parts:
            return np.zeros(0), np.zeros((0, 3))
        ts = np.concatenate([p[0] for p in parts])
        x = np.vstack([p[1] for p in parts])
        m = (ts >= t0) & (ts <= t1)
        return ts[m], x[m]


class FatigueEngine:
    def __init__(self, settings_path: str, enable_lsl: bool = True):
        self.settings_path = str(settings_path)
        self.raw = _Ring()
        self.filt = _Ring()
        self.rest_starts: Dict[Tuple[str, str], List[int]] = {}
        self.post_filter = of.OfflineZeroPhaseFilter(FS)
        self.sessions: Dict[Tuple[str, str], of.OnlineFatigueSession] = {}
        self.markers: Dict[Tuple[str, str, int], Dict[str, Any]] = {}
        self.executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="fatigue")
        self.raw_status = "not_started"
        self._stop = False
        if enable_lsl and resolve_byprop is not None:
            threading.Thread(target=self._raw_loop, daemon=True).start()

    # ------------------------------------------------------------------ input streams
    def _raw_loop(self):
        inlet = None
        while not self._stop:
            if inlet is None:
                try:
                    streams = resolve_byprop("name", RAW_STREAM_NAME, timeout=1.5)
                except Exception:
                    streams = []
                if not streams:
                    self.raw_status = "not_found"
                    time.sleep(2.0)
                    continue
                try:
                    kw = {"max_buflen": 360}
                    if LSL_FLAGS is not None:
                        kw["processing_flags"] = LSL_FLAGS
                    inlet = StreamInlet(streams[0], **kw)
                    self.raw_status = "connected"
                    print(f"[Fatigue] เชื่อมต่อสตรีมสัญญาณดิบ '{RAW_STREAM_NAME}' แล้ว")
                except Exception as e:
                    print(f"[Fatigue] เปิดสตรีมดิบไม่ได้: {e}")
                    time.sleep(2.0)
                    continue
            try:
                chunk, ts = inlet.pull_chunk(timeout=0.1, max_samples=128)
            except Exception as e:
                print(f"[Fatigue] อ่านสตรีมดิบผิดพลาด: {e}")
                inlet = None
                self.raw_status = "lost"
                continue
            if ts:
                self.add_raw(np.asarray(chunk, float)[:, :3], np.asarray(ts, float))

    def add_raw(self, rows: np.ndarray, ts: np.ndarray):
        rows = np.asarray(rows, float)
        if rows.ndim != 2 or rows.shape[1] < 3 or rows.shape[0] == 0:
            return
        self.raw.add(ts, rows[:, :3])          # ดิบ (ไม่มี IIR แบบ BIOPAC แล้ว) — กรอง 1–45 Hz ตอนตัด segment

    def add_filtered(self, rows: np.ndarray, ts) -> None:
        """สตรีม Core4_EEG (กรองแล้ว) จาก devices/unicorn_eeg.py — ใช้แทนเมื่อไม่มีสตรีมดิบ"""
        if ts is None or not len(ts):
            return
        rows = np.asarray(rows, float)
        if rows.ndim != 2 or rows.shape[1] < 3 or rows.shape[0] == 0:
            return
        self.filt.add(np.asarray(ts, float), rows[:, :3])

    # ------------------------------------------------------------------ experiment events
    def _session(self, pid: str, cond: str, fresh: bool = False) -> of.OnlineFatigueSession:
        key = (pid, cond)
        if fresh or key not in self.sessions:
            s = of.OnlineFatigueSession(self.settings_path, participant=pid)
            s.condition = cond
            self.sessions[key] = s
        return self.sessions[key]

    def on_phase(self, status: Dict[str, Any], pid: str) -> Optional[Dict[str, Any]]:
        """เรียกเมื่อ phase เปลี่ยน -> คืน job (dict) เมื่อจบ trial ให้ main ส่งเข้า executor"""
        phase = status.get("phase")
        cond = str(status.get("condition") or "")
        trial = int(status.get("trial_num") or 0)
        if not cond or trial <= 0:
            return None
        if phase == "FIXATION" and trial == 1:
            self.rest_starts.pop((pid, cond), None)
            self.executor.submit(self._session, pid, cond, True)   # เริ่มเงื่อนไขใหม่ (trial 1) = session ใหม่
            return None
        if phase == "STIM":
            self.markers[(pid, cond, trial)] = {"stim_t": local_clock(), "target_freq": status.get("target_freq"),
                                               "target_pos": status.get("target_pos")}
            return None
        if phase == "TRIAL_END":
            mk = self.markers.pop((pid, cond, trial), None)
            if mk is None:
                return None
            return {"pid": pid, "condition": cond, "trial": trial, **mk}
        return None

    def mark_rest(self, pid: str, cond: str, resume_trial: int) -> None:
        """กลับมาจากพัก: trial resume_trial เป็น trial แรกของกลุ่ม baseline ใหม่"""
        if not cond or int(resume_trial or 0) <= 1:
            return
        lst = self.rest_starts.setdefault((pid, cond), [])
        if int(resume_trial) not in lst:
            lst.append(int(resume_trial))

    # ------------------------------------------------------------------ per-trial computation
    def _wait_for(self, ring: _Ring, t_end: float, deadline: float):
        while time.monotonic() < deadline:
            if ring.last_ts is not None and ring.last_ts >= t_end:
                return True
            time.sleep(0.05)
        return False

    def process_job(self, job: Dict[str, Any]) -> Dict[str, Any]:
        """งานในเธรด executor: รอข้อมูล -> ตัด 13 s -> โมเดล -> คืนผลของ trial"""
        stim_t = float(job["stim_t"])
        t_start, t_end = stim_t - PRE_S, stim_t + STIM_S
        pad0, pad1 = t_start - PAD_S, t_end + PAD_S
        now_lsl = local_clock()
        deadline = time.monotonic() + max(0.0, pad1 - now_lsl) + WAIT_EXTRA_S
        raw_live = self.raw_status == "connected"
        ring = self.raw if raw_live else self.filt
        self._wait_for(ring, pad1, deadline)
        ts, x = ring.segment(pad0, pad1)
        source = "Core4_EEG_RAW" if raw_live else "Core4_EEG (กรอง 4–45 Hz แล้ว — ไม่มี 1–4 Hz)"
        if raw_live and (ts.size == 0 or ts[0] > t_start + GAP_S):   # สตรีมดิบเพิ่งต่อ/ข้อมูลไม่พอ -> ลองสตรีมกรองแล้ว
            ts2, x2 = self.filt.segment(pad0, pad1)
            if ts2.size > ts.size:
                ts, x, source = ts2, x2, "Core4_EEG (กรอง 4–45 Hz แล้ว — ไม่มี 1–4 Hz)"

        # ---- ช่องว่างของข้อมูลในช่วง 13 s (timestamp ของ sample) ----
        core = (ts >= t_start) & (ts <= t_end)
        tc = ts[core]
        if tc.size >= 2:
            max_gap = float(np.diff(np.concatenate([[t_start], tc, [t_end]])).max())
        else:
            max_gap = float(TRIAL_S)
        need = TRIAL_S * FS
        data_gap = bool(max_gap > GAP_S)

        channels: Dict[str, Any] = {}
        stim_win = None
        if ts.size and not data_gap:
            try:
                y = self.post_filter(x)
                i0 = int(np.searchsorted(ts, t_start))
                seg = y[i0:i0 + need]
                if seg.shape[0] == need:
                    channels = {name: seg[:, i] for i, name in enumerate(CH_NAMES)}
                    stim_win = seg[PRE_S * FS:]
            except Exception as e:
                print(f"[Fatigue] กรองสัญญาณไม่ได้: {e}")

        fb, ftype, fkey = parse_target_freq(job.get("target_freq"))
        snr = None
        if stim_win is not None and fb is not None:
            try:
                snr = ssvep_psd.analyze_calibration_trial(stim_win, fb, ftype).get("snr")
            except Exception:
                snr = None

        sess = self._session(job["pid"], job["condition"])
        group = baseline_group(job["trial"], self.rest_starts.get((job["pid"], job["condition"])))
        block_id = f"{job['condition']}|{group}"
        rec = sess.process_trial(channels, block_id, job["trial"], stim_label=str(job.get("target_freq") or ""),
                                 ssvep_snr=snr, ssvep_key=fkey or None)
        if data_gap:
            for ch in CH_NAMES:
                rec[f"Quality_{ch}"] = "data_gap"
        rec.update({"Condition": job["condition"], "Target_Freq": job.get("target_freq"),
                    "Model_Baseline_Group": group, "Data_Gap": data_gap, "Max_Gap_s": round(max_gap, 3),
                    "N_samples_13s": int(tc.size), "Signal_Source": source})
        return _json_safe(rec)

    # ------------------------------------------------------------------ ratings (every 5 trials)
    def rating(self, pid: str, cond: str, mental: int, eye: int, after_trial: int,
               perclos: Optional[float], commit: bool) -> Dict[str, Any]:
        """commit=False: ดูผลก่อน (ไม่เปลี่ยนสถานะโมเดล) / commit=True: บันทึกจริง"""
        sess = self._session(pid, cond)
        target = sess if commit else copy.deepcopy(sess)
        group = baseline_group(after_trial, self.rest_starts.get((pid, cond)))
        pc = None if perclos is None else float(perclos)
        rec = target.record_rating(int(mental), int(eye), int(after_trial), f"{cond}|{group}", perclos=pc)
        rec.update({"Condition": cond, "Model_Baseline_Group": group, "Committed": bool(commit)})
        return _json_safe(rec)

    # ------------------------------------------------------------------ export helpers
    def settings_rows(self) -> List[Tuple[str, Any]]:
        s = of.OnlineFatigueSession(self.settings_path)
        import json as _json
        rows = [(k, _json.dumps(v, ensure_ascii=False) if isinstance(v, (list, dict)) else v) for k, v in s.cfg.items()]
        rows += [("PTP_MAX_UV", of.PTP_MAX_UV), ("SD_MIN_UV", of.SD_MIN_UV), ("MID_ZONE_Z", of.MID_ZONE_Z),
                 ("EEG_WINDOW_TRIALS", of.EEG_WINDOW_TRIALS), ("PERCLOS_LOW_ALERT", of.PERCLOS_LOW_ALERT),
                 ("PERCLOS input", "mean of per-trial PERCLOS (stimulation period) of the last 5 trials"),
                 ("PERCLOS baseline", "first rating period of the condition"),
                 ("PERCLOS personal rule (provisional)", f"baseline + {of.PERCLOS_MIN_RISE}"),
                 ("SSVEP reference", "first valid trial of each frequency in the baseline group"),
                 ("SSVEP_DROP (provisional)", of.SSVEP_DROP),
                 ("Objective rule", f">= {of.OBJ_MIN_FLAGS} of 3 flags at {of.OBJ_CONSECUTIVE} consecutive ratings"),
                 ("Baseline group", f"every {GROUP_TRIALS} trials of a condition (Block_No 1-6, 7-12); "
                                    "a new group also starts after each rest (G1R1, ...)"),
                 ("Reference", "O1-mastoid (Unicorn hardware reference; offline model used O1-Cz)"),
                 ("Filter", "raw (no BIOPAC-like IIR) -> mean removal -> Butterworth 1-45 Hz order 4 zero-phase "
                            "-> iirnotch 50 Hz Q 35 filtfilt (fallback stream Core4_EEG is already 4-45 Hz)"),
                 ("Segment", f"13 s = [STIM - {PRE_S} s, STIM + {STIM_S} s], features on 7-13 s, "
                             f"filtfilt padding {PAD_S} s"),
                 ("Data gap rule", f"gap > {GAP_S} s inside the 13 s -> not used by the model"),
                 ("Fs", FS)]
        return rows

    @staticmethod
    def summary_rows(trials: List[Dict[str, Any]], ratings: List[Dict[str, Any]], settings_path: str):
        """ชีต Fatigue_Summary จากข้อมูลที่บันทึกในรายงาน (ใช้ summary() ของ online_fatigue)"""
        s = of.OnlineFatigueSession(settings_path)
        clean = lambda rows: [{k: (np.nan if v is None else v) for k, v in r.items()} for r in rows]
        s.trials, s.ratings = clean(trials), clean(ratings)
        return s.summary()
