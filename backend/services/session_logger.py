import os
from datetime import datetime
from typing import Dict, Any, List
import pandas as pd

# ผลโมเดลความล้า (services/fatigue_online.py) ที่หน้าเว็บเก็บไว้ใน log ของแต่ละ trial / จุดประเมิน
MODEL_FEATURES = ["O1_Alpha_Beta_Ratio_Skewness", "O1_Beta_Gamma_Ratio_Skewness",
                  "O2_Pz_AbsDiff_Beta_Skewness", "O1O2_AVG_Alpha_Beta_Ratio_Entropy"]
MODEL_TRIAL_COLS = (["Model_Baseline_Group", "Signal_Source", "Data_Gap", "Max_Gap_s", "N_samples_13s",
                     "Quality_O1", "Quality_O2", "Quality_Pz", "PTP_O1_uV", "PTP_O2_uV", "PTP_Pz_uV", "Is_baseline"]
                    + [f"{f}_{k}" for f in MODEL_FEATURES for k in ("raw", "delta", "z")]
                    + ["Clipped", "SSVEP_Freq", "SSVEP_SNR", "SSVEP_Ref_SNR", "SSVEP_Ratio", "SSVEP_Is_ref"])
MODEL_RATING_COLS = ["Model_Baseline_Group", "N_valid_trials_since_rating", "EEG_Z_mean_last10", "EEG_level", "EEG_flag",
                     "SSVEP_Ratio_mean", "SSVEP_N_ref_freqs", "SSVEP_flag",
                     "PERCLOS_mean", "PERCLOS_baseline", "PERCLOS_personal_thr", "PERCLOS_state", "PERCLOS_flag",
                     "Objective_flags", "Objective_available", "Objective_alert", "Advice"]
DATA_GAP_TEXT = "สัญญาณขาดระหว่าง trial"


def _model_trial_cols(fm: Dict[str, Any]) -> Dict[str, Any]:
    fm = fm or {}
    out = {}
    for c in MODEL_TRIAL_COLS:
        v = fm.get(c)
        if c == "Data_Gap":
            v = DATA_GAP_TEXT if v else ""
        out[c] = v
    return out


def _model_rating_cols(fm: Dict[str, Any]) -> Dict[str, Any]:
    fm = fm or {}
    out = {c: fm.get(c) for c in MODEL_RATING_COLS}
    out["Model_PERCLOS_mean_last5"] = out.pop("PERCLOS_mean")   # ค่า PERCLOS ที่ส่งเข้าโมเดล (เฉลี่ย 5 trial ล่าสุด)
    return out


class SessionLogger:
    def __init__(self, export_dir: str = "data_exports"):
        self.export_dir = export_dir
        os.makedirs(self.export_dir, exist_ok=True)
        self.fatigue_settings_path = None     # ตั้งค่าจาก main.py
        self.fatigue_settings_rows = None     # ฟังก์ชันคืนรายการ (Item, Value) ของชีต Fatigue_Settings

    def save_session_excel(self, payload: Dict[str, Any]) -> str:
        subject_info = payload.get("subject_info") or {}
        sub_id = str(subject_info.get("subject_id", "SUB-01")).strip().replace(" ", "_") or "SUB-01"
        timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")

        raw_name = payload.get("filename") or f"{sub_id}_SSVEP_Report_{timestamp}.xlsx"
        safe_name = "".join(
            c for c in os.path.basename(raw_name) if c.isalnum() or c in ("-", "_", ".")
        ).strip()
        if safe_name.endswith(".csv"):
            safe_name = safe_name[:-4] + ".xlsx"
        elif not safe_name.endswith(".xlsx"):
            safe_name += ".xlsx"

        filepath = os.path.join(self.export_dir, safe_name)

        # Sheet 1: Metadata
        meta_row = {
            "Subject_ID": sub_id,
            "Age": subject_info.get("age", "-"),
            "Gender": subject_info.get("gender", "-"),
            "Feedback_Mode": subject_info.get("feedback_mode", "-"),
            "Final_Mental_Fatigue_1to5": payload.get("fatigue_score", "-"),
            "Final_Eye_Fatigue_1to5": payload.get("eye_fatigue_score", "-"),
            "Exported_At": datetime.now().isoformat(),
        }
        df_meta = pd.DataFrame([meta_row])

        # Sheet 2: Fatigue Checkpoints (ทุก 5 รอบ)
        checkpoints: List[Dict[str, Any]] = payload.get("fatigue_checkpoints") or []
        cp_rows = []
        for cp in checkpoints:
            p_val = float(cp.get("perclos", 0.0) or 0.0)
            vig = cp.get("vigilanceLevel") or cp.get("vigilance_level") or (
                "Low Vigilance" if p_val >= 0.5 else "High Vigilance"
            )
            cp_rows.append({
                "Condition": cp.get("condition", "-"),
                "Trial_No": cp.get("trialNum", cp.get("trial_num", 0)),
                "Mental_Fatigue_1to5": cp.get("mentalFatigue", cp.get("mental_fatigue", 3)),
                "Eye_Fatigue_1to5": cp.get("eyeFatigue", cp.get("eye_fatigue", 3)),
                "Will_Continue": "Yes" if cp.get("willContinue", True) else "No",
                "PERCLOS_0to1": round(p_val, 4),
                "Vigilance_Level": vig,
                "Camera_Detection_Pct": round(
                    float(cp.get("cameraDetectionPct", cp.get("camera_detection_pct", 0)) or 0), 1
                ),
                "Timestamp": cp.get("timestamp", "-"),
                **_model_rating_cols(cp.get("fatigueModel")),
            })
        df_checkpoints = pd.DataFrame(cp_rows)

        # Sheet 3: Trial-by-Trial Log (รวม Calibrated Threshold)
        trial_logs: List[Dict[str, Any]] = payload.get("trial_logs") or []
        trial_rows = []
        for idx, t in enumerate(trial_logs):
            # ผลจำแนกทั้ง 4 วิธี: Feedback ใช้ PSD, ที่เหลือบันทึกไว้เปรียบเทียบ
            method_cols = {"Feedback_Method": t.get("feedbackMethod", "PSD"),
                           "Analysis_Window_Sec": t.get("analysisWindowSec")}
            for m in ("PSD", "FFT", "CCA", "FBCCA"):
                method_cols[f"{m}_Pred_Target"] = t.get(f"m{m}_pred") or "-"
                method_cols[f"{m}_Pred_Freq_Hz"] = t.get(f"m{m}_freq") or "-"
                method_cols[f"{m}_Score"] = t.get(f"m{m}_score")
                c = t.get(f"m{m}_correct")
                method_cols[f"{m}_Correct_0_1"] = "" if c is None else int(c)
            trial_rows.append({
                "Participant_ID": t.get("participantId", sub_id),
                "Feedback_Condition": t.get("feedbackCondition", subject_info.get("feedback_mode", "-")),
                "Condition": t.get("condition", "-"),
                "Stimulus_Pattern": t.get("pattern", "-"),
                "Block_No": t.get("blockNum", (idx // 5) + 1),
                "Trial_No": t.get("trialNum", idx + 1),
                "Actual_Target": t.get("actualTarget", t.get("pos", "-")),
                "Predicted_Target": t.get("predictedTarget", "no_signal"),
                "Target_Frequency": t.get("freq", "-"),
                "Correct_0_1": 1 if t.get("isCorrect") else 0,
                "Stim_Duration_Sec": round(float(t.get("stimDurationSec", t.get("duration", 0)) or 0), 3),
                "Total_Trial_Duration_Sec": round(
                    float(t.get("totalTrialDurationSec", t.get("duration", 0)) or 0), 3
                ),
                "Processing_Latency_Ms": round(float(t.get("processingLatencyMs", 0) or 0), 1),
                "PERCLOS": t.get("perclos", "0.0000"),
                "Vigilance_Level": t.get("vigilanceLevel", "High Vigilance"),
                "Eye_State": t.get("eyeState", "Fixation"),
                "Calibrated_Threshold_L": t.get("calibratedThresholdL", 0.20),
                "Calibrated_Threshold_R": t.get("calibratedThresholdR", 0.20),
                "Default_Threshold": t.get("defaultThreshold", 0.20),
                "Trial_End_Time": t.get("trialEndTime", "-"),
                **method_cols,
                # ข้อ 12: จังหวะเฟรมของจออาสาสมัคร (วัดใน subject_display ระหว่างกระพริบ)
                "Display_Refresh_Hz": t.get("ftRefreshHz"),
                "Dropped_Frames": t.get("ftDroppedFrames"),
                "Dropped_Frames_Pct": t.get("ftDroppedPct"),
                "Max_Frame_Interval_Ms": t.get("ftMaxFrameMs"),
                "Target_Effective_Flicker_Hz": t.get("ftTargetEffHz"),
                "Target_HalfCycle_Frames": t.get("ftTargetHalfCycleFrames"),
                "Max_Flicker_Error_Hz": t.get("ftMaxFreqErrHz"),
                "Effective_Flicker_All_Hz": t.get("ftEffHz"),
                "Frame_Timing_Note": t.get("ftNote"),
                **_model_trial_cols(t.get("fatigueModel")),
            })
        df_trials = pd.DataFrame(trial_rows)

        # ITR (คำนวณที่หน้าเว็บด้วย ITRCalculator: Wolpaw, N = จำนวนเป้าหมาย, T = เวลาเฉลี่ยต่อรอบ)
        itr = payload.get("itr") or {}
        timeline = itr.get("timeline") or []
        if timeline and len(timeline) == len(trial_rows):
            for row, cum in zip(trial_rows, timeline):
                row["Cumulative_Accuracy_Pct"] = cum.get("accuracyPct")
                row["Cumulative_Stim_ITR_bits_min"] = cum.get("stimBasedITR")
                row["Cumulative_Trial_ITR_bits_min"] = cum.get("trialBasedITR")
            df_trials = pd.DataFrame(trial_rows)
        itr_sheets = {}
        cols = [("Total_Trials", "totalTrials"), ("Correct_Trials", "correctTrials"),
                ("Accuracy_Pct", "accuracyPct"), ("Avg_Stim_Time_Sec", "avgStimTimeSec"),
                ("Avg_Total_Trial_Time_Sec", "avgTotalTrialTimeSec"),
                ("Stim_ITR_bits_min", "stimBasedITR"), ("Trial_ITR_bits_min", "trialBasedITR")]
        def _rows(items, lead):
            out = []
            for it in items or []:
                r = {name: it.get(key) for name, key in lead}
                r.update({name: it.get(key) for name, key in cols})
                out.append(r)
            return out
        if itr.get("conditionSummaries"):
            itr_sheets["ITR_Condition"] = _rows(itr["conditionSummaries"], [
                ("Condition", "condition"), ("Feedback_Condition", "feedbackCondition"),
                ("Stimulus_Pattern", "stimulusPattern"), ("Frequency_Mode", "freqMode")])
        if itr.get("blockSummaries"):
            itr_sheets["ITR_Block"] = _rows(itr["blockSummaries"], [
                ("Condition", "condition"), ("Block_No", "blockNum"),
                ("Mental_Fatigue_1to5", "mentalFatigue"), ("Eye_Fatigue_1to5", "eyeFatigue"),
                ("PERCLOS", "perclos")])
        if itr.get("targetSummaries"):
            itr_sheets["ITR_Target"] = [{
                "Target_Position": t.get("targetPos"), "Total_Trials": t.get("totalTrials"),
                "Correct_Trials": t.get("correctTrials"), "Accuracy_Pct": t.get("accuracyPct"),
                "Stim_ITR_Score_bits_min": t.get("estimatedStimITRScore"),
                "Trial_ITR_Score_bits_min": t.get("estimatedTrialITRScore")} for t in itr["targetSummaries"]]
        if itr.get("overall"):
            o = itr["overall"]
            itr_sheets["ITR_Overall"] = [{"N_Targets": itr.get("N"), **{name: o.get(key) for name, key in cols}}]

        # ชีตโมเดลความล้า: Fatigue_Summary (ความสอดคล้องกับคะแนน แยกตามเงื่อนไข) + Fatigue_Settings
        fatigue_sheets = {}
        try:
            from services.fatigue_online import FatigueEngine
        except ImportError:  # pragma: no cover
            from fatigue_online import FatigueEngine
        if self.fatigue_settings_path:
            conds = []
            for t in trial_logs:
                c = t.get("condition", "-")
                if t.get("fatigueModel") and c not in conds:
                    conds.append(c)
            sum_rows = []
            for c in conds:
                tr = [t["fatigueModel"] for t in trial_logs if t.get("condition", "-") == c and t.get("fatigueModel")]
                ra = [cp["fatigueModel"] for cp in checkpoints if cp.get("condition", "-") == c and cp.get("fatigueModel")]
                try:
                    df = FatigueEngine.summary_rows(tr, ra, self.fatigue_settings_path)
                    for _, r in df.iterrows():
                        sum_rows.append({"Condition": c, "Metric": r["Metric"], "Value": r["Value"]})
                except Exception as e:
                    sum_rows.append({"Condition": c, "Metric": "error", "Value": str(e)})
            if sum_rows:
                fatigue_sheets["Fatigue_Summary"] = pd.DataFrame(sum_rows)
            if self.fatigue_settings_rows:
                try:
                    fatigue_sheets["Fatigue_Settings"] = pd.DataFrame(self.fatigue_settings_rows(), columns=["Item", "Value"])
                except Exception:
                    pass

        # เขียนรวมลงไฟล์ Excel เดียว: Metadata, Trial_Log, Fatigue_Checkpoints (+ ชีต ITR_* + Fatigue_*)
        with pd.ExcelWriter(filepath, engine="openpyxl") as writer:
            df_meta.to_excel(writer, sheet_name="Metadata", index=False)
            df_trials.to_excel(writer, sheet_name="Trial_Log", index=False)
            df_checkpoints.to_excel(writer, sheet_name="Fatigue_Checkpoints", index=False)
            for name, rows in itr_sheets.items():
                pd.DataFrame(rows).to_excel(writer, sheet_name=name, index=False)
            for name, df in fatigue_sheets.items():
                df.to_excel(writer, sheet_name=name, index=False)

        return filepath