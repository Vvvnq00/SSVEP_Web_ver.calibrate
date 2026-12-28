"""
services/ssvep_psd.py
คำนวณ PSD / SNR / PSD Threshold สำหรับ Personalized Stimulus Calibration
(PSD ตามวิธีในสคริปต์ FFT_PSD_Classification_SecondEven.m, เกณฑ์ตัดสินแบบ SNR จาก bin รอบข้าง)

ขั้นตอนต่อ 1 Trial (ไม่มีการบันทึก Baseline แยกแล้ว)
  1) สัญญาณ = ค่าเฉลี่ย O1/O2 (โหมด O1O2_avg ของสคริปต์) แล้วลบค่าเฉลี่ย — ช่องสัญญาณ [Pz, O1, O2]
  2) PSD แบบ compute_psd() ของสคริปต์: pwelch, Hamming ยาว len/4 (คู่, ≥256, ≤len),
     overlap 50%, nfft = max(512, 2^nextpow2(len)) — เก็บเป็น µV²/Hz (ไม่แปลง dB, ไม่ Normalize)
  3) คะแนนของคลาส = get_spectrum_features(): ทุกความถี่ในคลาส × ฮาร์มอนิก 1..NUM_HARMONICS
     ที่อยู่ในช่วง FREQ_RANGE หา bin ใกล้สุด ±NEIGHBOR_BINS แล้วใช้ MAX ของช่วงนั้น -> เฉลี่ยทุกฮาร์มอนิก
  4) SNR (Narrow-band SNR): สัญญาณ = คะแนนข้อ 3 ของความถี่เป้าหมาย (หน้าต่าง 0–6 s)
       Noise = ค่าเฉลี่ย PSD ของ bin รอบข้างแต่ละฮาร์มอนิก (พ้น main lobe ≈1.46 Hz ออกไปอีก SNR_RING_HZ)
               ไม่นับ bin ที่ใกล้ฮาร์มอนิกของความถี่ที่กระตุ้นอยู่ -> เฉลี่ยทุกฮาร์มอนิก
       SNR            = PSD Peak / Noise
       PSD Peak       = คะแนนของความถี่เป้าหมาย (µV²/Hz)
       PSD Threshold  = SNR_MIN × Noise (µV²/Hz)  -> Pass (PSD Peak ≥ Threshold) ⇔ SNR ≥ SNR_MIN
       SNR_MIN = 2.5 (≈ 4 dB): สัญญาณสุ่มที่ไม่มีการกระตุ้น 1,500 ครั้ง/ความถี่ ให้ SNR เปอร์เซ็นไทล์ 99 = 1.9–2.4
       (โอกาส Pass ทั้งที่ไม่มีการตอบสนอง < 1%); SSVEP 1 µV ในสัญญาณรบกวน 6 µV ให้ SNR มัธยฐาน ≈ 3.7
  5) PSD 0-2s / 2-4s / 4-6s = คะแนนความถี่เป้าหมายในช่วงแยกละ 2 วินาที (ชีต PSD 2-4-6s ใช้ดูอย่างเดียว)
     Best Stim ตัดสินจากหน้าต่าง 0–6 s ทั้งหมด (PSD Peak + Detection Status)
  6) pred_label = คลาสที่คะแนนสูงสุดในกลุ่มเดียวกัน (เก็บไว้ดูประกอบ ไม่ใช้ตัดสิน)

หมายเหตุพารามิเตอร์: สคริปต์ใช้ Fs 2000 Hz; ระบบนี้ Fs 250 Hz ช่วงความถี่ 4–45 Hz เท่ากับสคริปต์
(สตรีมจาก s3e1_bci_core.py กรอง 4–45 Hz + notch 50/60 Hz) ใช้ค่าเดียวกันทั้ง Stim Calibration และการทดลองจริง
"""
import math
from typing import Dict, List, Optional, Sequence

import numpy as np
from scipy.signal import welch
from scipy.signal.windows import hamming

FS = 250
OCCIPITAL_IDX = [1, 2]          # O1, O2 ตามลำดับช่อง [Pz, O1, O2] (ตัด Fz / ช่องที่ 4 ออกแล้ว)
FREQ_RANGE = (4.0, 45.0)        # ตรงกับสคริปต์ .m และตัวกรอง 4–45 Hz ของ s3e1_bci_core.py
NUM_HARMONICS = 3
NEIGHBOR_BINS = 2
FEATURE = "MAX"                 # MAX | MEAN | SUM (ตามสคริปต์)
STIM_SEC = 6.0
SEGMENTS_SEC = ((0.0, 2.0), (2.0, 4.0), (4.0, 6.0))   # ช่วงแยกละ 2 วินาทีนับจากเริ่มกระตุ้น
MIN_FRACTION = 0.9              # ยอมรับหน้าต่างที่ได้ข้อมูล ≥ 90% (เผื่อ jitter ของ LSL/WebSocket)
N_CLASSES = 5
SNR_RING_HZ = 1.5               # ความกว้างแถบ bin รอบข้าง (Hz) แต่ละด้าน ถัดจาก main lobe ของยอด
SNR_MIN = 2.5                   # เกณฑ์ SNR ขั้นต่ำ (PSD Threshold = SNR_MIN × Noise) ≈ 4 dB

SINGLE_CLASSES = {6: [6.0], 7: [7.0], 8: [8.0], 13: [13.0], 15: [15.0]}
MIX_CLASSES = {6: [6.0, 18.0], 7: [7.0, 14.0], 8: [8.0, 16.0], 13: [13.0, 26.0], 15: [15.0, 7.5]}


def _occipital_mean(window: np.ndarray) -> np.ndarray:
    arr = np.asarray(window, dtype=np.float64)
    if arr.ndim == 1:
        return arr
    idx = [i for i in OCCIPITAL_IDX if i < arr.shape[1]] or [0]
    return arr[:, idx].mean(axis=1)


def welch_win_len(n: int) -> int:
    """ความยาวหน้าต่าง Welch ตามสคริปต์: len/4 ปัดเป็นเลขคู่, ≥256, ≤len"""
    win_len = int(round(n / 4))
    if win_len % 2:
        win_len += 1
    return min(max(win_len, 256), n)


def compute_psd(x: np.ndarray, fs: int = FS):
    """เทียบเท่า compute_psd() ในสคริปต์ MATLAB"""
    x = np.asarray(x, dtype=np.float64).ravel()
    n = len(x)
    win_len = welch_win_len(n)
    noverlap = int(round(win_len / 2))
    nfft = max(512, int(2 ** math.ceil(math.log2(max(n, 1)))))
    # MATLAB hamming(N) = หน้าต่างสมมาตร
    f, pxx = welch(x, fs=fs, window=hamming(win_len, sym=True), nperseg=win_len, noverlap=noverlap,
                   nfft=nfft, detrend=False, scaling="density")
    return f, pxx


def spectrum_feature(freq_components: Sequence[float], f_axis: np.ndarray, p_vals: np.ndarray,
                     feature: str = FEATURE) -> Optional[float]:
    """เทียบเท่า get_spectrum_features() ในสคริปต์ (คืนเฉพาะ feature ที่เลือก)"""
    # สคริปต์ตัดแกนความถี่ให้อยู่ใน freq_range ก่อนหา bin
    keep = (f_axis >= FREQ_RANGE[0]) & (f_axis <= FREQ_RANGE[1])
    f_axis, p_vals = f_axis[keep], p_vals[keep]
    vals = []
    for base in freq_components:
        for h in range(1, NUM_HARMONICS + 1):
            fh = base * h
            if fh < FREQ_RANGE[0] or fh > FREQ_RANGE[1]:
                continue
            idx = int(np.argmin(np.abs(f_axis - fh)))
            lo, hi = max(0, idx - NEIGHBOR_BINS), min(len(p_vals) - 1, idx + NEIGHBOR_BINS)
            lf, lp = f_axis[lo:hi + 1], p_vals[lo:hi + 1]
            if feature == "MEAN":
                vals.append(float(np.mean(lp)))
            elif feature == "SUM":
                vals.append(float(np.trapz(lp, lf)))
            else:
                vals.append(float(np.max(lp)))
    return float(np.mean(vals)) if vals else None


def neighbor_noise(freq_components: Sequence[float], f_axis: np.ndarray, p_vals: np.ndarray,
                   n_samples: int, fs: int = FS) -> Optional[float]:
    """Noise = ค่าเฉลี่ย PSD ของ bin รอบข้างแต่ละฮาร์มอนิก แล้วเฉลี่ยทุกฮาร์มอนิก

    ช่วง bin รอบข้าง = ห่างจากฮาร์มอนิก gap ถึง gap + SNR_RING_HZ (ทั้งสองข้าง)
      gap = ครึ่งความกว้าง main lobe ของ Hamming (2·Fs/win_len) × 1.1 -> 6 s: ≈1.46 Hz
      (bin ที่ใกล้กว่านี้ยังมีพลังงานรั่ว (leakage) จากยอดเป้าหมาย จะทำให้ Noise สูงเกินจริง)
    ไม่นับ bin ที่อยู่ในระยะ gap ของฮาร์มอนิกใด ๆ ของความถี่ที่กระตุ้นอยู่ (เช่น Mix 15 + 7.5)
    """
    gap = 1.1 * 2.0 * fs / max(welch_win_len(n_samples), 1)
    present = [b * h for b in freq_components for h in range(1, NUM_HARMONICS + 1)]
    vals = []
    for base in freq_components:
        for h in range(1, NUM_HARMONICS + 1):
            fh = base * h
            if fh < FREQ_RANGE[0] or fh > FREQ_RANGE[1]:
                continue
            dist = np.abs(f_axis - fh)
            mask = (dist >= gap) & (dist <= gap + SNR_RING_HZ) & (f_axis >= FREQ_RANGE[0]) & (f_axis <= FREQ_RANGE[1])
            for x in present:
                mask &= np.abs(f_axis - x) >= gap
            if mask.any():
                vals.append(float(np.mean(p_vals[mask])))
    return float(np.mean(vals)) if vals else None


def wolpaw_itr(p: float, n: int = N_CLASSES, t_sec: float = STIM_SEC) -> float:
    """ITR (bits/min) แบบ Wolpaw"""
    if p <= 1.0 / n:
        return 0.0
    bits = math.log2(n)
    if p < 1.0:
        bits += p * math.log2(p) + (1 - p) * math.log2((1 - p) / (n - 1))
    return bits * 60.0 / t_sec


def _round(x: Optional[float], nd: int = 6) -> Optional[float]:
    if x is None or not np.isfinite(x):
        return None
    return round(float(x), nd)


def _classes_for(freq_type: str) -> Dict[int, List[float]]:
    return MIX_CLASSES if str(freq_type).lower().startswith("mix") else SINGLE_CLASSES


def analyze_calibration_trial(window: np.ndarray, freq_base: float, freq_type: str = "Fundamental",
                              fs: int = FS) -> Dict[str, object]:
    sig_all = _occipital_mean(window)
    fb = int(round(float(freq_base)))
    classes = _classes_for(freq_type)
    out: Dict[str, object] = {"target_psd": None, "psd_threshold": None, "pred_label": None,
                              "psd_0_2": None, "psd_2_4": None, "psd_4_6": None,
                              "noise_psd": None, "snr": None,
                              "n_samples": int(len(sig_all))}
    if fb not in classes:
        return out

    for key, (t0, t1) in zip(("psd_0_2", "psd_2_4", "psd_4_6"), SEGMENTS_SEC):
        n = int((t1 - t0) * fs)
        seg = sig_all[int(t0 * fs):int(t1 * fs)]
        if len(seg) < MIN_FRACTION * n:
            continue
        seg = seg - seg.mean()
        f, p = compute_psd(seg, fs)
        out[key] = _round(spectrum_feature(classes[fb], f, p))

    n6 = int(STIM_SEC * fs)
    seg = sig_all[:n6]
    if len(seg) >= MIN_FRACTION * n6:
        seg = seg - seg.mean()
        f, p = compute_psd(seg, fs)
        scores = {k: spectrum_feature(v, f, p) for k, v in classes.items()}
        target = scores.get(fb)
        noise = neighbor_noise(classes[fb], f, p, len(seg), fs)
        pred = max((k for k in scores if scores[k] is not None), key=lambda k: scores[k], default=None)
        out["target_psd"] = _round(target)
        out["pred_label"] = pred
        # คะแนนทุกคลาส (F6..F15 = ความถี่เดี่ยว, M6..M15 = ผสม) ของหน้าต่าง 0–6 s
        #  -> ใช้เป็นค่าอ้างอิงของ Trial อื่น ในเกณฑ์ ก. (calibration_logic.null_threshold)
        out["class_scores"] = class_scores_all(f, p)
        if target is not None and noise is not None and noise > 0:
            out["noise_psd"] = _round(noise)        # เก็บไว้ดูประกอบ (เกณฑ์ SNR เดิม)
            out["snr"] = _round(target / noise, 4)
        # PSD Threshold คำนวณตอนประเมิน (ต้องใช้ Trial อื่นของคนเดียวกัน) จึงไม่เก็บที่นี่
    return out


def class_scores_all(f_axis: np.ndarray, p_vals: np.ndarray) -> Dict[str, Optional[float]]:
    out: Dict[str, Optional[float]] = {}
    for prefix, classes in (("F", SINGLE_CLASSES), ("M", MIX_CLASSES)):
        for fb, comps in classes.items():
            out[f"{prefix}{fb}"] = _round(spectrum_feature(comps, f_axis, p_vals))
    return out


def synthesize_window(seconds: float, freqs: List[float], amp_uv: float = 2.0,
                      noise_uv: float = 6.0, fs: int = FS, seed: Optional[int] = None) -> np.ndarray:
    """สร้างสัญญาณจำลอง 4 ช่อง (สำหรับทดสอบระบบเมื่อไม่มีหมวก EEG เท่านั้น)"""
    rng = np.random.default_rng(seed)
    t = np.arange(int(seconds * fs)) / fs
    base = sum(amp_uv * np.sin(2 * np.pi * f * t + rng.uniform(0, 2 * np.pi)) for f in freqs) if freqs else 0.0
    out = np.zeros((len(t), 3))   # [Pz, O1, O2]
    for ch in range(3):
        gain = 1.0 if ch in OCCIPITAL_IDX else 0.3
        out[:, ch] = gain * base + rng.normal(0, noise_uv, len(t))
    return out
