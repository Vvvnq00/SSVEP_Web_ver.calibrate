"""
Online EEG fatigue indicator (experimental) for SSVEP_Web.

Feature : O1_Alpha_Beta_Ratio_Skewness (CWT amor, Fs 250 Hz, stimulation 7-13 s) - shown
Logged  : O1_Beta_Gamma_Ratio_Skewness, O2_Pz_AbsDiff_Beta_Skewness,
          O1O2_AVG_Alpha_Beta_Ratio_Entropy - computed and saved only, never shown
Label   : FS_OriginalStep2Class (mental fatigue; 1-2 = Low, 3-5 = High)
Needs   : cwt_py.py (validated against MATLAB Code 01) and the .json settings file.

Pipeline per participant / session
  stream  : raw O1 (Unicorn, uV, mastoid reference). If a Cz channel is recorded,
            pass O1 - Cz to match the offline BIOPAC reference; otherwise pass O1 only
            and keep reference="O1-mastoid ..." so the export records the mismatch.
            -> (2026-12-28) BIOPAC-like causal IIR (HP 2 + LP 40 Hz) REMOVED
            -> Butterworth 1-45 Hz order 4 (zero-phase, sosfiltfilt) + iirnotch 50 Hz, Q 35 (filtfilt)
  trial   : cut 13 s from the trial marker -> quality check -> feature on 7-13 s
            -> subtract feature of the block's baseline trial (first good trial of the block)
               SSVEP_Web: block = baseline group of 30 trials (trials 1-30, 31-60 of a condition)
            -> prior running z-score (k = 50) -> clip
  rating  : every 5 trials the participant rates mental + eye fatigue (1-5)
            -> EEG level = mean z of the last 10 valid trials
            -> objective flags: EEG "มาก", SSVEP SNR drop vs block start, PERCLOS >= 0.5
               SSVEP_Web: SNR of each trial / reference SNR of the SAME frequency (first valid
               trial of that frequency in the block), mean ratio < 0.80 -> flag
            -> rest advised if a rating >= 4, OR >= 2 of 3 objective flags at 2 consecutive ratings
  export  : Excel with Trials / Ratings / Summary (agreement metrics) / Settings
"""
from __future__ import annotations

import json
from dataclasses import dataclass, field

import numpy as np
import pandas as pd
from scipy.signal import butter, filtfilt, iirnotch, sosfilt, sosfilt_zi, sosfiltfilt

from cwt_py import MAIN_FEATURE, LOGGED_FEATURES, compute_features

FS = 250
TRIAL_S = 13
STIM_START_S, STIM_END_S = 7, 13

# Quality thresholds on the filtered 13-s O1 signal (uV). Tune after the first sessions.
PTP_MAX_UV = 150.0      # blink / movement artefact
SD_MIN_UV = 0.5         # flat line / electrode off
MID_ZONE_Z = 0.25       # +- band around the decision threshold shown as "กลาง"

# Objective indicators (2 of 3 must flag fatigue at 2 consecutive rating points)
EEG_WINDOW_TRIALS = 10  # EEG level = mean z of the last 10 valid trials (offline LOSO: BA 60.3 %)
PERCLOS_LOW_ALERT = 0.5 # mean PERCLOS since last rating >= 0.5 -> low alertness (user rule)
# PERCLOS is given once per rating period: the fraction of eye-closed time (by the
# calibrated closure threshold) since the previous rating (5 trials, about 1 min).
# The PERCLOS calibration sets the closure threshold only, so the alert baseline is the
# first rating period of the session (not reset per block).
PERCLOS_MIN_RISE = 0.10 # PROVISIONAL: "เริ่มตื่นตัวลดลง" if PERCLOS >= baseline + 0.10
SSVEP_REF_TRIALS = 5    # (not used since SSVEP_Web per-frequency reference: 1 round = 5 trials = 5 frequencies)
SSVEP_DROP = 0.20       # PROVISIONAL: flag if SNR falls > 20 % below the block reference
OBJ_MIN_FLAGS = 2
OBJ_CONSECUTIVE = 2


class BiopacLikeFilter:
    """Causal, stateful HP 2 Hz + LP 40 Hz biquads (Q = 0.707 -> Butterworth order 2).
    Kept for reference only: no longer used by SSVEP_Web (removed 2026-12-28)."""

    def __init__(self, fs: int = FS):
        self.sos = np.vstack([
            butter(2, 2.0, btype="highpass", fs=fs, output="sos"),
            butter(2, 40.0, btype="lowpass", fs=fs, output="sos"),
        ])
        self.zi = None

    def __call__(self, chunk: np.ndarray) -> np.ndarray:
        chunk = np.asarray(chunk, float)
        if self.zi is None:
            self.zi = sosfilt_zi(self.sos) * chunk[0]
        y, self.zi = sosfilt(self.sos, chunk, zi=self.zi)
        return y


# Zero-phase post-filter applied to each cut (padded) segment.
# 2026-12-28: band changed 4-45 Hz -> 1-45 Hz and the BIOPAC-like IIR stage removed (researcher's decision).
OFFLINE_BP_HZ = (1.0, 45.0)
OFFLINE_BP_ORDER = 4
NOTCH_HZ, NOTCH_Q = 50.0, 35.0          # MATLAB iirnotch(wo, bw=wo/35)  ==  SciPy iirnotch(50, Q=35)


class OfflineZeroPhaseFilter:
    """Butterworth 1-45 Hz (order 4, zero-phase) -> notch 50 Hz Q 35 (filtfilt).
    The band-pass uses second-order sections (sosfiltfilt): with a 1 Hz edge at Fs 250 Hz the
    (b, a) form is numerically fragile; the magnitude response is the same Butterworth design.
    Use on a padded segment so the filter edges fall outside the analysed window."""

    def __init__(self, fs: int = FS):
        self.sos = butter(OFFLINE_BP_ORDER, list(OFFLINE_BP_HZ), btype="bandpass", fs=fs, output="sos")
        self.bn, self.an = iirnotch(NOTCH_HZ, NOTCH_Q, fs=fs)

    def __call__(self, x: np.ndarray) -> np.ndarray:
        x = np.asarray(x, float)
        x = x - np.nanmean(x, axis=0, keepdims=True)      # remove the Unicorn DC offset before filtering
        y = sosfiltfilt(self.sos, x, axis=0, padtype="odd", padlen=min(x.shape[0] - 1, 3 * FS))
        return filtfilt(self.bn, self.an, y, axis=0, padtype="odd",
                        padlen=3 * (max(len(self.an), len(self.bn)) - 1))


class PriorRunningZ:
    """Running z-score shrunk toward the offline prior (k pseudo-trials)."""

    def __init__(self, prior_mean: float, prior_sd: float, k: int = 50):
        self.pm, self.psd, self.k = prior_mean, prior_sd, k
        self.n, self.mean, self.M2 = 0, 0.0, 0.0

    def transform(self, x: float) -> float:
        self.n += 1
        d = x - self.mean
        self.mean += d / self.n
        self.M2 += d * (x - self.mean)
        w = self.n / (self.n + self.k)
        mu = w * self.mean + (1 - w) * self.pm
        dof = max(self.n - 1, 0)
        sd_own2 = self.M2 / dof if dof else 0.0
        sd = np.sqrt((dof * sd_own2 + self.k * self.psd ** 2) / (dof + self.k))
        return (x - mu) / (sd if sd > 0 else 1.0)


def level_from_z(z_mean: float, thr: float, high_below: bool = True) -> str:
    if not np.isfinite(z_mean):
        return "ไม่มีข้อมูล"
    d = (thr - z_mean) if high_below else (z_mean - thr)   # d > 0 -> toward High fatigue
    if d > MID_ZONE_Z:
        return "มาก"
    if d < -MID_ZONE_Z:
        return "น้อย"
    return "กลาง"


def advice(mental: int, eye: int, eeg_level: str, objective_alert: bool, n_flags: int,
           n_available: int) -> str:
    worst = max(mental, eye)
    obj_txt = f"ตัวชี้วัดเชิงวัตถุชี้ว่าล้า {n_flags}/{n_available} ตัว"
    if worst >= 4 and objective_alert:
        return f"ควรพัก — ทั้งคะแนนของคุณและ{obj_txt} ต่อเนื่อง"
    if worst >= 4:
        return "ควรพัก — คุณรายงานว่าล้ามาก"
    if objective_alert:
        return f"ควรพัก — {obj_txt} ต่อเนื่อง แม้คุณยังไม่รู้สึกล้ามาก"
    if n_flags >= OBJ_MIN_FLAGS:
        return f"เริ่มล้า — {obj_txt} ถ้ายังเป็นแบบนี้ในรอบถัดไปจะแนะนำให้พัก"
    if worst == 3:
        return ("เริ่มล้า — ลองพักสั้น ๆ ถ้ารู้สึกไม่ไหว" if n_flags >= 1
                else "ล้าปานกลาง — ไปต่อได้ คอยสังเกตตัวเอง")
    return (f"ไปต่อได้ — {obj_txt} ลองประเมินตัวเองอีกครั้งในรอบถัดไป" if n_flags >= 1
            else "ไปต่อได้")


@dataclass
class OnlineFatigueSession:
    settings_json: str
    participant: str = ""
    reference: str = "O1-mastoid (Unicorn hardware reference; offline model used O1-Cz)"
    trials: list = field(default_factory=list)
    ratings: list = field(default_factory=list)

    def __post_init__(self):
        cfg = json.load(open(self.settings_json, encoding="utf-8"))
        self.cfg = cfg
        self.thr = cfg["threshold_z"]
        self.high_below = cfg["high_side"] == "below threshold"
        prm = {MAIN_FEATURE: {k: cfg[k] for k in
                              ("prior_mean_original", "prior_sd_original", "clip_low", "clip_high")}}
        prm.update(cfg.get("logged_features", {}))
        self.params = prm
        self.rz = {f: PriorRunningZ(p["prior_mean_original"], p["prior_sd_original"], k=50)
                   for f, p in prm.items()}
        self.baseline = {}            # block_id -> {feature: baseline value}
        self._since_rating = []       # z of the main feature since last rating
        self._z_history = []          # all valid main-feature z (for the 10-trial window)
        self._ssvep_ref = {}          # block_id -> {frequency key: reference SNR} (first valid trial)
        self._ssvep_since = []        # (block_id, SNR / reference SNR of the same frequency)
        self._perclos_base = None     # PERCLOS of the first rating period (alert baseline)
        self._prev_obj_alert_flags = 0
        self._last_rating_block = None

    @staticmethod
    def _quality(x):
        if x is None:
            return "missing"
        x = np.asarray(x, float)
        if x.size < TRIAL_S * FS:
            return "short_signal"
        ptp, sd = np.ptp(x), np.std(x)
        if ptp > PTP_MAX_UV:
            return f"artefact_ptp_{ptp:.0f}uV"
        if sd < SD_MIN_UV:
            return "flat_signal"
        return "OK"

    # ---------------------------------------------------------------- trials
    def process_trial(self, channels: dict, block_id: str, trial_no: int,
                      stim_label: str = "", ssvep_snr: float | None = None,
                      ssvep_key: str | None = None) -> dict:
        """channels = {"O1": ..., "O2": ..., "Pz": ...}: filtered 13-s signals (uV) from the marker.
        Only O1 drives the display; O2/Pz are used for the logged features."""
        q = {ch: self._quality(channels.get(ch)) for ch in ("O1", "O2", "Pz")}
        rec = {"Participant": self.participant, "Block": block_id, "Trial": trial_no,
               "Stimulus": stim_label, "Quality_O1": q["O1"], "Quality_O2": q["O2"],
               "Quality_Pz": q["Pz"], "Is_baseline": False}
        for f in self.params:
            rec.update({f"{f}_raw": np.nan, f"{f}_delta": np.nan, f"{f}_z": np.nan})
        for ch in ("O1", "O2", "Pz"):
            x = channels.get(ch)
            rec[f"PTP_{ch}_uV"] = (float(np.ptp(np.asarray(x, float))) if x is not None and np.size(x) else np.nan)
        rec["Clipped"] = False
        rec["SSVEP_SNR"] = np.nan if ssvep_snr is None else float(ssvep_snr)
        rec["SSVEP_Freq"] = ssvep_key or stim_label
        rec["SSVEP_Ref_SNR"], rec["SSVEP_Ratio"], rec["SSVEP_Is_ref"] = np.nan, np.nan, False
        if ssvep_snr is not None and np.isfinite(ssvep_snr) and ssvep_snr > 0:
            refs = self._ssvep_ref.setdefault(block_id, {})
            key = ssvep_key or stim_label or "?"
            if key not in refs:                           # first valid trial of this frequency
                refs[key] = float(ssvep_snr)
                rec["SSVEP_Is_ref"] = True
            else:
                ratio = float(ssvep_snr) / refs[key]
                self._ssvep_since.append((block_id, ratio))
                rec["SSVEP_Ratio"] = ratio
            rec["SSVEP_Ref_SNR"] = refs[key]
        if q["O1"] == "OK":
            win = lambda ch: (np.asarray(channels[ch], float)[STIM_START_S * FS:STIM_END_S * FS]
                              if q[ch] == "OK" else None)
            o2, pz = win("O2"), win("Pz")
            feats = compute_features(win("O1"), o2, pz if o2 is not None else None, FS)
            for f, v in feats.items():
                rec[f"{f}_raw"] = v
            if not np.isfinite(feats[MAIN_FEATURE]):
                rec["Quality_O1"] = "feature_nan"
            elif block_id not in self.baseline:          # first good trial of the block
                self.baseline[block_id] = feats
                rec["Is_baseline"] = True
            else:
                base = self.baseline[block_id]
                for f, v in feats.items():
                    if not (np.isfinite(v) and np.isfinite(base.get(f, np.nan))):
                        continue
                    d = v - base[f]
                    z = self.rz[f].transform(d)
                    lo, hi = self.params[f]["clip_low"], self.params[f]["clip_high"]
                    zc = float(np.clip(z, lo, hi))
                    rec[f"{f}_delta"], rec[f"{f}_z"] = d, zc
                    if f == MAIN_FEATURE:
                        rec["Clipped"] = bool(zc != z)
                        self._since_rating.append(zc)
                        self._z_history.append(zc)
        self.trials.append(rec)
        return rec

    # --------------------------------------------------------------- ratings
    def record_rating(self, mental: int, eye: int, after_trial: int, block_id: str,
                      perclos: float | None = None) -> dict:
        """perclos = fraction of eye-closed time since the previous rating (0-1), or None."""
        # EEG: mean z of the last EEG_WINDOW_TRIALS valid trials
        win = self._z_history[-EEG_WINDOW_TRIALS:]
        z_mean = float(np.mean(win)) if win else np.nan
        lvl = level_from_z(z_mean, self.thr, self.high_below)
        flags = {"EEG": lvl == "มาก" if win else None}
        # SSVEP: mean of (SNR / reference SNR of the same frequency) since last rating
        ss = [v for b, v in self._ssvep_since if b == block_id]
        ss_mean = float(np.mean(ss)) if ss else np.nan
        ss_ref = float(len(self._ssvep_ref.get(block_id, {})))   # number of frequencies with a reference
        flags["SSVEP"] = bool(ss_mean < (1 - SSVEP_DROP)) if np.isfinite(ss_mean) else None
        # PERCLOS: mean since last rating
        pc_mean = float(perclos) if perclos is not None and np.isfinite(perclos) else np.nan
        if self._perclos_base is None and np.isfinite(pc_mean):
            self._perclos_base = pc_mean                   # first period = alert baseline
            pc_is_base = True
        else:
            pc_is_base = False
        pb_mean = self._perclos_base if self._perclos_base is not None else np.nan
        pc_personal_thr = pb_mean + PERCLOS_MIN_RISE if np.isfinite(pb_mean) else np.nan
        if np.isfinite(pc_mean):
            pc_low_alert = pc_mean >= PERCLOS_LOW_ALERT
            pc_dropping = (not pc_is_base) and pc_mean >= pc_personal_thr
            flags["PERCLOS"] = bool(pc_low_alert or pc_dropping)
            pc_state = ("ตื่นตัวต่ำ" if pc_low_alert else
                        "เริ่มตื่นตัวลดลง" if pc_dropping else
                        "ค่าตั้งต้น" if pc_is_base else "ปกติ")
        else:
            flags["PERCLOS"] = None
            pc_state = "ไม่มีข้อมูล"
        available = [k for k, v in flags.items() if v is not None]
        n_flags = sum(bool(flags[k]) for k in available)
        now = n_flags >= OBJ_MIN_FLAGS
        if block_id != self._last_rating_block:          # new block (e.g. after a rest)
            self._prev_obj_alert_flags = 0
            self._last_rating_block = block_id
        streak = self._prev_obj_alert_flags + 1 if now else 0
        objective_alert = streak >= OBJ_CONSECUTIVE
        self._prev_obj_alert_flags = streak
        rec = {"Participant": self.participant, "Block": block_id, "After_trial": after_trial,
               "Mental_1to5": mental, "Eye_1to5": eye,
               "N_valid_trials_since_rating": len(self._since_rating),
               "EEG_Z_mean_last10": z_mean, "EEG_level": lvl, "EEG_flag": flags["EEG"],
               "SSVEP_Ratio_mean": ss_mean, "SSVEP_N_ref_freqs": ss_ref, "SSVEP_flag": flags["SSVEP"],
               "PERCLOS_mean": pc_mean, "PERCLOS_baseline": pb_mean,
               "PERCLOS_personal_thr": pc_personal_thr, "PERCLOS_state": pc_state,
               "PERCLOS_flag": flags["PERCLOS"],
               "Objective_flags": n_flags, "Objective_available": len(available),
               "Objective_alert": objective_alert,
               "Advice": advice(mental, eye, lvl, objective_alert, n_flags, len(available))}
        self.ratings.append(rec)
        self._since_rating, self._ssvep_since = [], []
        return rec

    # ---------------------------------------------------------------- export
    def summary(self) -> pd.DataFrame:
        r = pd.DataFrame(self.ratings)
        rows = []
        if r.empty:
            return pd.DataFrame([{"Metric": "Rating points", "Value": 0}])
        v = r[r.EEG_level != "ไม่มีข้อมูล"].copy()
        v["EEG_Z_mean"] = v["EEG_Z_mean_last10"]
        rows.append(("Rating points", len(r)))
        rows.append(("Rating points with EEG", len(v)))
        t = pd.DataFrame(self.trials)
        rows.append(("Trials total", len(t)))
        rows.append(("Trials rejected (O1 quality)", int((t.Quality_O1 != "OK").sum())))
        rows.append(("Trials clipped", int(t.Clipped.sum())))
        rows.append(("Rating points with objective alert", int(r.Objective_alert.sum())))
        rows.append(("Rest advised (any reason)", int(r.Advice.str.startswith("ควรพัก").sum())))
        if len(v):
            self_hi = (v.Mental_1to5 >= 3).astype(int)                 # same split as FS 2-class
            eeg_hi = (v.EEG_Z_mean < self.thr) if self.high_below else (v.EEG_Z_mean > self.thr)
            eeg_hi = eeg_hi.astype(int)
            agree = float((self_hi == eeg_hi).mean())
            rows.append(("Agreement 2-class (%)", round(agree * 100, 1)))
            kappa = _cohen_kappa(self_hi.values, eeg_hi.values)
            rows.append(("Cohen kappa 2-class", round(kappa, 3) if np.isfinite(kappa) else "n/a"))
            ba = _balanced_accuracy(self_hi.values, eeg_hi.values)
            rows.append(("BA vs mental rating (%)", round(ba * 100, 1) if np.isfinite(ba) else "n/a (one class)"))
            if v.Mental_1to5.nunique() > 1:
                rho = v[["Mental_1to5", "EEG_Z_mean"]].corr(method="spearman").iloc[0, 1]
                rows.append(("Spearman mental vs EEG z (expected < 0)", round(rho, 3)))
            t_ok = t[t[f"{MAIN_FEATURE}_z"].notna()]
            for f in LOGGED_FEATURES:
                rows.append((f"Logged {f}: valid trials", int(t_ok[f"{f}_z"].notna().sum())))
            ct = pd.crosstab(self_hi.map({0: "Self Low", 1: "Self High"}),
                             eeg_hi.map({0: "EEG Low", 1: "EEG High"}))
            for i in ct.index:
                for j in ct.columns:
                    rows.append((f"Count {i} / {j}", int(ct.loc[i, j])))
        return pd.DataFrame(rows, columns=["Metric", "Value"])

    def export_excel(self, path: str) -> None:
        settings = pd.DataFrame(
            [(k, json.dumps(v, ensure_ascii=False) if isinstance(v, (list, dict)) else v)
             for k, v in self.cfg.items()] +
            [("PTP_MAX_UV", PTP_MAX_UV), ("SD_MIN_UV", SD_MIN_UV), ("MID_ZONE_Z", MID_ZONE_Z),
             ("EEG_WINDOW_TRIALS", EEG_WINDOW_TRIALS), ("PERCLOS_LOW_ALERT", PERCLOS_LOW_ALERT),
             ("PERCLOS input", "fraction of eye-closed time since previous rating"),
             ("PERCLOS baseline", "first rating period of the session"),
             ("PERCLOS personal rule (provisional)", f"baseline + {PERCLOS_MIN_RISE}"),
             ("SSVEP reference", "first valid trial of each frequency in the block (per-frequency ratio)"),
             ("SSVEP_DROP (provisional)", SSVEP_DROP),
             ("Objective rule", f">= {OBJ_MIN_FLAGS} of 3 flags at {OBJ_CONSECUTIVE} consecutive ratings"),
             ("Reference", self.reference),
             ("Filter", "Butterworth 1-45 Hz order 4 zero-phase -> notch 50 Hz Q 35 filtfilt (no BIOPAC-like IIR)")],
            columns=["Item", "Value"])
        with pd.ExcelWriter(path) as w:
            pd.DataFrame(self.trials).to_excel(w, sheet_name="Trials", index=False)
            pd.DataFrame(self.ratings).to_excel(w, sheet_name="Ratings", index=False)
            self.summary().to_excel(w, sheet_name="Summary", index=False)
            settings.to_excel(w, sheet_name="Settings", index=False)


def _cohen_kappa(a, b):
    po = np.mean(a == b)
    pe = np.mean(a) * np.mean(b) + (1 - np.mean(a)) * (1 - np.mean(b))
    return (po - pe) / (1 - pe) if pe < 1 else np.nan


def _balanced_accuracy(y, p):
    if len(np.unique(y)) < 2:
        return np.nan
    return np.mean([np.mean(p[y == c] == c) for c in (0, 1)])
