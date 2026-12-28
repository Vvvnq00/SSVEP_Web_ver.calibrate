"""
Python replica of MATLAB cwtfilterbank('Wavelet','amor') (validated against Code 01,
max |diff| < 1e-12 with pad_mode="reflect_half") and the online fatigue features.

Main feature (shown online)
  O1_Alpha_Beta_Ratio_Skewness
Logged features (computed and saved only, not shown)
  O1_Beta_Gamma_Ratio_Skewness
  O2_Pz_AbsDiff_Beta_Skewness
  O1O2_AVG_Alpha_Beta_Ratio_Entropy

All definitions follow Code 01: 6-s window, 1-s frames with 50 % overlap (11 frames),
mean |cfs|^2 per band, band edges [lo, hi) except Gamma [30, 45].
"""
import numpy as np

FS = 250
BANDS = {"Delta": (1, 4), "Theta": (4, 8), "Alpha": (8, 13), "Beta": (13, 30), "Gamma": (30, 45)}

MAIN_FEATURE = "O1_Alpha_Beta_Ratio_Skewness"
LOGGED_FEATURES = [
    "O1_Beta_Gamma_Ratio_Skewness",
    "O2_Pz_AbsDiff_Beta_Skewness",
    "O1O2_AVG_Alpha_Beta_Ratio_Entropy",
]
ALL_FEATURES = [MAIN_FEATURE] + LOGGED_FEATURES


# ------------------------------------------------------------------ CWT
def amor_cwt(x, fs=FS, fmin=1.0, fmax=45.0, voices=10, w0=6.0, pad_mode="reflect_half"):
    x = np.asarray(x, float)
    N = x.size
    nfreq = int(np.floor(voices * np.log2(fmax / fmin))) + 1
    freqs = fmax / 2 ** (np.arange(nfreq) / voices)              # high -> low
    p = {"reflect_full": N, "reflect_half": N // 2}.get(pad_mode, 0)
    xp = np.concatenate([x[:p][::-1], x, x[N - p:][::-1]]) if p else x
    omega = 2 * np.pi * np.fft.fftfreq(xp.size, d=1 / fs)
    s = w0 / (2 * np.pi * freqs)
    psi = 2 * np.exp(-0.5 * (s[:, None] * omega[None, :] - w0) ** 2) * (omega[None, :] > 0)
    cfs = np.fft.ifft(np.fft.fft(xp)[None, :] * psi, axis=1)[:, p:p + N]
    return cfs, freqs


def band_power_series(seg6s, fs=FS, **cwt_kw):
    """Return {band: array(11)} of mean CWT power per 1-s frame (Code 01 bandFramePower)."""
    seg = np.asarray(seg6s, float)
    seg = seg - np.nanmean(seg)
    out = {b: [] for b in BANDS}
    for st in range(0, seg.size - fs + 1, fs // 2):
        fr = seg[st:st + fs]
        fr = fr - np.nanmean(fr)
        c, f = amor_cwt(fr, fs, **cwt_kw)
        pw = np.abs(c) ** 2
        for b, (lo, hi) in BANDS.items():
            m = (f >= lo) & ((f <= hi) if b == "Gamma" else (f < hi))
            out[b].append(pw[m].mean() if m.any() else np.nan)
    return {b: np.asarray(v) for b, v in out.items()}


# ------------------------------------------------------------ statistics
def safe_divide(a, b):
    a, b = np.asarray(a, float), np.asarray(b, float)
    out = np.full(a.shape, np.nan)
    ok = np.isfinite(a) & np.isfinite(b) & (np.abs(b) >= 1e-12)
    out[ok] = a[ok] / b[ok]
    return out


def matlab_skewness(r):
    """calculate_skewness() in Code 01 (standardized with std n-1)."""
    r = np.asarray(r, float)
    r = r[np.isfinite(r)]
    if r.size < 3:
        return np.nan
    sd = np.std(r, ddof=1)
    if sd == 0 or not np.isfinite(sd):
        return np.nan
    return np.mean(((r - r.mean()) / sd) ** 3)


def matlab_power_entropy(r):
    """calculate_power_entropy() in Code 01: p = x^2/sum(x^2), H = -sum p log2 p."""
    r = np.asarray(r, float)
    r = r[np.isfinite(r)]
    if r.size == 0:
        return np.nan
    pw = r ** 2
    tot = pw.sum()
    if tot <= 0 or not np.isfinite(tot):
        return np.nan
    p = pw / tot
    p = p[(p > 0) & np.isfinite(p)]
    return -np.sum(p * np.log2(p)) if p.size else np.nan


# --------------------------------------------------------------- features
def feature_O1_alpha_beta_skew(seg6s, fs=FS, **cwt_kw):
    bp = band_power_series(seg6s, fs, **cwt_kw)
    return matlab_skewness(safe_divide(bp["Alpha"], bp["Beta"]))


def compute_features(o1_6s, o2_6s=None, pz_6s=None, fs=FS, **cwt_kw):
    """All four features from the 6-s analysis window (7-13 s) of each channel."""
    bO1 = band_power_series(o1_6s, fs, **cwt_kw)
    out = {
        "O1_Alpha_Beta_Ratio_Skewness": matlab_skewness(safe_divide(bO1["Alpha"], bO1["Beta"])),
        "O1_Beta_Gamma_Ratio_Skewness": matlab_skewness(safe_divide(bO1["Beta"], bO1["Gamma"])),
        "O2_Pz_AbsDiff_Beta_Skewness": np.nan,
        "O1O2_AVG_Alpha_Beta_Ratio_Entropy": np.nan,
    }
    if o2_6s is not None:
        bO2 = band_power_series(o2_6s, fs, **cwt_kw)
        avg_a = np.nanmean(np.vstack([bO1["Alpha"], bO2["Alpha"]]), axis=0)
        avg_b = np.nanmean(np.vstack([bO1["Beta"], bO2["Beta"]]), axis=0)
        out["O1O2_AVG_Alpha_Beta_Ratio_Entropy"] = matlab_power_entropy(safe_divide(avg_a, avg_b))
        if pz_6s is not None:
            bPz = band_power_series(pz_6s, fs, **cwt_kw)
            d = np.abs(bO2["Beta"] - bPz["Beta"])
            d[~(np.isfinite(bO2["Beta"]) & np.isfinite(bPz["Beta"]))] = np.nan
            out["O2_Pz_AbsDiff_Beta_Skewness"] = matlab_skewness(d)
    return out
