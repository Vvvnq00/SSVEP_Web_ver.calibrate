"""
services/calibration_logic.py
ตรรกะการคัดเลือก Best Stimulus ให้ตรงกับสูตรในไฟล์ Calibrate_Stim.xlsx ทุกขั้น
(ไฟล์ frontend/js/stim-calibration.js มีตรรกะชุดเดียวกัน และทดสอบให้ได้ผลตรงกัน)

ชีต Template Calibration
  H Detection Status = Excluded | "" (ข้อมูลไม่ครบ / E<0 / F<=0) | Pass (E>=F) | No Detection
  J Δ PSD Peak       = ROUND(1 - E / MAX(E ของคนเดียวกัน ความถี่เดียวกัน ที่ Pass), 10) ถ้า Pass
ชีต Template Best Stim
  ""            : Pass + No Detection + Excluded < 6
  Recalibrate   : ไม่มี Pass
  รอ Preference : ใน Pass ที่ Δ<=δ ยังมีตัวที่ Preference ไม่อยู่ใน 1–5
  เลือก         : Preference สูงสุดใน Δ<=δ -> ถ้าเสมอเลือก PSD สูงสุด -> ถ้ายังเสมอ "Retest: A / B"
  Fallback      : (เพิ่ม 2026-12-28) Recalibrate ครบ MAX_RECAL_ROUNDS (2) รอบแล้วยังไม่มี Pass
                  -> รูปแบบที่ z เฉลี่ยทุกรอบสูงสุด (ต่างจากสูงสุด ≤ δ เลือก Preference สูงสุด -> SNR เฉลี่ยสูงสุด)
                  ผลคือ StimID ตามปกติ + evaluation["fallback"][fb] (weak = z เฉลี่ย < 1 -> เตือนไม่มี SSVEP ชัด)
                  ทุกรอบที่วัดเก็บใน trial["history"] (หน้าเว็บเพิ่มให้ทุกครั้งที่ได้ผล)
  -> ผลนี้คือ Best Stim ที่ใช้จริง (key "final") ตัดสินจากหน้าต่าง 0–6 s ทั้งหมด

เกณฑ์ Pass — เลือกได้ที่ PASS_METHOD (backend/config.py: CALIBRATION_PASS_METHOD)
  "snr" (เพิ่ม 2026-12-28): Narrow-band SNR ใน Trial เดียวกัน (services/ssvep_psd.py)
        สัญญาณ = MAX ของ PSD ช่วง ±2 bin รอบฮาร์มอนิก 1–3 (neighbor_bins = 2 ตามไฟล์ .m) เฉลี่ยทุกฮาร์มอนิก
        Noise  = ค่าเฉลี่ย PSD ของ bin รอบข้าง (พ้น main lobe ออกไป SNR_RING_HZ)
        F (PSD Threshold) = SNR_MIN × Noise  ->  Pass ⇔ SNR ≥ SNR_MIN (2.5)
        ผลของแต่ละ Trial ไม่ขึ้นกับ Trial อื่น
  "z"  : ค่าเริ่มต้น = แนวทาง ก. ด้านล่าง — ทั้ง 2 แบบคำนวณและบันทึกคู่กันเสมอ (คอลัมน์ z-score / Pass_z) เพื่อเทียบ
แนวทาง ก. — เทียบกับ Trial อื่นของคนเดียวกัน
  E = PSD Peak ของคลาสที่แสดงใน Trial นั้น (class_scores[F6|M6|...])
  null = ค่าคลาสเดียวกันใน Trial อื่นของคนเดียวกันที่ "ไม่ได้" กระตุ้นความถี่นั้น
         (ต่างความถี่หลัก และฮาร์มอนิกที่แสดงไม่ใกล้กันเกิน HARM_GUARD_HZ) — ต้องมี ≥ Z_MIN_NULL Trials
  z = (ln E − mean(ln null)) / sd(ln null)        (ใช้ log เพราะ PSD เบ้ขวา)
  F (PSD Threshold) = exp(mean + Z_MIN × sd)  ->  Pass ⇔ E ≥ F ⇔ z ≥ Z_MIN
  ข้อมูลรุ่นเก่าที่ไม่มี class_scores ใช้ psd_threshold ที่บันทึกไว้ (เกณฑ์ SNR เดิม)
ชีต PSD 2-4-6s: Δ PSD 2s/4s/6s ของช่วง 0-2 / 2-4 / 4-6 s (ใช้ดูประกอบ ไม่ใช้ตัดสินแล้ว)

การล็อก Best Stim (locks ของผู้เข้าร่วม, หน้าเว็บเป็นผู้สร้าง/ปลด — stim-calibration.js)
  locks = {fb: {"stim": StimID, "locked_at": ISO, "rows": {TrID: แถวผลของ Trial ในความถี่นั้น ณ เวลาที่ล็อก}}}
  ความถี่ที่ล็อกแล้ว ใช้ StimID และผลราย Trial ตามที่ล็อกไว้ — ไม่เปลี่ยนตาม Trial ของความถี่อื่นหรือ δ
"""
import math
from typing import Any, Dict, List, Optional

FREQ_BASES = [6, 7, 8, 13, 15]
HARMONICS = {6: 18, 7: 14, 8: 16, 13: 26, 15: 7.5}
STIM_ORDER = [
    ("CBFun", "Checkerboard", "Fundamental"),
    ("Dot80Fun", "Dot 80", "Fundamental"),
    ("Dot160Fun", "Dot 160", "Fundamental"),
    ("CBMix", "Checkerboard", "Mix"),
    ("Dot80Mix", "Dot 80", "Mix"),
    ("Dot160Mix", "Dot 160", "Mix"),
]
DEFAULT_DELTA = 0.1
PASS_METHOD = "z"    # "z" | "snr"  (ตั้งจาก backend/config.py CALIBRATION_PASS_METHOD)
SNR_MIN = 2.5        # ต้องเท่ากับ services/ssvep_psd.SNR_MIN
Z_MIN = 2.0          # เกณฑ์ z-score (≈ สูงกว่า Trial ที่ไม่ได้กระตุ้นความถี่นั้น 97.7% ถ้าการกระจายเป็นปกติ)
Z_MIN_NULL = 8       # จำนวน Trial อ้างอิงขั้นต่ำ
HARM_GUARD_HZ = 0.6  # ไม่ใช้ Trial ที่มีฮาร์มอนิกใกล้ความถี่ที่ทดสอบ เป็นค่าอ้างอิง
NUM_HARMONICS = 3
FREQ_RANGE = (4.0, 45.0)
# Recalibrate ได้สูงสุดกี่รอบต่อความถี่ (รอบแรกไม่นับ) -> ครบแล้วยังไม่มี Pass = เลือก Fallback
MAX_RECAL_ROUNDS = 2
FALLBACK_WEAK_Z = 1.0      # Fallback ที่ z เฉลี่ยต่ำกว่านี้ = เตือน "ไม่มี SSVEP ชัด"
FALLBACK_WEAK_SNR = 1.2    # (ใช้เมื่อ PASS_METHOD = "snr")


def fmt_num(x) -> str:
    x = float(x)
    return str(int(x)) if x.is_integer() else str(x)


def stim_frequency_label(freq_base, freq_type) -> str:
    if freq_type == "Mix":
        return f"{fmt_num(freq_base)} + {fmt_num(HARMONICS[int(freq_base)])}"
    return fmt_num(freq_base)


def build_trial_plan() -> List[Dict[str, Any]]:
    """30 Trials ตามชีต 'ลำดับการแสดง' (TrID 1–30)"""
    plan, tr = [], 1
    for fb in FREQ_BASES:
        for stim_id, stim_type, freq_type in STIM_ORDER:
            plan.append({
                "TrID": tr, "StimID": stim_id, "Stim_type": stim_type, "Freq_type": freq_type,
                "Freq_base": fb, "Freq_harmonic": HARMONICS[fb] if freq_type == "Mix" else None,
                "Stim_Frequency": stim_frequency_label(fb, freq_type),
            })
            tr += 1
    return plan


def _num(v) -> Optional[float]:
    if isinstance(v, bool) or v is None or v == "":
        return None
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if f == f else None


def _pref(v) -> Optional[float]:
    f = _num(v)
    return f if f is not None and 1 <= f <= 5 else None


def class_key(t: Dict[str, Any]) -> str:
    return ("M" if t.get("Freq_type") == "Mix" else "F") + fmt_num(_num(t.get("Freq_base")) or 0)


def _components(t: Dict[str, Any]) -> List[float]:
    fb = _num(t.get("Freq_base")) or 0
    if t.get("Freq_type") == "Mix":
        return [fb, float(HARMONICS.get(int(fb), 0))]
    return [fb]


def _harmonics(comps: List[float]) -> List[float]:
    return [c * h for c in comps for h in range(1, NUM_HARMONICS + 1) if FREQ_RANGE[0] <= c * h <= FREQ_RANGE[1]]


def null_threshold(t: Dict[str, Any], trials: List[Dict[str, Any]]) -> Dict[str, Any]:
    """Threshold ของ Trial t จาก Trial อื่นของคนเดียวกัน -> {psd_threshold, z, n_null}"""
    key = class_key(t)
    e = _num(t.get("target_psd"))
    scores = t.get("class_scores") or {}
    if _num(scores.get(key)) is not None:
        e = _num(scores.get(key))
    h_t = _harmonics(_components(t))
    vals = []
    for u in trials:
        if u is t or u.get("exclude") or _num(u.get("Freq_base")) == _num(t.get("Freq_base")):
            continue
        v = _num((u.get("class_scores") or {}).get(key))
        if v is None or v <= 0:
            continue
        h_u = _harmonics(_components(u))
        if any(abs(x - y) < HARM_GUARD_HZ for x in h_t for y in h_u):
            continue
        vals.append(math.log(v))
    out = {"psd_threshold": None, "z": None, "n_null": len(vals)}
    if len(vals) < Z_MIN_NULL:
        return out
    mean = sum(vals) / len(vals)
    sd = math.sqrt(sum((v - mean) ** 2 for v in vals) / (len(vals) - 1))
    if sd <= 0:
        return out
    out["psd_threshold"] = round(math.exp(mean + Z_MIN * sd), 6)
    if e is not None and e > 0:
        out["z"] = round((math.log(e) - mean) / sd, 4)
    return out


def snr_threshold(t: Dict[str, Any]) -> Dict[str, Any]:
    """เกณฑ์ SNR ใน Trial เดียวกัน: PSD Threshold = SNR_MIN × Noise (noise_psd จาก ssvep_psd)"""
    noise = _num(t.get("noise_psd"))
    e = _num(t.get("target_psd"))
    snr = _num(t.get("snr"))
    if snr is None and e is not None and noise:
        snr = round(e / noise, 4)
    return {"psd_threshold": round(SNR_MIN * noise, 6) if noise is not None and noise > 0 else None, "snr": snr}


def detection_status(t: Dict[str, Any], threshold: Optional[float] = None) -> str:
    if t.get("exclude"):
        return "Excluded"
    e = _num(t.get("target_psd"))
    f = _num(threshold) if threshold is not None else _num(t.get("psd_threshold"))
    if e is None or f is None or e < 0 or f <= 0:
        return ""
    return "Pass" if e >= f else "No Detection"


def _delta_against(value: float, mx: Optional[float]) -> Optional[float]:
    if mx is None or mx <= 0:
        return None
    return max(0.0, round(1 - value / mx, 10))


def _decide(cands: List[Dict[str, Any]], val_key: str, delta: float, complete: bool, any_valid: bool):
    if not complete:
        return ""
    if not any_valid:
        return "Recalibrate"
    within = [c for c in cands if c["_d"] is not None and c["_d"] <= delta]
    if any(_pref(c.get("preference")) is None for c in within):
        return "รอ Preference"
    if not within:
        return ""
    best_pref = max(_pref(c["preference"]) for c in within)
    top = [c for c in within if _pref(c["preference"]) == best_pref]
    best_val = max(_num(c[val_key]) for c in top)
    ties = [c["StimID"] for c in top if _num(c[val_key]) == best_val]
    return ties[0] if len(ties) == 1 else "Retest: " + " / ".join(ties)


def evaluate_participant(trials: List[Dict[str, Any]], delta: float = DEFAULT_DELTA,
                         locks: Optional[Dict[Any, Dict[str, Any]]] = None) -> Dict[str, Any]:
    """คำนวณคอลัมน์อนุพันธ์ราย Trial + Best Stim (0–6 s, เกณฑ์ ก.) ของผู้เข้าร่วม 1 คน
    คืน {"rows": {TrID: {...}}, "best": {fb: str}, "final": {fb: str}, "locked": {fb: locked_at}}"""
    rows: Dict[int, Dict[str, Any]] = {}
    best: Dict[int, str] = {}
    recal: Dict[int, Dict[str, Any]] = {}
    fallback: Dict[int, Dict[str, Any]] = {}
    by_fb: Dict[int, List[Dict[str, Any]]] = {fb: [] for fb in FREQ_BASES}
    for t in trials:
        fb = int(_num(t.get("Freq_base")) or 0)
        if fb in by_fb:
            by_fb[fb].append(t)

    # Threshold ราย Trial ทั้ง 2 แบบ: SNR (ใน Trial เดียวกัน) และ z (เทียบ Trial อื่นของคนเดียวกัน)
    thr: Dict[int, Dict[str, Any]] = {}
    for t in trials:
        if t.get("class_scores"):
            zt = null_threshold(t, trials)
        else:  # ข้อมูลรุ่นเก่า
            zt = {"psd_threshold": _num(t.get("psd_threshold")), "z": None, "n_null": 0, "legacy": True}
        st = snr_threshold(t)
        active = st if PASS_METHOD == "snr" else zt
        thr[t["TrID"]] = {**zt, "psd_threshold": active["psd_threshold"], "psd_threshold_z": zt["psd_threshold"],
                          "psd_threshold_snr": st["psd_threshold"], "snr": st["snr"],
                          "pass_z": detection_status(t, zt["psd_threshold"] if zt["psd_threshold"] is not None else -1),
                          "pass_snr": detection_status(t, st["psd_threshold"] if st["psd_threshold"] is not None else -1)}

    for fb, group in by_fb.items():
        # ---------- Template Calibration ----------
        stat = {t["TrID"]: detection_status(t, thr[t["TrID"]]["psd_threshold"] if thr[t["TrID"]]["psd_threshold"] is not None else -1)
                for t in group}
        passed = [t for t in group if stat[t["TrID"]] == "Pass"]
        mx = max((_num(t["target_psd"]) for t in passed), default=None)
        cands = []
        for t in group:
            d = _delta_against(_num(t["target_psd"]), mx) if stat[t["TrID"]] == "Pass" else None
            th = thr[t["TrID"]]
            rows[t["TrID"]] = {"detection_status": stat[t["TrID"]], "delta_psd": d,
                               "psd_threshold": th["psd_threshold"], "z": th["z"], "n_null": th["n_null"],
                               "snr": th["snr"], "pass_snr": th["pass_snr"], "pass_z": th["pass_z"],
                               "pass_method": PASS_METHOD}
            if stat[t["TrID"]] == "Pass":
                cands.append({**t, "_d": d})
        complete = sum(1 for s in stat.values() if s in ("Pass", "No Detection", "Excluded")) >= 6
        best[fb] = _decide(cands, "target_psd", delta, complete, bool(passed))
        # ค่าเฉลี่ยทุกรอบ (แสดง/บันทึกเสมอ) + จำนวนรอบ Recalibrate
        for t in group:
            mm, nn = mean_metric(t, trials)
            rows[t["TrID"]].update(metric_mean=mm, n_measure=nn)
        rounds = recal_rounds(group)
        recal[fb] = {"rounds": rounds, "max": MAX_RECAL_ROUNDS, "left": max(0, MAX_RECAL_ROUNDS - rounds)}
        if best[fb] == "Recalibrate" and rounds >= MAX_RECAL_ROUNDS:
            fbk = _fallback(group, trials, delta)
            if fbk:
                best[fb] = fbk["status"]
                if fbk.get("stim"):
                    fallback[fb] = {k: v for k, v in fbk.items() if k != "status"}

        # ---------- Template PSD 2-4-6s ----------
        live = [t for t in group if not t.get("exclude")]
        for key, out in (("psd_0_2", "delta_psd_2s"), ("psd_2_4", "delta_psd_4s"), ("psd_4_6", "delta_psd_6s")):
            vals = [_num(t.get(key)) for t in live]
            m = max((v for v in vals if v is not None), default=None)
            for t in group:
                v = _num(t.get(key))
                rows[t["TrID"]][out] = (None if (t.get("exclude") or v is None or v < 0)
                                       else _delta_against(v, m))

    # ความถี่ที่ล็อกแล้ว: ใช้ผลตามที่ล็อกไว้
    locked: Dict[int, str] = {}
    for key, lk in (locks or {}).items():
        try:
            fb = int(float(key))
        except (TypeError, ValueError):
            continue
        if fb not in by_fb or not isinstance(lk, dict) or not is_final_stim(lk.get("stim")):
            continue
        best[fb] = lk["stim"]
        locked[fb] = lk.get("locked_at") or ""
        if fb in fallback and fallback[fb].get("stim") != lk["stim"]:
            fallback.pop(fb)
        snap = lk.get("rows") or {}
        for t in by_fb[fb]:
            r = snap.get(str(t["TrID"])) or snap.get(t["TrID"])
            if isinstance(r, dict):
                rows[t["TrID"]] = {**rows.get(t["TrID"], {}), **r, "locked": True}

    # Best Stim ที่ใช้จริง = เกณฑ์ตาม PASS_METHOD บนหน้าต่าง 0–6 s
    return {"rows": rows, "best": best, "final": dict(best), "locked": locked,
            "fallback": fallback, "recal": recal}


def measurements(t: Dict[str, Any]) -> List[Dict[str, Any]]:
    """ผลวัดทุกรอบของ Trial (history จากหน้าเว็บ); ข้อมูลรุ่นก่อนที่ไม่มี history = ผลล่าสุดค่าเดียว"""
    h = [m for m in (t.get("history") or []) if isinstance(m, dict)]
    if h:
        return h
    return [{"target_psd": t.get("target_psd"), "class_scores": t.get("class_scores"),
             "snr": t.get("snr"), "noise_psd": t.get("noise_psd")}]


def mean_metric(t: Dict[str, Any], trials: List[Dict[str, Any]], method: Optional[str] = None):
    """ค่าเฉลี่ย z (หรือ SNR) ของทุกรอบที่วัด Trial นี้ -> (mean, n)
    z ของแต่ละรอบเทียบกับ Trial อื่นของคนเดียวกัน (ค่าล่าสุดของ Trial เหล่านั้น) เหมือนเกณฑ์ ก."""
    method = method or PASS_METHOD
    vals = []
    for m in measurements(t):
        u = {**t, "target_psd": m.get("target_psd"), "class_scores": m.get("class_scores"),
             "snr": m.get("snr"), "noise_psd": m.get("noise_psd")}
        v = snr_threshold(u)["snr"] if method == "snr" else (null_threshold(u, trials)["z"] if u.get("class_scores") else None)
        if v is not None:
            vals.append(float(v))
    return (round(sum(vals) / len(vals), 4) if vals else None), len(vals)


def recal_rounds(group: List[Dict[str, Any]]) -> int:
    """จำนวนรอบ Recalibrate ที่ทำครบทั้ง 6 รูปแบบของความถี่นั้นแล้ว (= จำนวนครั้งวัดน้อยสุด − 1)"""
    live = [t for t in group if not t.get("exclude")] or group
    if not live:
        return 0
    return max(0, min(int(_num(t.get("attempts")) or 0) for t in live) - 1)


def _fallback(group, trials, delta):
    """ครบ MAX_RECAL_ROUNDS แล้วยังไม่มี Pass: เลือกรูปแบบที่ z เฉลี่ยทุกรอบสูงสุด
    -> ตัวที่ต่างจากสูงสุดไม่เกิน δ (สัดส่วน) เลือก Preference สูงสุด -> SNR เฉลี่ยสูงสุด"""
    method = PASS_METHOD
    cands = []
    for t in group:
        if t.get("exclude"):
            continue
        m, n = mean_metric(t, trials, method)
        if m is None:
            continue
        snr_m, _ = mean_metric(t, trials, "snr")
        cands.append({"t": t, "m": m, "n": n, "snr": snr_m if snr_m is not None else float("-inf")})
    if not cands:
        return None
    top = max(c["m"] for c in cands)
    within = [c for c in cands if (top > 0 and 1 - c["m"] / top <= delta + 1e-12) or c["m"] == top]
    if any(_pref(c["t"].get("preference")) is None for c in within):
        return {"status": "รอ Preference"}
    best_pref = max(_pref(c["t"]["preference"]) for c in within)
    pick = max((c for c in within if _pref(c["t"]["preference"]) == best_pref), key=lambda c: (c["snr"], c["m"]))
    weak_at = FALLBACK_WEAK_SNR if method == "snr" else FALLBACK_WEAK_Z
    return {"status": pick["t"]["StimID"], "stim": pick["t"]["StimID"], "metric": method, "mean": pick["m"],
            "n_measure": pick["n"], "weak": pick["m"] < weak_at, "weak_threshold": weak_at,
            "ranking": [{"StimID": c["t"]["StimID"], "mean": c["m"], "n": c["n"]}
                        for c in sorted(cands, key=lambda c: -c["m"])]}


def is_final_stim(value: str) -> bool:
    return value in {s[0] for s in STIM_ORDER}
