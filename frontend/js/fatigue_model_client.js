/**
 * js/fatigue_model_client.js
 * ฝั่งหน้าเว็บของโมเดลความล้า (backend: services/fatigue_online.py)
 *
 *  - FATIGUE_TRIAL  : ผลโมเดลราย trial (feature, z, คุณภาพสัญญาณ, SNR, สัญญาณขาด) -> เก็บใน log ของ trial นั้น
 *  - FATIGUE_RATING : ส่งคะแนนจิตใจ/ตา + PERCLOS เฉลี่ย 5 trial ล่าสุด ทุก 5 trial
 *                     commit=false = ดูผลก่อน (ขั้นที่ 2 ของแบบประเมิน), commit=true = บันทึกจริง (กดทำต่อ/หยุด)
 *  - FATIGUE_LEVEL  : ระดับ น้อย/กลาง/มาก + Advice กลับมาแสดง
 */
const FatigueModelClient = (() => {
    const LEVELS = {
        "น้อย": { key: "low", eng: "Low", label: "ระดับน้อย" },
        "กลาง": { key: "med", eng: "Medium", label: "ระดับกลาง" },
        "มาก": { key: "high", eng: "High", label: "ระดับมาก" },
        "ไม่มีข้อมูล": { key: "none", eng: "No data", label: "ไม่มีข้อมูล" }
    };
    const pending = {};          // request_id -> {resolve, timer}
    const orphanTrials = {};     // `${condition}|${trial}` -> record (มาถึงก่อน log ของ trial ถูกสร้าง)
    let seq = 0;

    function levelInfo(level) { return LEVELS[level] || LEVELS["ไม่มีข้อมูล"]; }

    function findLog(condition, trialNum) {
        const logs = (state && state.trialLogs) || [];
        for (let i = logs.length - 1; i >= 0; i--) {
            if (logs[i].condition === condition && Number(logs[i].trialNum) === Number(trialNum)) return logs[i];
        }
        return null;
    }

    function onTrial(payload) {
        const rec = payload && payload.record;
        if (!rec) return;
        const log = findLog(payload.condition, payload.trial_num);
        if (log) log.fatigueModel = rec;
        else orphanTrials[`${payload.condition}|${payload.trial_num}`] = rec;
    }

    // เรียกตอนสร้าง log ของ trial (experiment-runner.js) เผื่อผลโมเดลมาถึงก่อน
    function attachPending(log) {
        const k = `${log.condition}|${log.trialNum}`;
        if (orphanTrials[k]) { log.fatigueModel = orphanTrials[k]; delete orphanTrials[k]; }
    }

    function onLevel(payload) {
        const p = pending[payload.request_id];
        if (!p) return;
        clearTimeout(p.timer);
        delete pending[payload.request_id];
        p.resolve(payload.error ? null : (payload.record || null));
    }

    // PERCLOS ช่วง rating = ค่าเฉลี่ย PERCLOS ราย trial (ช่วงกระพริบ) ของ 5 trial ล่าสุดของเงื่อนไขนี้
    function perclosLast5(condition) {
        // ไม่ได้เปิดกล้อง -> ไม่มี PERCLOS (ไม่ส่งค่า 0 ที่ไม่ได้วัดจริงเข้าโมเดล)
        if (typeof EyeTrackerClient !== "undefined" && !EyeTrackerClient.isCamRunning) return null;
        const logs = ((state && state.currentBlockLogs) || []).filter(l => l.condition === condition);
        const vals = logs.slice(-5).map(l => Number(l.perclos)).filter(v => Number.isFinite(v));
        return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
    }

    /** ส่งคะแนนให้โมเดล -> Promise<record|null> */
    function requestLevel({ condition, mental, eye, afterTrial, commit }) {
        return new Promise(resolve => {
            if (typeof eegSocket === "undefined" || !eegSocket || eegSocket.readyState !== WebSocket.OPEN) {
                resolve(null);
                return;
            }
            const id = `fr_${Date.now()}_${++seq}`;
            // รอได้นานพอสำหรับ trial สุดท้ายที่ยังคำนวณอยู่ (รอข้อมูลหลังกระพริบ ~3 s + คำนวณ)
            pending[id] = { resolve, timer: setTimeout(() => { delete pending[id]; resolve(null); }, 20000) };
            eegSocket.send(JSON.stringify({
                type: "FATIGUE_RATING", request_id: id, commit: Boolean(commit),
                participant_id: state.subject?.id || "", condition,
                mental: Number(mental), eye: Number(eye), after_trial: Number(afterTrial),
                perclos: perclosLast5(condition)
            }));
        });
    }

    /** แจ้ง backend ว่าพักแล้วกลับมาทำต่อ -> เริ่มกลุ่ม baseline ใหม่ที่ trial resumeTrial */
    function markRest({ condition, resumeTrial, restSec }) {
        if (typeof eegSocket === "undefined" || !eegSocket || eegSocket.readyState !== WebSocket.OPEN) return;
        eegSocket.send(JSON.stringify({
            type: "FATIGUE_REST", participant_id: state.subject?.id || "", condition,
            resume_trial: Number(resumeTrial), rest_s: Number(restSec) || 0
        }));
    }

    return { LEVELS, levelInfo, onTrial, onLevel, attachPending, perclosLast5, requestLevel, markRest };
})();
window.FatigueModelClient = FatigueModelClient;
