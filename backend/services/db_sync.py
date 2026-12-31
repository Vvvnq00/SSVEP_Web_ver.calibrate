"""
services/db_sync.py — บันทึกข้อมูลการทดลองลง MySQL คู่กับไฟล์เดิม
(ถ้า DB มีปัญหา จะพิมพ์ error แต่ไม่ทำให้การทดลอง / การบันทึกไฟล์ล้มเหลว)
"""
from __future__ import annotations

import os
import traceback
from pathlib import Path
from typing import Any, Dict, Iterable, Optional

from sqlalchemy import delete, select

from services import db
from services.auth import current_team, current_user
from services.db import (CalibrationResult, CalibrationTrial, DataFile, ExperimentSession, FatigueRating,
                         Participant, TrialLog, now)


def _ctx():
    u = current_user.get() or {}
    return current_team.get(), u.get("id")


def _f(v) -> Optional[float]:
    try:
        if v is None or v == "" or v == "-":
            return None
        return float(str(v).replace("Hz", "").strip())
    except (TypeError, ValueError):
        return None


def _i(v) -> Optional[int]:
    f = _f(v)
    return None if f is None else int(round(f))


def _b(v) -> Optional[bool]:
    if v is None or v == "":
        return None
    if isinstance(v, str):
        return v.strip().lower() in ("1", "true", "yes", "ใช่")
    return bool(v)


def _s(v, n=255) -> Optional[str]:
    return None if v is None else str(v)[:n]


def safe(fn):
    def wrap(*a, **k):
        if not db.ENABLED:          # โหมดไม่ใช้ฐานข้อมูล: บันทึกเฉพาะไฟล์ตามเดิม
            return None
        try:
            return fn(*a, **k)
        except Exception:
            print(f"[DB] {fn.__name__} ไม่สำเร็จ (ไฟล์ยังบันทึกตามปกติ)")
            traceback.print_exc()
            return None
    wrap.__name__ = fn.__name__
    return wrap


def _get_participant(s, team_id, code):
    return s.execute(select(Participant).where(Participant.team_id == team_id,
                                               Participant.code == code)).scalar_one_or_none()


@safe
def upsert_participant(code: str, info: Dict[str, Any]) -> None:
    team_id, uid = _ctx()
    code = str(code or "").strip()
    if not team_id or not code:
        return
    with db.session_scope() as s:
        p = _get_participant(s, team_id, code)
        if not p:
            p = Participant(team_id=team_id, code=code, created_by=uid)
            s.add(p)
        if "age" in info:
            p.age = _s(info.get("age"), 20)
        if "gender" in info:
            p.gender = _s(info.get("gender"), 30)
        if "receive_feedback" in info:
            p.receive_feedback = _b(info.get("receive_feedback"))
        if "calibrate_first" in info:
            p.calibrate_first = _b(info.get("calibrate_first"))
        p.info = {**(p.info or {}), **{k: v for k, v in info.items() if k != "participant_id"}}
        p.deleted_at = None
        p.updated_at = now()


@safe
def mark_participant_deleted(code: str, deleted: bool) -> None:
    team_id, _ = _ctx()
    with db.session_scope() as s:
        p = _get_participant(s, team_id, str(code))
        if p:
            p.deleted_at = now() if deleted else None


def _raw_csv(raw_dir: Path, code: str, t: Dict[str, Any]) -> Optional[str]:
    import re
    folder = Path(raw_dir) / re.sub(r"[^A-Za-z0-9_-]+", "_", code)
    stim = re.sub(r"[^A-Za-z0-9]+", "", str(t.get("StimID") or "Stim"))
    p = folder / f"Tr{int(t.get('TrID') or 0):02d}_{stim}_{t.get('Freq_base')}Hz.csv"
    return str(p) if p.exists() else None


@safe
def save_calibration(code: str, rec: Dict[str, Any], evaluation: Dict[str, Any], delta: Optional[float],
                     raw_dir: Path) -> None:
    team_id, uid = _ctx()
    if not team_id or not rec:
        return
    rows = evaluation.get("rows", {}) if evaluation else {}
    with db.session_scope() as s:
        if not _get_participant(s, team_id, code):
            s.add(Participant(team_id=team_id, code=code, created_by=uid))
        existing = {r.tr_id: r for r in s.execute(select(CalibrationTrial).where(
            CalibrationTrial.team_id == team_id, CalibrationTrial.participant_code == code)).scalars()}
        for t in rec.get("trials", []):
            tr = int(t.get("TrID") or 0)
            d = rows.get(tr) or rows.get(str(tr)) or {}
            if t.get("recorded_at") is None and t.get("preference") is None and tr not in existing:
                continue   # ยังไม่ได้ทำ trial นี้
            r = existing.get(tr)
            if r is None:
                r = CalibrationTrial(team_id=team_id, participant_code=code, tr_id=tr, stim_id=str(t.get("StimID")))
                s.add(r)
            r.stim_id = str(t.get("StimID"))
            r.freq_base = _f(t.get("Freq_base"))
            r.stim_frequency = _s(t.get("Stim_Frequency"), 20)
            r.preference = _i(t.get("preference"))
            r.rating_rt_ms = _i(t.get("rating_rt_ms"))
            r.target_psd = _f(t.get("target_psd"))
            r.noise_psd = _f(t.get("noise_psd"))
            r.snr = _f(d.get("snr", t.get("snr")))
            r.z = _f(d.get("z"))
            r.psd_threshold = _f(d.get("psd_threshold"))
            r.detection_status = _s(d.get("detection_status"), 30)
            r.pass_snr = _s(d.get("pass_snr"), 30)
            r.pass_z = _s(d.get("pass_z"), 30)
            r.pass_method = _s(d.get("pass_method"), 10)
            r.exclude = bool(t.get("exclude"))
            r.attempts = _i(t.get("attempts"))
            r.refresh_hz = _f(t.get("ftRefreshHz"))
            r.dropped_pct = _f(t.get("ftDroppedPct"))
            r.effective_hz = _f(t.get("ftTargetEffHz"))
            r.recorded_at = _s(t.get("recorded_at"), 40)
            r.raw_path = _raw_csv(raw_dir, code, t) or r.raw_path
            r.metric_mean = _f(d.get("metric_mean"))
            r.n_measure = _i(d.get("n_measure"))
            order = rec.get("trial_order") or []
            r.order_pos = (order.index(tr) + 1) if tr in order else None
            r.last_seq = _i(t.get("last_seq"))
            r.history = t.get("history") if isinstance(t.get("history"), list) else None
        best = (evaluation or {}).get("best", {})
        final = (evaluation or {}).get("final", {})
        locked = (evaluation or {}).get("locked", {})
        fbk = (evaluation or {}).get("fallback", {})
        recal = (evaluation or {}).get("recal", {})
        s.execute(delete(CalibrationResult).where(CalibrationResult.team_id == team_id,
                                                  CalibrationResult.participant_code == code))
        for fb in set(list(best.keys()) + list(final.keys())):
            fk = fbk.get(fb) or {}
            s.add(CalibrationResult(team_id=team_id, participant_code=code, freq_base=_f(fb) or 0,
                                    best_stim=_s(best.get(fb), 30), final_stim=_s(final.get(fb), 30),
                                    locked=fb in locked, delta=_f(delta),
                                    recal_rounds=_i((recal.get(fb) or {}).get("rounds")),
                                    is_fallback=bool(fk), fallback_mean=_f(fk.get("mean")),
                                    fallback_weak=(bool(fk.get("weak")) if fk else None)))


@safe
def save_session(payload: Dict[str, Any], excel_path: Optional[str]) -> Optional[int]:
    team_id, uid = _ctx()
    if not team_id:
        return None
    subj = payload.get("subject_info") or {}
    logs = payload.get("trial_logs") or []
    code = str(subj.get("id") or subj.get("subject_id") or (logs[0].get("participantId") if logs else "") or "UNKNOWN")
    with db.session_scope() as s:
        if not _get_participant(s, team_id, code):
            s.add(Participant(team_id=team_id, code=code, created_by=uid))
        sess = ExperimentSession(team_id=team_id, participant_code=code, saved_by=uid, excel_path=excel_path,
                                 subject_info=subj, itr=payload.get("itr"), n_trials=len(logs))
        s.add(sess)
        s.flush()
        for i, t in enumerate(logs):
            s.add(TrialLog(
                session_id=sess.id, team_id=team_id, participant_code=code,
                condition=_s(t.get("condition"), 60), block_no=_i(t.get("blockNum")),
                trial_no=_i(t.get("trialNum")) or i + 1, actual_target=_s(t.get("actualTarget") or t.get("pos"), 40),
                predicted_target=_s(t.get("predictedTarget"), 40), target_frequency=_s(t.get("freq"), 30),
                correct=_b(t.get("isCorrect")), perclos=_f(t.get("perclos")),
                stim_duration_s=_f(t.get("stimDurationSec") or t.get("duration")),
                refresh_hz=_f(t.get("ftRefreshHz")), dropped_pct=_f(t.get("ftDroppedPct")),
                effective_hz=_f(t.get("ftTargetEffHz")), trial_end_time=_s(t.get("trialEndTime"), 40), data=t))
        for cp in payload.get("fatigue_checkpoints") or []:
            s.add(FatigueRating(
                session_id=sess.id, team_id=team_id, participant_code=code,
                condition=_s(cp.get("condition"), 60),
                after_trial=_i(cp.get("trialNum") or cp.get("trial") or cp.get("afterTrial")),
                mental=_i(cp.get("mental") if cp.get("mental") is not None else cp.get("mentalFatigue")),
                eye=_i(cp.get("eye") if cp.get("eye") is not None else cp.get("eyeFatigue")),
                perclos=_f(cp.get("perclos")), eeg_level=_s(cp.get("eeg_level") or cp.get("eegLevel") or ((cp.get("fatigueModel") or {}).get("EEG_level")), 40),
                will_continue=_s(cp.get("willContinue") or cp.get("will_continue"), 40),
                rest_s=_f(cp.get("restDurationSec")), data=cp))
        if excel_path:
            s.add(DataFile(team_id=team_id, participant_code=code, kind="session_xlsx", path=str(excel_path),
                           size_bytes=_size(excel_path), created_by=uid, meta={"session_id": sess.id}))
        return sess.id


def _size(p) -> Optional[int]:
    try:
        return os.path.getsize(p)
    except OSError:
        return None


@safe
def add_files(code: Optional[str], kind_paths: Iterable[tuple], meta: Optional[Dict[str, Any]] = None) -> None:
    team_id, uid = _ctx()
    if not team_id:
        return
    with db.session_scope() as s:
        for kind, path in kind_paths:
            if path:
                s.add(DataFile(team_id=team_id, participant_code=_s(code, 64), kind=kind, path=str(path),
                               size_bytes=_size(path), created_by=uid, meta=meta))
