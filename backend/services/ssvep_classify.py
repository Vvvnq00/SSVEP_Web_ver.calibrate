"""
services/ssvep_classify.py
จำแนกเป้าหมาย SSVEP 1 Trial ด้วย 4 วิธี ตามสคริปต์ที่ผู้วิจัยแนบมา
  - PSD, FFT   : FFT_PSD_Classification_SecondEven.m   (get_spectrum_features, feature = MAX)
  - CCA, FBCCA : CCA_FBCCA_Classification_SecondEven.m (preprocess_for_cca, cca_score_safe, FBCCA sub-band)

การใช้งานในระบบ
  - Feedback ในการทดลองจริงใช้ผล PSD (วิธีเดียวกับตอน Stim Calibration) — FEEDBACK_METHOD
  - FFT / CCA / FBCCA คำนวณทุก Trial เพื่อบันทึกเปรียบเทียบในไฟล์ Excel เท่านั้น (ไม่ใช้ตัดสิน Feedback)
  - สัญญาณ = ค่าเฉลี่ย O1/O2 (โหมด O1O2_avg ของสคริปต์) เหมือน Stim Calibration
  - ช่วงความถี่ 4–45 Hz (ssvep_psd.FREQ_RANGE) ตรงกับตัวกรองของ s3e1_bci_core.py
  - หน้าต่าง = ช่วงกระตุ้นทั้งหมดตามค่า "กระตุ้น (วิ)" ที่กรอกในการ์ดควบคุมชุดการทดลอง

ความต่างจากสคริปต์ (โดยเจตนา)
  - PSD ใช้หน่วย µV²/Hz (ไม่แปลง dB) ให้ตรงกับตอน Calibrate
  - Fs = 250 Hz (สคริปต์ 2000 Hz)
"""
from typing import Dict, List, Optional, Sequence

import numpy as np
from scipy.signal import butter, filtfilt, iirnotch, detrend

try:  # import แบบ package (main.py) หรือแบบโมดูลเดี่ยว (ทดสอบ)
    from services import ssvep_psd as P
except Exception:  # pragma: no cover
    import ssvep_psd as P

FS = P.FS
FREQ_RANGE = P.FREQ_RANGE
NUM_HARMONICS = P.NUM_HARMONICS
FB_LOW_EDGES = [4, 6, 8, 10, 12, 14]
FB_HIGH_EDGE = 45.0
FB_WEIGHTS = np.array([(n ** -1.25) + 0.25 for n in range(1, len(FB_LOW_EDGES) + 1)])
METHODS = ("PSD", "FFT", "CCA", "FBCCA")
FEEDBACK_METHOD = "PSD"


# ------------------------------------------------------------------ spectrum (PSD / FFT)
def compute_fft(x: np.ndarray, fs: int = FS):
    """เทียบเท่า compute_fft() ในสคริปต์: แอมพลิจูดด้านเดียว"""
    x = np.asarray(x, dtype=np.float64).ravel()
    L = len(x)
    p2 = np.abs(np.fft.fft(x) / L)
    p1 = p2[: L // 2 + 1].copy()
    if len(p1) > 2:
        p1[1:-1] *= 2
    f = fs * np.arange(L // 2 + 1) / L
    return f, p1


def _spectrum_score(kind: str, x: np.ndarray, comps: Sequence[float], fs: int = FS) -> Optional[float]:
    f, p = (P.compute_psd(x, fs) if kind == "PSD" else compute_fft(x, fs))
    return P.spectrum_feature(comps, f, p)


# ------------------------------------------------------------------ CCA / FBCCA
def _filtfilt_safe(b, a, x):
    padlen = 3 * (max(len(a), len(b)) - 1)
    if len(x) <= padlen:
        return None
    return filtfilt(b, a, x)


def preprocess_for_cca(x: np.ndarray, fs: int = FS) -> Optional[np.ndarray]:
    """เทียบเท่า preprocess_for_cca(): detrend → ลบค่าเฉลี่ย → Butterworth 4 bandpass 4–45 Hz → notch 50 Hz"""
    x = np.asarray(x, dtype=np.float64).ravel()
    if len(x) < 10:
        return None
    x = np.nan_to_num(x)
    x = detrend(x)
    x = x - x.mean()
    b, a = butter(4, [FREQ_RANGE[0] / (fs / 2), FREQ_RANGE[1] / (fs / 2)], btype="band")
    y = _filtfilt_safe(b, a, x)
    if y is not None:
        x = y
    if fs / 2 > 50:
        bn, an = iirnotch(50.0, 35.0, fs)   # MATLAB: wo = 50/(Fs/2), bw = wo/35  -> Q = 35
        y = _filtfilt_safe(bn, an, x)
        if y is not None:
            x = y
    return x


def build_reference_matrix(f0: float, n: int, fs: int = FS, num_harmonics: int = NUM_HARMONICS) -> np.ndarray:
    t = np.arange(n) / fs
    cols = []
    for h in range(1, num_harmonics + 1):
        cols += [np.sin(2 * np.pi * f0 * h * t), np.cos(2 * np.pi * f0 * h * t)]
    Y = np.column_stack(cols)
    Y = Y - Y.mean(axis=0)
    q, _ = np.linalg.qr(Y)
    return q


def cca_score_safe(x: np.ndarray, Y: np.ndarray) -> Optional[float]:
    """เทียบเท่า cca_score_safe(): X = [x, gradient(x)] → ค่าสหสัมพันธ์ Canonical สูงสุด"""
    x = np.asarray(x, dtype=np.float64).ravel()
    if len(x) == 0 or Y.shape[0] != len(x):
        return None
    X = np.column_stack([x, np.gradient(x)])
    X = X - X.mean(axis=0)
    X = X[:, X.std(axis=0, ddof=1) > 1e-12]
    Y = Y[:, Y.std(axis=0, ddof=1) > 1e-12]
    if X.shape[1] == 0 or Y.shape[1] == 0:
        return None
    qx, _ = np.linalg.qr(X)
    qy, _ = np.linalg.qr(Y)
    try:
        return float(np.max(np.linalg.svd(qx.T @ qy, compute_uv=False)))
    except np.linalg.LinAlgError:
        return None


def _mean_valid(vals: List[Optional[float]]) -> Optional[float]:
    v = [x for x in vals if x is not None and np.isfinite(x)]
    return float(np.mean(v)) if v else None


def score_cca(x: np.ndarray, comps: Sequence[float], fs: int = FS) -> Optional[float]:
    return _mean_valid([cca_score_safe(x, build_reference_matrix(f0, len(x), fs)) for f0 in comps])


def bandpass_safe(x: np.ndarray, fl: float, fh: float, fs: int = FS) -> Optional[np.ndarray]:
    if fl <= 0 or fh >= fs / 2 or fl >= fh:
        return None
    b, a = butter(4, [fl / (fs / 2), fh / (fs / 2)], btype="band")
    return _filtfilt_safe(b, a, x)


def fbcca_subbands(x: np.ndarray, fs: int = FS) -> List[Optional[np.ndarray]]:
    return [bandpass_safe(x, fl, FB_HIGH_EDGE, fs) for fl in FB_LOW_EDGES]


def score_fbcca(subbands: List[Optional[np.ndarray]], comps: Sequence[float], fs: int = FS) -> Optional[float]:
    rho = []
    for xs in subbands:
        rho.append(None if xs is None else score_cca(xs, comps, fs))
    valid = [i for i, r in enumerate(rho) if r is not None]
    if not valid:
        return None
    return float(sum(FB_WEIGHTS[i] * rho[i] ** 2 for i in valid))


# ------------------------------------------------------------------ main entry
def occipital_signal(window: np.ndarray) -> np.ndarray:
    return P._occipital_mean(window)


def classify_window(window: np.ndarray, classes: Dict[str, Sequence[float]], fs: int = FS) -> Dict[str, Dict]:
    """classes = {label: [ความถี่องค์ประกอบ]} -> {method: {"pred": label|None, "score": float|None, "scores": {...}}}"""
    sig = occipital_signal(window)
    out: Dict[str, Dict] = {}
    if len(sig) < fs:  # สั้นกว่า 1 วินาที ไม่วิเคราะห์
        return {m: {"pred": None, "score": None, "scores": {}} for m in METHODS}
    spec = sig - sig.mean()
    cca_sig = preprocess_for_cca(sig, fs)
    subbands = fbcca_subbands(cca_sig, fs) if cca_sig is not None else []
    for m in METHODS:
        scores = {}
        for label, comps in classes.items():
            if m in ("PSD", "FFT"):
                s = _spectrum_score(m, spec, comps, fs)
            elif m == "CCA":
                s = score_cca(cca_sig, comps, fs) if cca_sig is not None else None
            else:
                s = score_fbcca(subbands, comps, fs) if subbands else None
            scores[label] = None if s is None or not np.isfinite(s) else round(float(s), 6)
        valid = {k: v for k, v in scores.items() if v is not None}
        pred = max(valid, key=valid.get) if valid else None
        out[m] = {"pred": pred, "score": valid.get(pred) if pred else None, "scores": scores}
    return out
