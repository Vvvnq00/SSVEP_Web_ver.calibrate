/**
 * js/monitor_charts.js
 * วาดกราฟคลื่นไฟฟ้าสมอง (EEG 3 Channels: Pz, O1, O2) แบบเรียลไทม์ 250 Hz
 *
 * - บัฟเฟอร์ข้อมูลชุดเดียว วาดได้หลาย canvas (แท็บ Monitor: #eeg-canvas, แท็บ Stim Calibration: #stimcal-eeg-canvas)
 * - Backend ส่ง "samples" = ทุก sample ใหม่ตั้งแต่แพ็กเก็ตก่อน (ประมาณ 5 sample / 20 ms ที่ 250 Hz)
 * - ลูปวาดเริ่มเองเมื่อโหลดหน้า (เดิมไม่มีใครเรียก startEEGMonitor และ MonitorCharts ไม่เคยถูกประกาศ → กราฟไม่ขึ้นเลย)
 */

// ความยาวกราฟ = 8 วินาที (เดิม 4 วินาที) -> เส้นสัญญาณเลื่อนช้าลงครึ่งหนึ่ง ปรับได้ที่ EEG_DISPLAY_SEC
const EEG_DISPLAY_SEC = 8;
const EEG_BUF_LEN = 250 * EEG_DISPLAY_SEC;
const EEG_CANVAS_IDS = ["eeg-canvas", "stimcal-eeg-canvas"];

let eegAnimId = null;

const EEG_N_CH = 3; // Pz, O1, O2 (ตัด Fz / ช่องที่ 4 ออกแล้ว)
const eegBuffers = Array.from({ length: EEG_N_CH }, () => new Array(EEG_BUF_LEN).fill(0));

let lastRealPacketAt = 0;

// === หยุดการกระตุ้นเมื่อสัญญาณหาย / ยืนยันก่อนกระตุ้นต่อ ===
//  สัญญาณหาย = ไม่มี sample ใหม่ หรือ คุณภาพ O1 หรือ O2 < 60% ต่อเนื่อง SIGNAL_TIMEOUT_MS
//  -> หยุดทันทีทั้ง Stim Calibration และการกระตุ้นจริง (trial ที่ค้างถูกยกเลิกและเริ่มใหม่)
//  -> สัญญาณกลับมานิ่ง SIGNAL_RESUME_MS แล้ว แสดงหน้าต่างให้ผู้วิจัยกดยืนยันจึงกระตุ้นต่อ (ไม่ทำต่อเอง)
//  ตัวตรวจทำงานด้วย setInterval แยกจากการวาดกราฟ (requestAnimationFrame หยุดเมื่อหน้าต่างถูกย่อ/บัง)
const SIGNAL_TIMEOUT_MS = 3000;   // ไม่มีข้อมูล / คุณภาพต่ำต่อเนื่องเกิน 3 วินาที -> หยุด
const SIGNAL_RESUME_MS = 1000;    // สัญญาณกลับมานิ่ง 1 วินาที -> ถามผู้วิจัยว่าจะกระตุ้นต่อหรือไม่
const SIGNAL_MIN_QUALITY = 60;    // % ความสมบูรณ์ขั้นต่ำของ O1 และ O2
const SIGNAL_CHECK_MS = 200;

let signalLostPausedCalib = false;
let signalLostPausedExp = false;
let signalRecoveredAt = 0;
let lowQualitySince = 0;
let signalLostReason = "";

function occipitalQualityOk() {
    const q = window.latestChannelQuality;           // [Pz, O1, O2] จาก api-socket.js
    if (!Array.isArray(q) || q.length < 3) return true;
    return Number(q[1]) >= SIGNAL_MIN_QUALITY && Number(q[2]) >= SIGNAL_MIN_QUALITY;
}

function signalStateNow(now) {
    const noData = (now - lastRealPacketAt) >= SIGNAL_TIMEOUT_MS;
    if (occipitalQualityOk()) lowQualitySince = 0;
    else if (!lowQualitySince) lowQualitySince = now;
    const lowQuality = lowQualitySince > 0 && (now - lowQualitySince) >= SIGNAL_TIMEOUT_MS;
    const healthyNow = (now - lastRealPacketAt) < 500 && occipitalQualityOk();
    return { lost: noData || lowQuality, noData, lowQuality, healthyNow };
}

function signalTargetDoc() {
    return (typeof isDualScreenActive === "function" && isDualScreenActive() && externalSubjectWin && externalSubjectWin.document)
        ? externalSubjectWin.document : document;
}

function showSubjectSignalPause(show) {
    // จออาสาสมัคร: หน้าต่างจอที่ 2 (ถ้าเปิดอยู่) หรือมุมมองอาสาสมัครเต็มจอในหน้าหลัก (#user-pov-modal)
    const dual = typeof isDualScreenActive === "function" && isDualScreenActive() && externalSubjectWin && externalSubjectWin.document;
    const doc = dual ? externalSubjectWin.document : document;
    [document, dual ? externalSubjectWin.document : null].forEach(d => {
        if (!d) return;
        const old = d.getElementById("signal-lost-subject-overlay");
        if (old && (!show || d !== doc)) old.remove();
    });
    if (!show || doc.getElementById("signal-lost-subject-overlay")) return;
    let host = null;
    if (dual) {
        const fsEl = doc.fullscreenElement;
        host = fsEl && fsEl !== doc.documentElement ? fsEl : doc.body;
    } else {
        const pov = document.getElementById("user-pov-modal");
        if (pov && !pov.classList.contains("hidden")) host = pov;     // จอเดียว: แสดงเฉพาะในมุมมองอาสาสมัคร
    }
    if (!host) return;
    const el = doc.createElement("div");
    el.id = "signal-lost-subject-overlay";
    el.setAttribute("style", `position:${host === doc.body ? "fixed" : "absolute"};inset:0;z-index:2147482000;background:rgba(15,23,42,0.88);display:flex;align-items:center;justify-content:center;font-family:'Noto Sans Thai',sans-serif;`);
    el.innerHTML = `<div style="text-align:center;color:#fff;"><div style="font-size:42px;font-weight:800;">หยุดชั่วคราว</div>
        <div style="font-size:20px;margin-top:10px;color:#cbd5e1;">กำลังตรวจสอบสัญญาณ EEG กรุณานั่งนิ่ง ๆ รอผู้วิจัย</div></div>`;
    host.appendChild(el);
}

function closeSignalResumePrompt() {
    const m = document.getElementById("signal-resume-modal");
    if (m) m.remove();
}

function openSignalResumePrompt() {
    if (document.getElementById("signal-resume-modal")) return;
    const what = signalLostPausedCalib ? "Stim Calibration" : "การกระตุ้น";
    const m = document.createElement("div");
    m.id = "signal-resume-modal";
    m.className = "fixed inset-0 z-[95] bg-slate-950/55 flex items-center justify-center p-4";
    m.innerHTML = `
        <div class="w-full max-w-md rounded-3xl bg-white p-6 shadow-xl border border-slate-100 space-y-4 text-center">
            <div class="mx-auto w-12 h-12 rounded-2xl bg-emerald-50 text-emerald-600 flex items-center justify-center text-2xl">✓</div>
            <h3 class="text-xl font-bold text-slate-900">สัญญาณกลับมาแล้ว</h3>
            <p class="text-sm text-slate-600">ระบบหยุด${what}เพราะ${signalLostReason || "สัญญาณหาย"}<br>trial ที่ค้างจะเริ่มใหม่ทั้ง trial</p>
            <div class="flex gap-2">
                <button type="button" id="btn-signal-resume-later" class="flex-1 py-3 rounded-2xl border border-slate-300 text-slate-700 font-bold text-sm cursor-pointer">ยังไม่ทำต่อ</button>
                <button type="button" id="btn-signal-resume-go" class="flex-1 py-3 rounded-2xl bg-[#087f8c] hover:bg-[#076875] text-white font-bold text-sm cursor-pointer">ยืนยันกระตุ้นต่อ</button>
            </div>
        </div>`;
    m.style.zIndex = "2147483000";
    const fsEl = document.fullscreenElement;
    (fsEl && fsEl !== document.documentElement ? fsEl : document.body).appendChild(m);
    m.querySelector("#btn-signal-resume-later").addEventListener("click", () => {
        closeSignalResumePrompt();
        // ยังคงพักอยู่ — กด "ทำต่อ"/"เริ่ม" ที่แผงควบคุมได้เองภายหลัง
        signalLostPausedCalib = false;
        signalLostPausedExp = false;
        showSubjectSignalPause(false);
    });
    m.querySelector("#btn-signal-resume-go").addEventListener("click", () => {
        const st = signalStateNow(performance.now());
        if (st.lost || !st.healthyNow) {
            if (typeof showToast === "function") showToast("⚠️ สัญญาณ EEG ยังไม่ปกติ — รอให้สัญญาณกลับมาก่อน");
            return;
        }
        closeSignalResumePrompt();
        showSubjectSignalPause(false);
        if (signalLostPausedCalib && typeof StimCalibration !== "undefined") {
            signalLostPausedCalib = false;
            if (typeof StimCalibration.resume === "function") StimCalibration.resume();
            if (typeof showToast === "function") showToast("✅ กำลัง Calibrate ต่อ");
        }
        if (signalLostPausedExp && typeof state !== "undefined") {
            signalLostPausedExp = false;
            if (typeof startExperiment === "function") startExperiment();
            if (typeof showToast === "function") showToast("✅ กำลังกระตุ้นต่อ");
        }
    });
}

function checkSignalWatchdog() {
    if (lastRealPacketAt === 0) return; // ยังไม่เคยได้รับสัญญาณเลย ไม่ต้องสั่งหยุด

    const now = performance.now();
    const st = signalStateNow(now);

    if (st.lost) {
        signalRecoveredAt = 0;
        closeSignalResumePrompt();
        const reason = st.noData ? "ไม่มีข้อมูล EEG เข้ามาเกิน 3 วินาที" : "คุณภาพสัญญาณ O1/O2 ต่ำกว่า 60% เกิน 3 วินาที";
        let pausedNow = false;

        // 1. หยุด Stim Calibration (ถ้ากำลังรันอยู่)
        if (typeof StimCalibration !== "undefined" && StimCalibration.isRunning() && !signalLostPausedCalib) {
            signalLostPausedCalib = true;
            StimCalibration.pause();
            pausedNow = true;
        }
        // 2. หยุดการทดลองหลัก (ถ้ากำลังรันอยู่)
        if (typeof state !== "undefined" && state.isRunning && !signalLostPausedExp) {
            signalLostPausedExp = true;
            if (typeof pauseExperiment === "function") pauseExperiment();
            else state.isRunning = false;
            pausedNow = true;
        }
        if (pausedNow) {
            signalLostReason = reason;
            if (typeof markRecordingEvent === "function") markRecordingEvent("SIGNAL_LOST", { note: reason });
            showSubjectSignalPause(true);
            if (typeof showToast === "function") showToast(`⚠️ หยุดการกระตุ้น — ${reason}`);
        }
        return;
    }

    // ผู้วิจัยกดเริ่ม/ทำต่อเองจากแผงควบคุมแล้ว -> ไม่ต้องถามซ้ำ
    if (signalLostPausedExp && typeof state !== "undefined" && state.isRunning) signalLostPausedExp = false;
    if (signalLostPausedCalib && typeof StimCalibration !== "undefined" && StimCalibration.isRunning()) signalLostPausedCalib = false;
    if (!signalLostPausedCalib && !signalLostPausedExp) { closeSignalResumePrompt(); showSubjectSignalPause(false); }

    // สัญญาณกลับมาแล้ว -> รอให้นิ่ง แล้วถามผู้วิจัย (ไม่ทำต่อเอง)
    if ((signalLostPausedCalib || signalLostPausedExp) && st.healthyNow) {
        if (signalRecoveredAt === 0) {
            signalRecoveredAt = now;
        } else if ((now - signalRecoveredAt) >= SIGNAL_RESUME_MS && !document.getElementById("signal-resume-modal")) {
            if (typeof markRecordingEvent === "function") markRecordingEvent("SIGNAL_BACK", { note: signalLostReason });
            openSignalResumePrompt();
        }
    } else if (!st.healthyNow) {
        signalRecoveredAt = 0;
    }
}
setInterval(checkSignalWatchdog, SIGNAL_CHECK_MS);

function pushEEGRow(row) {
    for (let ch = 0; ch < EEG_N_CH; ch++) {
        eegBuffers[ch].push(Number(row[ch]) || 0);
        if (eegBuffers[ch].length > EEG_BUF_LEN) eegBuffers[ch].shift();
    }
}

/** รับแพ็กเก็ตจริง: samples = [[Pz,O1,O2], ...] (ถ้าไม่มี ใช้ channels ค่าเดียว) */
window.ingestRealEEGPacket = function (samples, channels) {
    if (Array.isArray(samples)) {
        // นับว่ามีสัญญาณเฉพาะเมื่อได้ sample ใหม่จริง (backend ส่ง samples: [] ทุก 20 ms แม้ไม่มีข้อมูลใหม่)
        if (samples.length > 0) lastRealPacketAt = performance.now();
        for (const row of samples) {
            if (Array.isArray(row) && row.length >= EEG_N_CH) pushEEGRow(row);
        }
        return;
    }
    window.ingestRealEEGChannels(channels);
};

// รองรับ backend รุ่นเก่า (ส่งเฉพาะค่าล่าสุด 1 ค่า)
window.ingestRealEEGChannels = function (channels) {
    if (!Array.isArray(channels) || channels.length < EEG_N_CH) return;
    lastRealPacketAt = performance.now();
    pushEEGRow(channels);
};

function drawEEGCanvas(canvas, hasRecentRealData, isDark) {
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return; // แท็บที่ซ่อนอยู่ ไม่ต้องวาด
    const dpr = window.devicePixelRatio || 1;
    const targetW = Math.floor(rect.width * dpr);
    const targetH = Math.floor(rect.height * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
    }
    const ctx = canvas.getContext("2d");
    const w = canvas.width;
    const h = canvas.height;
    const colors = ["#059669", "#0284c7", "#d97706"]; // Pz, O1, O2

    ctx.fillStyle = isDark ? "#1f2836" : "#ffffff";
    ctx.fillRect(0, 0, w, h);

    const rowH = h / EEG_N_CH;
    for (let ch = 0; ch < EEG_N_CH; ch++) {
        const centerY = rowH * ch + rowH / 2;

        ctx.strokeStyle = isDark ? "#2f3a4c" : "#f1f5f9";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, centerY);
        ctx.lineTo(w, centerY);
        ctx.stroke();

        if (ch > 0) {
            ctx.strokeStyle = isDark ? "#3d4b60" : "#e2e8f0";
            ctx.beginPath();
            ctx.moveTo(0, rowH * ch);
            ctx.lineTo(w, rowH * ch);
            ctx.stroke();
        }

        const buf = eegBuffers[ch];
        ctx.strokeStyle = hasRecentRealData ? colors[ch] : (isDark ? "#4a5a71" : "#cbd5e1");
        ctx.lineWidth = 1.4 * dpr;
        ctx.beginPath();
        for (let i = 0; i < buf.length; i++) {
            const x = (i / (buf.length - 1)) * w;
            const clampedUv = Math.max(-100, Math.min(100, buf[i]));
            const y = centerY - (clampedUv / 100) * (rowH * 0.42);
            if (i === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
        }
        ctx.stroke();
    }
}

function startEEGMonitor() {
    if (eegAnimId) return;

    function drawFrame() {
        const isDark = document.documentElement.classList.contains("dark");
        const hasRecentRealData = (performance.now() - lastRealPacketAt) < 1500;
        if (!hasRecentRealData) {
            // ไม่มีข้อมูลจริง → เลื่อนเส้นศูนย์ (สีเทา) ให้รู้ว่ายังไม่ได้รับสัญญาณ
            pushEEGRow([0, 0, 0]);
        }

        for (const id of EEG_CANVAS_IDS) {
            const canvas = document.getElementById(id);
            if (canvas) drawEEGCanvas(canvas, hasRecentRealData, isDark);
        }
        eegAnimId = requestAnimationFrame(drawFrame);
    }

    eegAnimId = requestAnimationFrame(drawFrame);
}

// ส่วนที่ main.js / stage2-monitor.js เรียกใช้อยู่เดิม (เดิมไม่มีการประกาศไว้)
window.MonitorCharts = {
    drawEEG() { startEEGMonitor(); },
    start: startEEGMonitor,
};

if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", startEEGMonitor);
} else {
    startEEGMonitor();
}
