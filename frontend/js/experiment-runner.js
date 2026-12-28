let lastSentStatusKey = "";
// รอผลวิเคราะห์ EEG ของรอบนั้นหลังส่ง TRIAL_END (PSD + FFT + CCA + FBCCA ใช้ราว 20–50 ms, รอสูงสุด 1 วินาที)
const TRIAL_RESULT_WAIT_MS = 1000;
let pendingTrialEnd = null;
let isFatigueModalOpen = false;
let currentTrialTiming = {
    trialStartTimeISO: null,
    trialStartEpochMs: 0,
    stimStartEpochMs: 0,
    trialEndSentEpochMs: 0
};

window.isPerclosRecording = false;

/**
 * เรียกเมื่อกดเริ่มแสดงตัวกระตุ้น เพื่อเปิดการคำนวณ PERCLOS
 * @param {boolean} reset - true หากต้องการล้างประวัติ PERCLOS เก่าก่อนเริ่มใหม่
 */
window.startPerclosRecording = function (reset = true) {
    if (reset) {
        // ล้าง buffer หรือประวัติการหลับตาเดิม (ปรับชื่อตัวแปรให้ตรงกับที่มีในไฟล์)
        if (typeof perclosHistory !== "undefined" && Array.isArray(perclosHistory)) {
            perclosHistory.length = 0;
        }
        if (typeof eyeStateHistory !== "undefined" && Array.isArray(eyeStateHistory)) {
            eyeStateHistory.length = 0;
        }
        if (typeof window.latestPerclosResult === "object" && window.latestPerclosResult !== null) {
            window.latestPerclosResult.perclos = 0;
            window.latestPerclosResult.vigilanceLevel = "Standby";
        }
        // รีเซ็ตเวลาเริ่มต้น Warm-up (ถ้ามี)
        if (typeof perclosStartTime !== "undefined") {
            perclosStartTime = Date.now();
        }
    }
    window.isPerclosRecording = true;
};

/**
 * เรียกเมื่อหยุดการทดลอง หรือจบตัวกระตุ้น
 */
window.stopPerclosRecording = function () {
    window.isPerclosRecording = false;
};

function isDarkThemeActive(targetDoc = document) {
    return document.documentElement.classList.contains("dark") ||
        (targetDoc && targetDoc.documentElement && targetDoc.documentElement.classList.contains("dark")) ||
        localStorage.getItem("ssvep_theme") === "dark";
}

// =========================================================================
// PERSONALIZED STIMULUS MODE (ผลจาก Stim Calibration)
// แต่ละตำแหน่ง/ความถี่พื้นฐานคงเดิม เปลี่ยนเฉพาะ StimID ตามผลรายบุคคล
// =========================================================================
const PERSONALIZED_KEY = "Personalized|personalized";
const LEGACY_CONDITION_KEYS = ["Checkerboard|single", "Checkerboard|harmonic", "Dot 80|single", "Dot 80|harmonic", "Dot 160|single", "Dot 160|harmonic"];
let lastLegacyConfig = { pattern: "Checkerboard", freqMode: "single" };

function isPersonalizedActive() {
    return state.config.freqMode === "personalized" && Boolean(state.personalizedStim && state.personalizedStim.map);
}

// ---------- โหมดตามที่เลือกตอนลงทะเบียน ----------
// Calibrate ก่อนการกระตุ้น -> โปรโตคอล = 1 เงื่อนไข (Personalized ตามผล Calibration)
// ไม่มี Calibrate         -> โปรโตคอลเดิม 6 เงื่อนไข
function isCalibrateFirstMode() {
    return Boolean(state.subject && state.subject.calibrateFirst);
}
function requiredConditionCount() {
    return isCalibrateFirstMode() ? 1 : 6;
}
function isProtocolKey(key) {
    return isCalibrateFirstMode() ? key === PERSONALIZED_KEY : LEGACY_CONDITION_KEYS.includes(key);
}
function getProtocolDoneCount() {
    return isCalibrateFirstMode() ? (state.completedConditions[PERSONALIZED_KEY] ? 1 : 0) : countLegacyDone();
}

function countLegacyDone() {
    return LEGACY_CONDITION_KEYS.filter(k => Boolean(state.completedConditions[k])).length;
}

function getPersonalizedTargetStyle(target) {
    const stimId = state.personalizedStim?.map?.[target.single];
    const cat = (typeof StimulusEngine !== "undefined" && StimulusEngine.STIM_CATALOG) ? StimulusEngine.STIM_CATALOG[stimId] : null;
    return cat ? { stimId, pattern: cat.pattern, freqMode: cat.freqMode } : null;
}

function getPersonalizedPerTarget() {
    const out = {};
    StimulusEngine.TARGETS.forEach(t => {
        const st = getPersonalizedTargetStyle(t);
        if (st) out[t.pos] = { pattern: st.pattern, freqMode: st.freqMode, stimId: st.stimId };
    });
    return out;
}

function getPersonalizedStatusExtra() {
    if (!isPersonalizedActive()) return {};
    const modes = {};
    Object.entries(getPersonalizedPerTarget()).forEach(([pos, v]) => { modes[pos] = v.freqMode; });
    return { target_modes: modes };
}

// สตริงความถี่ของเป้าหมาย (รองรับ Personalized ที่แต่ละตำแหน่งเป็น Fundamental/Mixed ต่างกัน)
function getTargetFreqStr(targetObj, freqModeLabel) {
    let mode = freqModeLabel;
    if (isPersonalizedActive()) {
        const st = getPersonalizedTargetStyle(targetObj);
        if (st) mode = st.freqMode;
    }
    return mode === "Mixed" ? targetObj.mixed.join(", ") : `${targetObj.single}`;
}

function getCurrentConditionCode() {
    if (isPersonalizedActive()) return "Personalized";
    const freqModeLabel = state.config.freqMode === "harmonic" ? "Mixed" : "Fundamental";
    return `${state.config.pattern}_${freqModeLabel}`;
}

function getCurrentConditionThaiLabel() {
    if (state.config.freqMode === "personalized") return "Personalized (เฉพาะบุคคล)";
    return state.config.freqMode === "harmonic" ? "ผสมฮาร์มอนิกส์" : "ความถี่เดี่ยว";
}

function exitPersonalizedIfNeeded() {
    if (state.config.freqMode === "personalized") {
        state.config.pattern = lastLegacyConfig.pattern;
        state.config.freqMode = lastLegacyConfig.freqMode;
    }
}

function setPersonalizedMode(on) {
    if (state.isRunning) return;
    if (on) {
        if (!state.personalizedStim || !state.personalizedStim.map) {
            showToast("ยังไม่มีผล Stim Calibration ที่ครบ 5 ความถี่");
            return;
        }
        if (state.config.freqMode !== "personalized") {
            lastLegacyConfig = { pattern: state.config.pattern, freqMode: state.config.freqMode };
        }
        state.config.pattern = "Personalized";
        state.config.freqMode = "personalized";
    } else {
        exitPersonalizedIfNeeded();
    }
    // อัปเดตปุ่มเลือกรูปแบบ/ความถี่เดิมให้ตรงสถานะ
    const legacyPattern = state.config.freqMode === "personalized" ? null : state.config.pattern;
    PATTERNS.forEach(p => {
        const btn = document.getElementById(`pat-${p}`);
        if (!btn) return;
        const active = p === legacyPattern;
        btn.className = active
            ? "pat-btn py-3.5 px-1 rounded-xl bg-white text-[#076875] shadow-sm ring-1 ring-[#087f8c]/25 text-center transition-all cursor-pointer"
            : "pat-btn py-3.5 px-1 rounded-xl text-slate-500 hover:text-slate-800 hover:bg-white/60 text-center transition-all cursor-pointer";
    });
    if (state.config.freqMode !== "personalized") {
        setFreqMode(state.config.freqMode);
    } else {
        ["single", "harmonic"].forEach(m => {
            const b = document.getElementById(`mode-${m}-btn`);
            const d = document.getElementById(`mode-${m}-dot`);
            if (b) b.className = "py-3 px-3 rounded-xl text-slate-500 hover:text-slate-800 hover:bg-white/60 text-center transition-all cursor-pointer";
            if (d) d.className = "w-1.5 h-1.5 rounded-full bg-transparent";
        });
        renderProtocolMatrix();
    }
}

function renderPersonalizedToggle() {
    const box = document.getElementById("personalized-mode-box");
    if (!box) return;
    if (!isCalibrateFirstMode()) { box.innerHTML = ""; return; }   // ไม่มี Calibrate -> ใช้รูปแบบเดิม
    const ps = state.personalizedStim;
    const active = state.config.freqMode === "personalized";
    const done = Boolean(state.completedConditions[PERSONALIZED_KEY]);
    if (!ps || !ps.map) {
        box.innerHTML = `<div class="text-[11px] font-semibold text-slate-400 px-2 py-1.5 rounded-lg border border-dashed border-slate-200 bg-slate-50">
            Personalized: ยังไม่มีผล Stim Calibration ครบ 5 ความถี่ (ทำที่แท็บ "Stim Calibration")</div>`;
        return;
    }
    const chips = StimulusEngine.TARGETS.slice().sort((a, b) => a.single - b.single)
        .map(t => `<span class="font-mono text-[10px] font-bold px-1 py-0.5 rounded bg-white border border-[#d9eded] text-[#076875]">${t.single}:${ps.map[t.single]}</span>`).join(" ");
    box.innerHTML = `
        <button type="button" onclick="setPersonalizedMode(${active ? "false" : "true"})"
            class="w-full text-left px-2.5 py-2 rounded-xl border transition-all cursor-pointer ${active
            ? "bg-[#edf7f7] border-[#087f8c] ring-2 ring-[#087f8c]/25"
            : "bg-white border-[#e2e8f0] hover:border-[#087f8c]/50"}">
            <div class="flex items-center justify-between gap-2">
                <span class="text-xs font-bold ${active ? "text-[#076875]" : "text-slate-600"}">${active ? "● " : "○ "}Personalized (${ps.participantId})</span>
                <span class="text-[10px] font-bold ${done ? "text-emerald-600" : "text-slate-400"}">${done ? "✓ ทำแล้ว" : (active ? "ใช้งานอยู่" : "กดเพื่อใช้")}</span>
            </div>
            <div class="flex flex-wrap gap-1 mt-1">${chips}</div>
        </button>`;
}

function renderProtocolMatrix() {
    const grid = document.getElementById("protocol-matrix-grid");
    if (!grid) return;

    const conditions = [];
    PATTERNS.forEach(p => {
        FREQ_MODES.forEach(f => {
            conditions.push({ pattern: p, freqMode: f.id, freqLabel: f.label });
        });
    });

    let doneCount = 0;
    grid.innerHTML = conditions.map((cond, idx) => {
        const key = `${cond.pattern}|${cond.freqMode}`;
        const isDone = Boolean(state.completedConditions[key]);
        const isSelected = state.config.pattern === cond.pattern && state.config.freqMode === cond.freqMode;
        if (isDone) doneCount++;

        let cls = "py-1.5 rounded-lg text-center font-mono text-xs font-bold border transition-all cursor-pointer ";
        if (isDone) {
            cls += isSelected
                ? "bg-emerald-600 text-white border-emerald-700 ring-2 ring-[#087f8c]/40"
                : "bg-emerald-50 text-emerald-700 border-emerald-300";
        } else if (isSelected) {
            cls += "bg-[#edf7f7] text-[#076875] border-[#087f8c] ring-2 ring-[#087f8c]/25";
        } else {
            cls += "bg-slate-50 text-slate-500 border-slate-200 hover:border-slate-300";
        }

        return `<button type="button" onclick="selectConditionPair('${cond.pattern}', '${cond.freqMode}')"
            title="${cond.pattern} (${cond.freqLabel})" class="${cls}">${isDone ? "✓" : idx + 1}</button>`;
    }).join("");

    const reqCount = requiredConditionCount();
    const protoDone = getProtocolDoneCount();
    document.getElementById("protocol-progress-label").textContent = `${protoDone} / ${reqCount} เงื่อนไข`;
    document.getElementById("protocol-overall-bar").style.width = `${(protoDone / reqCount) * 100}%`;
    // โหมด Calibrate ก่อนการกระตุ้น: ปิดการเลือก 6 เงื่อนไขเดิม
    const matrixGrid = document.getElementById("protocol-matrix-grid");
    if (matrixGrid) matrixGrid.classList.toggle("opacity-40", isCalibrateFirstMode());
    if (matrixGrid) matrixGrid.classList.toggle("pointer-events-none", isCalibrateFirstMode());
    renderPersonalizedToggle();
    updateRestartButtonState();
}

function updateRestartButtonState() {
    const restartBtn = document.getElementById("btn-restart-cond");
    if (!restartBtn) return;

    const key = `${state.config.pattern}|${state.config.freqMode}`;
    const isCurrentDone = Boolean(state.completedConditions[key]);
    const hasProgress = (state.currentBlockLogs && state.currentBlockLogs.length > 0) ||
        Number(document.getElementById("trial-current")?.textContent || 0) > 0;

    restartBtn.disabled = !(isCurrentDone || hasProgress);
}

function resetCurrentCondition() {
    const key = `${state.config.pattern}|${state.config.freqMode}`;
    const fmThai = getCurrentConditionThaiLabel();
    const condCode = getCurrentConditionCode();

    const isCurrentDone = Boolean(state.completedConditions[key]);
    const hasProgress = (state.currentBlockLogs && state.currentBlockLogs.length > 0) ||
        Number(document.getElementById("trial-current")?.textContent || 0) > 0;

    if (!isCurrentDone && !hasProgress) return;

    pauseExperiment();
    if (typeof stopRecording === "function") stopRecording("reset");

    delete state.completedConditions[key];
    delete state.conditionResults[key];
    state.trialLogs = (state.trialLogs || []).filter(log => log.condition !== condCode);

    state.currentBlockLogs = [];
    state.activeQueue = [];
    state.activeTrialIndex = 0;
    state.halfwayAsked = false;
    state.hasExportedCSV = false;

    const curEl = document.getElementById("trial-current");
    const barEl = document.getElementById("trial-progress-bar");
    if (curEl) curEl.textContent = "0";
    if (barEl) barEl.style.width = "0%";

    renderClassificationLogUI();
    renderProtocolMatrix();
    autoSaveSession(true);
    showToast(`ลบบันทึกเดิมของ "${state.config.pattern} (${fmThai})" แล้ว พร้อมเริ่มวัดใหม่`);
}

function selectConditionPair(pattern, freqMode) {
    if (state.isRunning) return;
    selectPattern(pattern);
    setFreqMode(freqMode);
}

function selectPattern(pat) {
    if (state.isRunning) return;
    if (isCalibrateFirstMode() && state.config.freqMode === "personalized") {
        showToast("อาสาสมัครคนนี้ใช้ตัวกระตุ้นตามผล Calibration (Personalized)");
        return;
    }
    state.config.pattern = pat;
    if (state.config.freqMode === "personalized") {
        // ออกจากโหมด Personalized: คืนค่าโหมดความถี่เดิมและอัปเดตปุ่ม
        setFreqMode(lastLegacyConfig.freqMode === "personalized" ? "single" : lastLegacyConfig.freqMode);
    }
    PATTERNS.forEach(p => {
        const btn = document.getElementById(`pat-${p}`);
        if (!btn) return;
        const active = p === pat;
        btn.className = active
            ? "pat-btn py-3.5 px-1 rounded-xl bg-white text-[#076875] shadow-sm ring-1 ring-[#087f8c]/25 text-center transition-all cursor-pointer"
            : "pat-btn py-3.5 px-1 rounded-xl text-slate-500 hover:text-slate-800 hover:bg-white/60 text-center transition-all cursor-pointer";
        const labelDiv = btn.querySelector("div");
        if (labelDiv) {
            labelDiv.className = active
                ? "text-[14.5px] sm:text-[15px] font-bold tracking-tight whitespace-nowrap"
                : "text-[14.5px] sm:text-[15px] font-semibold tracking-tight whitespace-nowrap";
        }
    });
    renderProtocolMatrix();
}

function setFreqMode(mode) {
    if (state.isRunning) return;
    if (isCalibrateFirstMode() && state.config.freqMode === "personalized" && mode !== "personalized") {
        showToast("อาสาสมัครคนนี้ใช้ตัวกระตุ้นตามผล Calibration (Personalized)");
        return;
    }
    const leavingPersonalized = state.config.freqMode === "personalized" && mode !== "personalized";
    state.config.freqMode = mode;
    if (leavingPersonalized) {
        const pat = PATTERNS.includes(state.config.pattern) ? state.config.pattern
            : (PATTERNS.includes(lastLegacyConfig.pattern) ? lastLegacyConfig.pattern : "Checkerboard");
        selectPattern(pat);
    }
    const singleBtn = document.getElementById("mode-single-btn");
    const harmonicBtn = document.getElementById("mode-harmonic-btn");
    const singleDot = document.getElementById("mode-single-dot");
    const harmonicDot = document.getElementById("mode-harmonic-dot");

    if (singleBtn) {
        singleBtn.className = mode === "single"
            ? "py-3 px-3 rounded-xl bg-white text-[#076875] shadow-sm ring-1 ring-[#087f8c]/25 text-center transition-all cursor-pointer"
            : "py-3 px-3 rounded-xl text-slate-500 hover:text-slate-800 hover:bg-white/60 text-center transition-all cursor-pointer";
    }
    if (harmonicBtn) {
        harmonicBtn.className = mode === "harmonic"
            ? "py-3 px-3 rounded-xl bg-white text-[#076875] shadow-sm ring-1 ring-[#087f8c]/25 text-center transition-all cursor-pointer"
            : "py-3 px-3 rounded-xl text-slate-500 hover:text-slate-800 hover:bg-white/60 text-center transition-all cursor-pointer";
    }
    if (singleDot) singleDot.className = mode === "single" ? "w-1.5 h-1.5 rounded-full bg-[#087f8c]" : "w-1.5 h-1.5 rounded-full bg-transparent";
    if (harmonicDot) harmonicDot.className = mode === "harmonic" ? "w-1.5 h-1.5 rounded-full bg-[#087f8c]" : "w-1.5 h-1.5 rounded-full bg-transparent";
    renderProtocolMatrix();
}

function setQuickTrials(n) {
    if (state.isRunning) return;
    const inputEl = document.getElementById("total-trials-input");
    if (inputEl) inputEl.value = n;
    regenerateBalancedQueue();
}

function regenerateBalancedQueue() {
    const inputEl = document.getElementById("total-trials-input");
    const n = Math.max(1, Math.min(300, Number(inputEl?.value) || state.config.totalTrials || 60));
    state.config.totalTrials = n;
    const dispEl = document.getElementById("trial-total-disp");
    if (dispEl) dispEl.textContent = n;

    document.querySelectorAll(".quick-trial-btn").forEach(btn => {
        const active = Number(btn.dataset.trials) === n;
        btn.className = active
            ? "quick-trial-btn px-3 py-1 text-sm font-mono font-bold rounded-lg bg-white text-[#076875] shadow-2xs ring-1 ring-[#087f8c]/25 cursor-pointer transition-all"
            : "quick-trial-btn px-3 py-1 text-sm font-mono font-semibold rounded-lg text-slate-500 hover:text-slate-800 cursor-pointer transition-all";
    });

    updateTimingSummary();
}

function updateTimingSummary() {
    const trials = Math.max(1, parseInt(document.getElementById("total-trials-input")?.value, 10) || 60);
    const cue = parseFloat(document.getElementById("dur-cue")?.value) || 1.0;
    const flicker = parseFloat(document.getElementById("dur-flicker")?.value) || 6.0;
    const rest = parseFloat(document.getElementById("dur-rest")?.value) || 6.0;

    const perTrialSec = cue + flicker + rest;
    const totalSec = Math.round(trials * perTrialSec);
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;

    const pill = document.getElementById("timing-summary-pill");
    const estText = document.getElementById("estimated-duration-text");
    if (pill) pill.textContent = `รวม ${perTrialSec.toFixed(1)} วิ/รอบ`;
    if (estText) estText.textContent = `${mins} นาที ${secs} วิ`;
}

function isSubjectRegistered() {
    const subId = (state.subject?.id || "").trim();
    const subAge = Number(state.subject?.age);
    const subGender = (state.subject?.gender || "").trim();
    return Boolean(subId && subAge > 0 && subGender);
}

function updateStartButtonRegistrationState() {
    const startBtn = document.getElementById("btn-start-exp");
    if (!startBtn) return;

    const registered = isSubjectRegistered();
    if (!registered) {
        startBtn.disabled = true;
        startBtn.title = "กรุณาลงทะเบียนข้อมูลอาสาสมัครในขั้นตอนที่ 1 ก่อนเริ่มการกระตุ้น";
        startBtn.classList.add("opacity-50", "cursor-not-allowed");
    } else if (!state.isRunning) {
        startBtn.disabled = false;
        startBtn.title = "";
        startBtn.classList.remove("opacity-50", "cursor-not-allowed");
    }
}

// =========================================================================
// REAL-TIME CLASSIFICATION LOG
// =========================================================================
// แตกผล 4 วิธีจาก TRIAL_RESULT เป็นฟิลด์แบน ๆ สำหรับ Trial log / Excel
function flattenMethodResults(realData, targetPos) {
    const out = {
        feedbackMethod: realData.feedbackMethod || "PSD",
        analysisWindowSec: realData.windowSec ?? null,
    };
    const methods = realData.methods || {};
    ["PSD", "FFT", "CCA", "FBCCA"].forEach(m => {
        const r = methods[m] || {};
        out[`m${m}_pred`] = r.pred || "";
        out[`m${m}_freq`] = r.freq || "";
        out[`m${m}_score`] = r.score ?? null;
        out[`m${m}_correct`] = r.pred ? (r.pred === targetPos ? 1 : 0) : null;
    });
    return out;
}

function classifyTrialResponse(targetObj, freqModeLabel, expectedTrialNum) {
    const realData = window.latestRealEEGResult;
    let predictedPos = null;
    let methodFields = {};

    if (realData && realData.predictedPos) {
        if (realData.trialNum === null || realData.trialNum === expectedTrialNum) {
            predictedPos = realData.predictedPos;
            methodFields = flattenMethodResults(realData, targetObj.pos);
        }
        realData.predictedPos = null;
        realData.trialNum = null;
        realData.methods = null;
    }

    const targetPosTh = TARGET_POS_THAI[targetObj.pos] || targetObj.pos;
    const targetFreqStr = `${getTargetFreqStr(targetObj, freqModeLabel)} Hz`;

    if (!predictedPos) {
        return {
            ...methodFields,
            isCorrect: false,
            predictedPos: "no_signal",
            targetLabel: `${targetPosTh} (${targetFreqStr})`,
            predictedLabel: "ไม่มีสัญญาณ EEG (No Signal)"
        };
    }

    const isCorrect = (predictedPos === targetObj.pos);
    const predictedObj = (typeof StimulusEngine !== "undefined"
        ? StimulusEngine.TARGETS.find(t => t.pos === predictedPos)
        : null) || targetObj;

    const predPosTh = TARGET_POS_THAI[predictedObj.pos] || predictedObj.pos;
    const predFreqStr = `${getTargetFreqStr(predictedObj, freqModeLabel)} Hz`;

    return {
        ...methodFields,
        isCorrect,
        predictedPos,
        targetLabel: `${targetPosTh} (${targetFreqStr})`,
        predictedLabel: `${predPosTh} (${predFreqStr})`
    };
}

function clearClassificationLog() {
    state.currentBlockLogs = [];
    renderClassificationLogUI();
}

function renderClassificationLogUI() {
    const logs = state.currentBlockLogs || [];
    const correctCount = logs.filter(l => l.isCorrect).length;
    const incorrectCount = logs.length - correctCount;
    const accText = logs.length > 0 ? `${((correctCount / logs.length) * 100).toFixed(0)}%` : "—";

    const cEl = document.getElementById("clf-correct-count");
    const iEl = document.getElementById("clf-incorrect-count");
    const aEl = document.getElementById("clf-live-accuracy");
    const listEl = document.getElementById("clf-log-list");

    if (cEl) cEl.textContent = correctCount;
    if (iEl) iEl.textContent = incorrectCount;
    if (aEl) aEl.textContent = accText;
    if (!listEl) return;

    if (logs.length === 0) {
        listEl.innerHTML = `
            <div id="clf-empty-state"
                class="flex-1 flex flex-col items-center justify-center text-center px-4 py-3 border border-dashed border-slate-200 rounded-xl bg-[#f8fafb]">
                <span class="text-xs font-bold text-slate-700">ยังไม่มีผลการจำแนกในชุดนี้</span>
                <span class="text-[11px] font-medium text-slate-500 mt-1">เมื่อจบแต่ละรอบ ระบบจะรายงานเป้าหมายและผลที่นี่</span>
            </div>`;
        return;
    }

    listEl.innerHTML = [...logs].reverse().map(item => {
        const rowBorder = item.isCorrect ? "border-emerald-200/80 bg-white" : "border-rose-200 bg-rose-50/40";
        const badge = item.isCorrect
            ? `<span class="px-2 py-0.5 rounded-md bg-emerald-50 border border-emerald-200 text-emerald-700 font-bold text-[10px] shrink-0">✓ ถูกต้อง</span>`
            : `<span class="px-2 py-0.5 rounded-md bg-rose-50 border border-rose-200 text-rose-700 font-bold text-[10px] shrink-0">✕ ผิด</span>`;

        return `
            <div class="px-2.5 py-2 rounded-xl border ${rowBorder} flex items-center justify-between gap-2 text-xs">
                <div class="min-w-0">
                    <div class="flex items-center gap-1.5">
                        <span class="font-mono font-bold text-slate-500">#${item.trialNum}</span>
                        <span class="font-bold text-[#14283f] truncate">เป้าหมายที่มอง: ${item.targetLabel}</span>
                    </div>
                    <div class="text-[10.5px] text-slate-500 mt-0.5 truncate">
                        ผลจากสัญญาณ EEG: <strong class="${item.isCorrect ? 'text-emerald-700' : 'text-rose-600'}">${item.predictedLabel}</strong>
                    </div>
                </div>
                ${badge}
            </div>`;
    }).join("");
}

// =========================================================================
// POPUP แจ้งผลทายถูก/ผิดทุกรอบ (รองรับ Dark/Light Mode โทนดำ-เทา)
// =========================================================================
function showTrialFeedbackPopup(clfResult, trialNum, totalTrials) {
    if (!isDualScreenActive() || !externalSubjectWin || !externalSubjectWin.document) {
        return;
    }

    const doc = externalSubjectWin.document;
    const old = doc.getElementById("trial-instant-feedback-popup");
    if (old) old.remove();

    const isDark = isDarkThemeActive(doc);
    const isCorrect = clfResult.isCorrect;

    const overlay = doc.createElement("div");
    overlay.id = "trial-instant-feedback-popup";
    overlay.style.cssText = `position:fixed;inset:0;z-index:9999;display:flex;align-items:center;justify-content:center;background:${isDark ? "rgba(0,0,0,0.78)" : "rgba(15,23,42,0.62)"};backdrop-filter:blur(5px);padding:24px;`;

    const badgeColor = isCorrect ? (isDark ? "#34d399" : "#059669") : (isDark ? "#fb7185" : "#e11d48");
    const badgeBg = isCorrect
        ? (isDark ? "rgba(16, 185, 129, 0.16)" : "#ecfdf5")
        : (isDark ? "rgba(244, 63, 94, 0.16)" : "#fff1f2");

    const cardBg = isDark ? "#253042" : "#ffffff";
    const cardBorder = isDark ? "#33404f" : "#e2e8f0";
    const boxBg = isDark ? "#2c3849" : "#f8fafc";
    const boxBorder = isDark ? "#3d4b60" : "#e2e8f0";
    const textMain = isDark ? "#e8edf4" : "#0f172a";
    const textSub = isDark ? "#9fb0c4" : "#64748b";
    const dashBorder = isDark ? "#3d4b60" : "#cbd5e1";

    const iconSvg = isCorrect
        ? `<svg width="52" height="52" viewBox="0 0 24 24" fill="none" stroke="${badgeColor}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>`
        : `<svg width="52" height="52" viewBox="0 0 24 24" fill="none" stroke="${badgeColor}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>`;

    overlay.innerHTML = `
        <div style="width:100%;max-width:600px;background:${cardBg};border-radius:34px;padding:36px 34px;box-shadow:0 30px 70px -15px rgba(0,0,0,0.45);border:1.5px solid ${cardBorder};text-align:center;font-family:'Noto Sans Thai',sans-serif;">
            <div style="font-size:16px;font-weight:700;color:${textSub};">ผลการวิเคราะห์คลื่นสมอง • รอบที่ ${trialNum} / ${totalTrials}</div>
            
            <div style="width:88px;height:88px;border-radius:26px;background:${badgeBg};display:flex;align-items:center;justify-content:center;margin:18px auto;">
                ${iconSvg}
            </div>
            
            <div style="font-size:38px;font-weight:800;color:${badgeColor};line-height:1.15;">
                ${isCorrect ? "ถูกต้อง!" : "ผิด"}
            </div>

            <div style="margin-top:22px;padding:18px 22px;border-radius:20px;background:${boxBg};border:1.5px solid ${boxBorder};text-align:left;font-size:18px;line-height:1.8;">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;">
                    <span style="color:${textSub};font-weight:600;">เป้าหมายที่มอง:</span>
                    <strong style="color:${textMain};font-size:19px;">${clfResult.targetLabel}</strong>
                </div>
                <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;margin-top:10px;padding-top:10px;border-top:1.5px dashed ${dashBorder};">
                    <span style="color:${textSub};font-weight:600;">ผลจากสัญญาณ EEG:</span>
                    <strong style="color:${badgeColor};font-size:19px;">${clfResult.predictedLabel}</strong>
                </div>
            </div>

            <div style="margin-top:20px;font-size:15px;font-weight:600;color:${textSub};">
                ${trialNum % 5 === 0 ? "กำลังเปิดแบบประเมินความล้า..." : "กำลังเริ่มตัวกระตุ้นรอบถัดไปอัตโนมัติ..."}
            </div>
        </div>
    `;
    doc.body.appendChild(overlay);
}

function hideTrialFeedbackPopup() {
    if (externalSubjectWin && externalSubjectWin.document) {
        const el = externalSubjectWin.document.getElementById("trial-instant-feedback-popup");
        if (el) el.remove();
    }
}

// =========================================================================
// POPUP ประเมินความล้า 2 ขั้นตอน (รองรับ Dark/Light Mode โทนดำ-เทา)
// =========================================================================
function openEvery5TrialsFatigueModal(trialNum, totalTrials, isFinalBlockEnd = false) {
    isFatigueModalOpen = true;
    pauseExperiment();

    const doneCount = getProtocolDoneCount();
    const reqCount = requiredConditionCount();
    const currentKey = `${state.config.pattern}|${state.config.freqMode}`;
    const isLegacyKey = isProtocolKey(currentKey);
    const projectedDoneCount = (state.completedConditions[currentKey] || !isLegacyKey) ? doneCount : doneCount + 1;
    const isAll6Completed = isFinalBlockEnd && (projectedDoneCount >= reqCount);

    if (!state.fatigueCheckpointLogs) state.fatigueCheckpointLogs = [];
    if (typeof state.finalMentalFatigue !== "number") state.finalMentalFatigue = 3;
    if (typeof state.finalEyeFatigue !== "number") state.finalEyeFatigue = 3;

    const targetWin = (isDualScreenActive() && externalSubjectWin && externalSubjectWin.document)
        ? externalSubjectWin
        : window;
    const doc = targetWin.document;

    if (targetWin !== window) {
        targetWin.focus();
        showToast(isFinalBlockEnd
            ? `ส่งแบบประเมินจบเงื่อนไขไปยังหน้าจอผู้ทดสอบแล้ว`
            : `ส่งแบบสอบถามความล้า (ครบ ${trialNum} รอบ) ไปยังหน้าจอผู้ทดสอบแล้ว`);
    }

    const old = doc.getElementById("dual-fatigue-survey-modal");
    if (old) old.remove();

    const isDark = isDarkThemeActive(doc);

    const th = isDark ? {
        backdrop: "rgba(0,0,0,0.82)",
        cardBg: "#253042",
        cardBorder: "1.5px solid #33404f",
        boxBg: "#2c3849",
        boxBorder: "#3d4b60",
        optBg: "#1f2836",
        optBorder: "#3d4b60",
        optText: "#e8edf4",
        optSub: "#9fb0c4",
        selBg: "rgba(245, 158, 11, 0.18)",
        selBorder: "2.5px solid #f59e0b",
        selNum: "#fbbf24",
        selSub: "#fcd34d",
        title: "#ffffff",
        textMain: "#e8edf4",
        textSub: "#9fb0c4",
        badgeBg: "rgba(13, 148, 136, 0.20)",
        badgeBorder: "#14b8a6",
        badgeText: "#5eead4",
        stepActiveLbl: "#5eead4",
        stepInactiveBar: "#3d4b60",
        stepInactiveLbl: "#71717a",
        primaryBtnBg: "#0d9488",
        backBtnBg: "#2c3849",
        backBtnBorder: "#3d4b60",
        backBtnText: "#e8edf4",
        contBoxBg: "rgba(13, 148, 136, 0.12)",
        contBoxBorder: "rgba(45, 212, 191, 0.35)",
        stopBtnBg: "#1f2836",
        stopBtnBorder: "rgba(244, 63, 94, 0.45)",
        stopBtnText: "#fda4af",
        gaugeTrack: "#3d4b60",
        pillInactiveBg: "#1f2836",
        pillInactiveBorder: "#3d4b60",
        pillInactiveText: "#71717a"
    } : {
        backdrop: "rgba(15,23,42,0.68)",
        cardBg: "#ffffff",
        cardBorder: "1.5px solid #e2e8f0",
        boxBg: "#f8fafc",
        boxBorder: "#e2e8f0",
        optBg: "#ffffff",
        optBorder: "#cbd5e1",
        optText: "#1e293b",
        optSub: "#475569",
        selBg: "#fffbeb",
        selBorder: "2.5px solid #f59e0b",
        selNum: "#b45309",
        selSub: "#92400e",
        title: "#0f172a",
        textMain: "#0f172a",
        textSub: "#475569",
        badgeBg: "#f0fdfa",
        badgeBorder: "#99f6e4",
        badgeText: "#0f766e",
        stepActiveLbl: "#076875",
        stepInactiveBar: "#e2e8f0",
        stepInactiveLbl: "#94a3b8",
        primaryBtnBg: "#0d1526",
        backBtnBg: "#ffffff",
        backBtnBorder: "#cbd5e1",
        backBtnText: "#334155",
        contBoxBg: "#f0fdfa",
        contBoxBorder: "#99f6e4",
        stopBtnBg: "#ffffff",
        stopBtnBorder: "#fda4af",
        stopBtnText: "#be123c",
        gaugeTrack: "#E2E8F0",
        pillInactiveBg: "#ffffff",
        pillInactiveBorder: "#e2e8f0",
        pillInactiveText: "#94a3b8"
    };

    const scaleLabels = [
        { val: 1, title: "1", sub: "ไม่ล้าเลย" },
        { val: 2, title: "2", sub: "ล้าเล็กน้อย" },
        { val: 3, title: "3", sub: "ล้าปานกลาง" },
        { val: 4, title: "4", sub: "ล้ามาก" },
        { val: 5, title: "5", sub: "ล้าที่สุด" }
    ];

    const renderScaleButtons = (groupName, currentVal) => {
        return scaleLabels.map(item => {
            const isSel = item.val === currentVal;
            const bg = isSel ? th.selBg : th.optBg;
            const border = isSel ? th.selBorder : `1.5px solid ${th.optBorder}`;
            const numColor = isSel ? th.selNum : th.optText;
            const subColor = isSel ? th.selSub : th.optSub;
            return `
                <button type="button" data-group="${groupName}" data-val="${item.val}"
                    style="padding:20px 8px;border-radius:18px;background:${bg};border:${border};text-align:center;cursor:pointer;transition:all 0.15s;">
                    <div style="font-size:28px;font-weight:800;color:${numColor};font-family:monospace;line-height:1.1;">${item.title}</div>
                    <div style="font-size:14px;font-weight:700;color:${subColor};margin-top:6px;">${item.sub}</div>
                </button>
            `;
        }).join("");
    };

    const continueSectionHtml = !isAll6Completed
        ? `
            <div style="background:${th.contBoxBg};border:2px solid ${th.contBoxBorder};border-radius:22px;padding:20px 22px;margin-top:20px;text-align:center;">
                <div style="font-size:19px;font-weight:800;color:${th.title};">
                    ${isFinalBlockEnd
            ? `เสร็จสิ้นเงื่อนไขที่ ${projectedDoneCount} / ${reqCount} แล้ว คุณต้องการทำเงื่อนไขถัดไปต่อหรือไม่?`
            : `คุณต้องการดำเนินการทดสอบต่อหรือไม่?`}
                </div>
                <div style="font-size:15px;color:${th.textSub};margin-top:5px;">
                    หากรู้สึกตาล้าหรือล้าสมองมาก เลือกหยุดพักได้ พักได้นานเท่าที่ต้องการ แล้วกลับมาทำต่อจากรอบเดิม
                </div>
                <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-top:16px;">
                    <button type="button" id="btn-fatigue-stop-early"
                        style="padding:16px 14px;border-radius:16px;background:${th.stopBtnBg};border:2px solid ${th.stopBtnBorder};color:${th.stopBtnText};font-weight:800;font-size:16px;cursor:pointer;transition:all 0.15s;">
                        ⏸ หยุดพัก <span style="font-family:monospace;font-size:13px;opacity:0.85;">[Enter]</span>
                    </button>
                    <button type="button" id="btn-fatigue-confirm-next"
                        style="padding:16px 14px;border-radius:16px;background:#087f8c;border:none;color:#ffffff;font-weight:800;font-size:16px;cursor:pointer;box-shadow:0 8px 20px -4px rgba(8,127,140,0.4);transition:all 0.15s;">
                        ${isFinalBlockEnd ? "✓ ทำต่อ (ไปเงื่อนไขถัดไป)" : "✓ ทำต่อ (เริ่มรอบถัดไป)"} <span style="font-family:monospace;font-size:13px;opacity:0.85;">[Spacebar]</span>
                    </button>
                </div>
            </div>
        `
        : `
            <div style="margin-top:20px;">
                <button type="button" id="btn-fatigue-confirm-next"
                    style="width:100%;padding:18px 22px;border-radius:18px;background:#087f8c;border:none;color:#ffffff;font-weight:800;font-size:18px;cursor:pointer;box-shadow:0 8px 20px -4px rgba(8,127,140,0.4);">
                    เสร็จสิ้นครบทั้ง ${reqCount} เงื่อนไข • ดูสรุปผลการทดลอง <span style="font-family:monospace;font-size:13px;opacity:0.85;">[Enter / Spacebar]</span>
                </button>
            </div>
        `;

    const modal = doc.createElement("div");
    modal.id = "dual-fatigue-survey-modal";
    modal.style.cssText = `position:fixed;inset:0;z-index:10000;display:flex;align-items:center;justify-content:center;background:${th.backdrop};backdrop-filter:blur(5px);padding:20px;overflow-y:auto;`;

    modal.innerHTML = `
        <div style="width:100%;max-width:780px;background:${th.cardBg};border-radius:34px;padding:32px 34px;box-shadow:0 30px 70px -15px rgba(0,0,0,0.5);border:${th.cardBorder};font-family:'Noto Sans Thai',sans-serif;">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;">
                <span style="padding:7px 16px;border-radius:999px;background:${th.badgeBg};border:1.5px solid ${th.badgeBorder};color:${th.badgeText};font-size:15px;font-weight:700;">
                    ${isFinalBlockEnd
            ? `จบเงื่อนไขที่ ${projectedDoneCount}/${reqCount} (${trialNum}/${totalTrials} รอบ)`
            : `จุดประเมินทุก 5 รอบ (${trialNum} / ${totalTrials} รอบ)`}
                </span>
                <span id="dual-step-kicker" style="font-size:14px;font-weight:700;color:${th.textSub};font-family:monospace;letter-spacing:0.08em;">STEP 1 OF 2</span>
            </div>

            <h3 id="dual-modal-title" style="font-size:26px;font-weight:800;color:${th.title};margin:14px 0 6px 0;">
                ประเมินระดับความล้าของคุณในขณะนี้
            </h3>
            <p id="dual-modal-sub" style="font-size:16px;color:${th.textSub};margin:0 0 18px 0;">
                กรุณาเลือกระดับความรู้สึกทั้ง 2 ด้าน (1 = ไม่ล้าเลย ถึง 5 = ล้าที่สุด)
            </p>

            <!-- Stepper Bar -->
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-bottom:22px;">
                <div>
                    <div id="dual-bar-1" style="height:7px;border-radius:999px;background:#087f8c;transition:0.2s;"></div>
                    <div id="dual-lbl-1" style="font-size:14px;font-weight:700;color:${th.stepActiveLbl};margin-top:6px;">1. ประเมินความล้าทางจิตใจและสายตา</div>
                </div>
                <div>
                    <div id="dual-bar-2" style="height:7px;border-radius:999px;background:${th.stepInactiveBar};transition:0.2s;"></div>
                    <div id="dual-lbl-2" style="font-size:14px;font-weight:600;color:${th.stepInactiveLbl};margin-top:6px;">2. ผลความล้า (EEG) และยืนยันทำต่อ</div>
                </div>
            </div>

            <!-- STEP 1: ถามคะแนนความล้าทางจิตใจ & ทางสายตา -->
            <div id="dual-step-1-body">
                <div id="dual-card-mental" style="background:${th.boxBg};border:1.5px solid ${th.boxBorder};border-radius:20px;padding:18px 20px;margin-bottom:16px;transition:box-shadow 0.15s;">
                    <div style="font-size:18px;font-weight:700;color:${th.textMain};margin-bottom:12px;display:flex;align-items:center;gap:10px;">
                        <span style="display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:9px;background:${isDark ? "rgba(99,102,241,0.22)" : "#e0e7ff"};color:${isDark ? "#a5b4fc" : "#4338ca"};font-size:15px;font-weight:800;">1</span>
                        ความล้าทางจิตใจ / สมอง (Mental Fatigue)
                    </div>
                    <div style="display:grid;grid-template-columns:repeat(5,1fr);gap:10px;">
                        ${renderScaleButtons("mental", state.finalMentalFatigue)}
                    </div>
                </div>

                <div id="dual-card-eye" style="background:${th.boxBg};border:1.5px solid ${th.boxBorder};border-radius:20px;padding:18px 20px;margin-bottom:22px;transition:box-shadow 0.15s;">
                    <div style="font-size:18px;font-weight:700;color:${th.textMain};margin-bottom:12px;display:flex;align-items:center;gap:10px;">
                        <span style="display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:9px;background:${isDark ? "rgba(13,148,136,0.22)" : "#ccfbf1"};color:${isDark ? "#5eead4" : "#0f766e"};font-size:15px;font-weight:800;">2</span>
                        ความล้าทางสายตา / การจ้องมอง (Visual / Eye Fatigue)
                    </div>
                    <div style="display:grid;grid-template-columns:repeat(5,1fr);gap:10px;">
                        ${renderScaleButtons("eye", state.finalEyeFatigue)}
                    </div>
                </div>

                <button type="button" id="btn-dual-go-step2"
                    style="width:100%;padding:18px 24px;border-radius:18px;background:${th.primaryBtnBg};border:none;color:#ffffff;font-weight:800;font-size:18px;cursor:pointer;box-shadow:0 10px 20px -5px rgba(0,0,0,0.3);">
                    ถัดไป • ดูผลการตรวจวัดความล้า → <span style="font-family:monospace;font-size:14px;opacity:0.85;">[Enter]</span>
                </button>
                <div style="text-align:center;font-size:13px;color:${th.textSub};margin-top:10px;">
                    แป้นพิมพ์: กด <b>1–5</b> เลือกการ์ดที่ 1 แล้วระบบเลื่อนไปการ์ดที่ 2 ให้ • กด <b>Enter</b> เพื่อไปต่อ
                </div>
            </div>

            <!-- STEP 2: มาตรวัดความล้าแบบโค้งครึ่งวงกลม + ปุ่มทำต่อ/ไม่ทำต่อ -->
            <div id="dual-step-2-body" style="display:none;">
                <div id="dual-gauge-card" style="border-radius:24px;padding:24px 26px;display:flex;align-items:center;gap:26px;border:2px solid #fde68a;background:rgba(255,251,235,0.55);transition:all 0.2s;">
                    <div style="position:relative;width:200px;height:116px;flex-shrink:0;display:flex;align-items:flex-end;justify-content:center;">
                        <svg viewBox="0 0 180 100" style="width:100%;height:100%;overflow:visible;">
                            <path d="M 15 90 A 75 75 0 0 1 165 90" fill="none" stroke="${th.gaugeTrack}" stroke-width="15" stroke-linecap="round" />
                            <path id="dual-gauge-arc" d="M 15 90 A 75 75 0 0 1 165 90" fill="none" stroke="#F59E0B" stroke-width="15" stroke-linecap="round" stroke-dasharray="235.6" stroke-dashoffset="117.8" style="transition:stroke-dashoffset 0.35s ease, stroke 0.25s ease;" />
                        </svg>
                        <div style="position:absolute;bottom:4px;text-align:center;">
                            <div style="font-size:11px;font-weight:700;color:${th.textSub};letter-spacing:0.6px;">EEG ANALYSIS</div>
                            <div id="dual-gauge-center-lvl" style="font-size:23px;font-weight:800;color:#b45309;line-height:1.1;margin-top:2px;">กำลังคำนวณ...</div>
                        </div>
                    </div>

                    <div style="flex:1;min-width:0;">
                        <div style="font-size:15px;font-weight:600;color:${th.textSub};">ระดับความล้าที่ตรวจวัดได้ (EEG Analysis)</div>
                        <div id="dual-gauge-title" style="font-size:24px;font-weight:800;color:#b45309;margin-top:4px;">
                            กำลังคำนวณระดับความล้า...
                        </div>
                        <div id="dual-gauge-scores" style="font-size:15px;font-weight:700;color:${th.stepActiveLbl};margin-top:6px;font-family:monospace;">
                            คะแนนที่ประเมิน: ใจ ${state.finalMentalFatigue}/5 • ตา ${state.finalEyeFatigue}/5
                        </div>

                        <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-top:14px;text-align:center;font-size:14px;font-weight:700;">
                            <div id="dual-pill-low" style="padding:10px 6px;border-radius:11px;border:1.5px solid ${th.pillInactiveBorder};background:${th.pillInactiveBg};color:${th.pillInactiveText};">น้อย (Low)</div>
                            <div id="dual-pill-med" style="padding:10px 6px;border-radius:11px;border:1.5px solid ${th.pillInactiveBorder};background:${th.pillInactiveBg};color:${th.pillInactiveText};">กลาง (Medium)</div>
                            <div id="dual-pill-high" style="padding:10px 6px;border-radius:11px;border:1.5px solid ${th.pillInactiveBorder};background:${th.pillInactiveBg};color:${th.pillInactiveText};">มาก (High)</div>
                        </div>
                        <div id="dual-gauge-advice" style="margin-top:14px;padding:12px 14px;border-radius:12px;border:1.5px solid ${th.pillInactiveBorder};background:${th.pillInactiveBg};color:${th.stepActiveLbl};font-size:16px;font-weight:700;line-height:1.45;">
                            คำแนะนำ: กำลังคำนวณ...
                        </div>
                    </div>
                </div>

                ${continueSectionHtml}

                <div style="margin-top:14px;text-align:left;">
                    <button type="button" id="btn-dual-back-step1"
                        style="padding:11px 18px;border-radius:12px;background:${th.backBtnBg};border:1.5px solid ${th.backBtnBorder};color:${th.backBtnText};font-size:15px;font-weight:700;cursor:pointer;">
                        « ย้อนกลับไปแก้ไขคะแนน
                    </button>
                </div>
            </div>
        </div>
    `;

    doc.body.appendChild(modal);

    // ขั้นที่ 2: ระดับ น้อย/กลาง/มาก + Advice จากโมเดล (services/fatigue_online.py)
    //   ดูผลก่อน (commit=false) ทุกครั้งที่เข้าขั้นที่ 2 — บันทึกจริงตอนกดทำต่อ/หยุด
    let previewRecord = null;
    let previewSeq = 0;
    const condForModel = getCurrentConditionCode();
    const renderModelGauge = (rec, loading = false) => {
        const totalArcLen = 235.6;
        const arcEl = doc.getElementById("dual-gauge-arc");
        const cardEl = doc.getElementById("dual-gauge-card");
        const titleEl = doc.getElementById("dual-gauge-title");
        const centerLvlEl = doc.getElementById("dual-gauge-center-lvl");
        const scoresEl = doc.getElementById("dual-gauge-scores");
        const adviceEl = doc.getElementById("dual-gauge-advice");
        if (scoresEl) {
            const z = rec && rec.EEG_Z_mean_last10 !== null && rec.EEG_Z_mean_last10 !== undefined ? Number(rec.EEG_Z_mean_last10).toFixed(2) : "—";
            scoresEl.textContent = `คะแนนที่ประเมิน: ใจ ${state.finalMentalFatigue}/5 • ตา ${state.finalEyeFatigue}/5 • EEG z = ${z}`;
        }
        ["dual-pill-low", "dual-pill-med", "dual-pill-high"].forEach(id => {
            const p = doc.getElementById(id);
            if (p) {
                p.style.border = `1.5px solid ${th.pillInactiveBorder}`;
                p.style.background = th.pillInactiveBg;
                p.style.color = th.pillInactiveText;
            }
        });
        if (adviceEl) adviceEl.textContent = loading ? "คำแนะนำ: กำลังคำนวณ..." : `คำแนะนำ: ${rec && rec.Advice ? rec.Advice : "ไม่มีข้อมูลจากโมเดล"}`;
        const level = loading ? null : (rec && rec.EEG_level) || "ไม่มีข้อมูล";
        const ui = {
            "น้อย": { c: isDark ? "#34d399" : "#047857", bg: isDark ? "rgba(16, 185, 129, 0.14)" : "rgba(236,253,245,0.55)", bd: isDark ? "rgba(16, 185, 129, 0.45)" : "#a7f3d0", stroke: "#10B981", pill: "dual-pill-low", pillBg: isDark ? "rgba(16, 185, 129, 0.2)" : "#ecfdf5", fill: 1 / 3, text: "ระดับน้อย", title: "ระดับความล้า: น้อย (Low)" },
            "กลาง": { c: isDark ? "#fbbf24" : "#b45309", bg: isDark ? "rgba(245, 158, 11, 0.14)" : "rgba(255,251,235,0.55)", bd: isDark ? "rgba(245, 158, 11, 0.45)" : "#fde68a", stroke: "#F59E0B", pill: "dual-pill-med", pillBg: isDark ? "rgba(245, 158, 11, 0.2)" : "#fffbeb", fill: 2 / 3, text: "ระดับกลาง", title: "ระดับความล้า: กลาง (Medium)" },
            "มาก": { c: isDark ? "#fb7185" : "#be123c", bg: isDark ? "rgba(244, 63, 94, 0.14)" : "rgba(255,241,242,0.55)", bd: isDark ? "rgba(244, 63, 94, 0.45)" : "#fecdd3", stroke: "#E11D48", pill: "dual-pill-high", pillBg: isDark ? "rgba(244, 63, 94, 0.2)" : "#fff1f2", fill: 1, text: "ระดับมาก", title: "ระดับความล้า: มาก (High)" }
        }[level] || { c: th.stepActiveLbl, bg: th.pillInactiveBg, bd: th.pillInactiveBorder, stroke: "#94a3b8", pill: null, fill: 0,
            text: loading ? "กำลังคำนวณ..." : "ไม่มีข้อมูล", title: loading ? "กำลังคำนวณระดับความล้า..." : "ไม่มีข้อมูล EEG ที่ใช้ได้" };
        if (arcEl) { arcEl.style.strokeDashoffset = totalArcLen * (1 - ui.fill); arcEl.setAttribute("stroke", ui.stroke); }
        if (cardEl) { cardEl.style.borderColor = ui.bd; cardEl.style.background = ui.bg; }
        if (centerLvlEl) { centerLvlEl.textContent = ui.text; centerLvlEl.style.color = ui.c; }
        if (titleEl) { titleEl.textContent = ui.title; titleEl.style.color = ui.c; }
        const box = ui.pill ? doc.getElementById(ui.pill) : null;
        if (box) { box.style.border = `2.5px solid ${ui.stroke}`; box.style.background = ui.pillBg; box.style.color = ui.c; }
    };
    const refreshGaugeDisplay = () => {
        const mySeq = ++previewSeq;
        previewRecord = null;
        renderModelGauge(null, true);
        FatigueModelClient.requestLevel({
            condition: condForModel, mental: state.finalMentalFatigue, eye: state.finalEyeFatigue,
            afterTrial: trialNum, commit: false
        }).then(rec => {
            if (mySeq !== previewSeq) return;     // ผู้ทดสอบย้อนกลับไปแก้คะแนนแล้ว
            previewRecord = rec;
            renderModelGauge(rec, false);
        });
    };

    // ---------- แป้นพิมพ์ (1–5 → การ์ด 1 แล้วการ์ด 2, Enter = ถัดไป | ขั้น 2: Enter = หยุดพัก, Space = ทำต่อ) ----------
    let currentStep = 1;
    let activeCard = "mental";
    let step2ReadyAt = 0;              // กันกด Enter ซ้ำจากขั้นที่ 1 ไปโดนปุ่มหยุดพัก
    let keyHandler = null;
    const KEY_GUARD_MS = 1000;
    const highlightActiveCard = () => {
        ["mental", "eye"].forEach(g => {
            const el = doc.getElementById(`dual-card-${g}`);
            if (el) el.style.boxShadow = (currentStep === 1 && g === activeCard) ? "0 0 0 3px #f59e0b" : "none";
        });
    };

    const switchModalStep = (step) => {
        currentStep = step;
        if (step === 2) step2ReadyAt = performance.now() + KEY_GUARD_MS;
        if (step === 1) activeCard = "mental";
        highlightActiveCard();
        const s1 = doc.getElementById("dual-step-1-body");
        const s2 = doc.getElementById("dual-step-2-body");
        const bar2 = doc.getElementById("dual-bar-2");
        const lbl2 = doc.getElementById("dual-lbl-2");
        const kicker = doc.getElementById("dual-step-kicker");
        const title = doc.getElementById("dual-modal-title");
        const sub = doc.getElementById("dual-modal-sub");

        if (s1) s1.style.display = step === 1 ? "block" : "none";
        if (s2) s2.style.display = step === 2 ? "block" : "none";
        if (bar2) bar2.style.background = step === 2 ? "#087f8c" : th.stepInactiveBar;
        if (lbl2) {
            lbl2.style.color = step === 2 ? th.stepActiveLbl : th.stepInactiveLbl;
            lbl2.style.fontWeight = step === 2 ? "700" : "600";
        }
        if (kicker) kicker.textContent = `STEP ${step} OF 2`;

        if (step === 1) {
            if (title) title.textContent = "ประเมินระดับความล้าของคุณในขณะนี้";
            if (sub) sub.textContent = "กรุณาเลือกระดับความรู้สึกทั้ง 2 ด้าน (1 = ไม่ล้าเลย ถึง 5 = ล้าที่สุด)";
        } else {
            if (title) title.textContent = "ผลการตรวจวัดความล้า (EEG Analysis)";
            if (sub) sub.textContent = "ตรวจสอบระดับความล้าที่ประเมินได้ และเลือกดำเนินการทดสอบต่อหรือหยุดพัก";
            refreshGaugeDisplay();
        }
    };

    const goStep2Btn = doc.getElementById("btn-dual-go-step2");
    if (goStep2Btn) goStep2Btn.addEventListener("click", () => switchModalStep(2));

    const backStep1Btn = doc.getElementById("btn-dual-back-step1");
    if (backStep1Btn) backStep1Btn.addEventListener("click", () => switchModalStep(1));

    const applySelection = (group, val) => {
        if (group === "mental") state.finalMentalFatigue = val;
        if (group === "eye") state.finalEyeFatigue = val;
        modal.querySelectorAll(`button[data-group="${group}"]`).forEach(b => {
            const isSel = Number(b.getAttribute("data-val")) === val;
            b.style.background = isSel ? th.selBg : th.optBg;
            b.style.border = isSel ? th.selBorder : `1.5px solid ${th.optBorder}`;
            const divs = b.querySelectorAll("div");
            if (divs[0]) divs[0].style.color = isSel ? th.selNum : th.optText;
            if (divs[1]) divs[1].style.color = isSel ? th.selSub : th.optSub;
        });
        // เลือกการ์ดแรกแล้ว -> เลื่อนไปการ์ดที่ 2
        if (group === "mental") {
            activeCard = "eye";
            const eyeCard = doc.getElementById("dual-card-eye");
            if (eyeCard && eyeCard.scrollIntoView) eyeCard.scrollIntoView({ behavior: "smooth", block: "nearest" });
        }
        highlightActiveCard();
    };

    modal.querySelectorAll("button[data-group]").forEach(btn => {
        btn.addEventListener("click", () => {
            applySelection(btn.getAttribute("data-group"), Number(btn.getAttribute("data-val")));
        });
    });

    keyHandler = (e) => {
        if (!doc.getElementById("dual-fatigue-survey-modal")) {
            doc.removeEventListener("keydown", keyHandler, true);
            return;
        }
        const isSpace = e.code === "Space" || e.key === " ";
        const isEnter = e.key === "Enter" || e.code === "NumpadEnter";
        const digit = /^[1-5]$/.test(e.key) ? Number(e.key) : null;
        if (!isSpace && !isEnter && digit === null) return;
        e.preventDefault();
        e.stopImmediatePropagation();     // ไม่ให้ Spacebar ไปสั่งเต็มจอ/เริ่มการกระตุ้น
        if (e.repeat) return;
        if (currentStep === 1) {
            if (digit !== null) applySelection(activeCard, digit);
            else if (isEnter) switchModalStep(2);
            return;
        }
        if (performance.now() < step2ReadyAt || (!isEnter && !isSpace)) return;
        const stopEl = doc.getElementById("btn-fatigue-stop-early");
        const contEl = doc.getElementById("btn-fatigue-confirm-next");
        if (!stopEl) { if (contEl) contEl.click(); return; }   // ครบทุกเงื่อนไข: ปุ่มเดียว ใช้ได้ทั้ง 2 แป้น
        if (isEnter) stopEl.click();
        else if (contEl) contEl.click();
    };
    doc.addEventListener("keydown", keyHandler, true);
    highlightActiveCard();

    const saveCheckpointAndClose = (willContinue) => {
        isFatigueModalOpen = false;
        if (previewRecord) state.fatigueModelLatest = previewRecord;
        const updatedMetrics = evaluateCurrentBlockMetrics(doneCount, totalTrials);
        const perclosInfo = window.latestPerclosResult || {
            perclos: 0.0,
            vigilanceLevel: "High Vigilance",
            source: "mediapipe",
            detectionRatePct: 0
        };

        state.fatigueCheckpointLogs.push({
            condition: getCurrentConditionCode(),
            trialNum,
            mentalFatigue: state.finalMentalFatigue,
            eyeFatigue: state.finalEyeFatigue,
            willContinue,
            fatigueModel: previewRecord,          // ผลโมเดล ณ rating นี้ (แทนที่ด้วยผลที่บันทึกจริงเมื่อ backend ตอบ)
            perclos: perclosInfo.perclos,
            vigilanceLevel: perclosInfo.vigilanceLevel,
            cameraDetectionPct: perclosInfo.detectionRatePct,
            timestamp: new Date().toISOString()
        });

        modal.remove();
        if (keyHandler) doc.removeEventListener("keydown", keyHandler, true);
        autoSaveSession(true);
        // บันทึก rating เข้าโมเดลจริง (commit) แล้วเก็บผลลงจุดประเมินนี้
        const cpRef = state.fatigueCheckpointLogs[state.fatigueCheckpointLogs.length - 1];
        FatigueModelClient.requestLevel({
            condition: condForModel, mental: cpRef.mentalFatigue, eye: cpRef.eyeFatigue, afterTrial: trialNum, commit: true
        }).then(rec => {
            if (!rec) return;
            cpRef.fatigueModel = rec;
            state.fatigueModelLatest = rec;
            autoSaveSession(true);
        });
        return updatedMetrics;
    };

    const confirmBtn = doc.getElementById("btn-fatigue-confirm-next");
    if (confirmBtn) {
        confirmBtn.addEventListener("click", () => {
            const updatedMetrics = saveCheckpointAndClose(true);

            if (isFinalBlockEnd) {
                if (!isAll6Completed) {
                    showOperatorSubjectDecisionAlert(
                        updatedMetrics.fatigueLevel,
                        true,
                        `ใจ ${state.finalMentalFatigue}/5 • ตา ${state.finalEyeFatigue}/5`,
                        `จบเงื่อนไขที่ ${projectedDoneCount} / ${reqCount}`
                    );
                }
                finalizeBlockAfterSurvey(updatedMetrics, totalTrials);
            } else {
                showOperatorSubjectDecisionAlert(
                    updatedMetrics.fatigueLevel,
                    true,
                    `ใจ ${state.finalMentalFatigue}/5 • ตา ${state.finalEyeFatigue}/5`,
                    `${trialNum} / ${totalTrials} รอบ`
                );
                startExperiment();
            }
        });
    }

    // ออกจากการทดลอง (พฤติกรรมเดิมของ "ไม่ทำต่อ"): บันทึกผล ไปหน้าสรุป และส่งออกไฟล์
    const doExitExperiment = async (updatedMetrics) => {
            const curLogs = state.currentBlockLogs || [];
            const curCorrect = curLogs.filter(l => l.isCorrect).length;
            const recordedTrials = curLogs.length > 0 ? curLogs.length : trialNum;

            state.completedConditions[currentKey] = true;
            state.conditionResults[currentKey] = {
                correct: curCorrect,
                trials: recordedTrials,
                ssvepPct: recordedTrials > 0 ? ((curCorrect / recordedTrials) * 100).toFixed(1) : "0.0"
            };

            const newDoneCount = getProtocolDoneCount();
            const partialMetrics = evaluateCurrentBlockMetrics(newDoneCount, recordedTrials);
            state.latestBlockResult = {
                ...partialMetrics,
                conditionName: isFinalBlockEnd
                    ? `จบเงื่อนไขที่ ${newDoneCount} / ${reqCount} (Stopped Between Conditions)`
                    : `หยุดพักที่ ${recordedTrials} / ${totalTrials} รอบ (Stopped Early)`,
                doneCount: newDoneCount
            };

            state.activeQueue = [];
            state.activeTrialIndex = 0;
            state.halfwayAsked = false;
            state.hasExportedCSV = false;
            autoSaveSession(true);

            if (typeof renderStage3Summary === "function") {
                renderStage3Summary();
            }
            if (typeof ITRDashboard !== "undefined") {
                ITRDashboard.updateAll();
            }
            if (typeof navigateToStage === "function") {
                navigateToStage(3);
            }

            showOperatorSubjectDecisionAlert(
                updatedMetrics.fatigueLevel,
                false,
                `ใจ ${state.finalMentalFatigue}/5 • ตา ${state.finalEyeFatigue}/5`,
                isFinalBlockEnd ? `จบเงื่อนไขที่ ${projectedDoneCount} / ${reqCount}` : `${recordedTrials} / ${totalTrials} รอบ`
            );

            try {
                if (typeof exportSessionCSV === "function") {
                    await exportSessionCSV(true);
                } else if (typeof generateAndExportCSV === "function") {
                    await generateAndExportCSV(
                        state.finalMentalFatigue || 3,
                        state.finalEyeFatigue || 3,
                        isFinalBlockEnd ? "Stopped between conditions" : `Stopped early at trial ${recordedTrials}`
                    );
                }
            } catch (err) {
                console.warn("[Export CSV] เกิดข้อผิดพลาดระหว่างส่งออกอัตโนมัติ:", err);
            }
    };

    // ทำต่อหลังพัก: เหมือนกด "ทำต่อ" (รอบถัดไปของเงื่อนไขเดิม หรือเงื่อนไขถัดไปถ้าจบเงื่อนไขแล้ว)
    const doResumeAfterRest = (updatedMetrics) => {
        showOperatorSubjectDecisionAlert(
            updatedMetrics.fatigueLevel, true,
            `ใจ ${state.finalMentalFatigue}/5 • ตา ${state.finalEyeFatigue}/5`,
            isFinalBlockEnd ? `จบเงื่อนไขที่ ${projectedDoneCount} / ${reqCount}` : `${trialNum} / ${totalTrials} รอบ`
        );
        if (isFinalBlockEnd) finalizeBlockAfterSurvey(updatedMetrics, totalTrials);
        else startExperiment();
    };

    const stopBtn = doc.getElementById("btn-fatigue-stop-early");
    if (stopBtn) {
        stopBtn.addEventListener("click", () => {
            const updatedMetrics = saveCheckpointAndClose(false);
            const cp = state.fatigueCheckpointLogs[state.fatigueCheckpointLogs.length - 1];
            if (cp) cp.restTaken = true;
            if (targetWin !== window) showOperatorSubjectDecisionAlert(
                updatedMetrics.fatigueLevel, "rest",
                `ใจ ${state.finalMentalFatigue}/5 • ตา ${state.finalEyeFatigue}/5`,
                isFinalBlockEnd ? `จบเงื่อนไขที่ ${projectedDoneCount} / ${reqCount}` : `${trialNum} / ${totalTrials} รอบ`
            );
            enterRestMode({
                targetWin, trialNum, isFinalBlockEnd, checkpoint: cp,
                onResume: () => doResumeAfterRest(updatedMetrics),
                onExit: () => doExitExperiment(updatedMetrics)
            });
        });
    }
}

// =========================================================================
// พักระหว่างการทดลอง (ไม่จำกัดเวลา) — Spacebar = ทำต่อจากรอบเดิม, Enter = ออกจากการทดลอง
// =========================================================================
let isRestModeActive = false;
function enterRestMode({ targetWin, trialNum, isFinalBlockEnd, checkpoint, onResume, onExit }) {
    isRestModeActive = true;
    window.isRestModeActive = true;
    const restStart = Date.now();
    const condition = getCurrentConditionCode();
    if (typeof markRecordingEvent === "function") markRecordingEvent("REST_START", { trial: trialNum, note: condition });

    const wins = [targetWin];
    if (targetWin !== window) wins.push(window);       // จอหลักของผู้วิจัยมีปุ่มควบคุมด้วย
    const readyAt = performance.now() + 1000;          // กันกด Enter ค้างจากหน้าก่อน
    const handlers = [];
    let timerId = null;
    let done = false;

    const fmt = (ms) => {
        const t = Math.floor(ms / 1000);
        return `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
    };

    const finish = (action) => {
        if (done || performance.now() < readyAt) return;
        done = true;
        clearInterval(timerId);
        const restSec = Math.round((Date.now() - restStart) / 100) / 10;
        wins.forEach((w, i) => {
            try {
                const el = w.document.getElementById("dual-rest-overlay");
                if (el) el.remove();
                w.document.removeEventListener("keydown", handlers[i], true);
            } catch (e) { /* หน้าต่างถูกปิด */ }
        });
        isRestModeActive = false;
        window.isRestModeActive = false;
        if (checkpoint) {
            checkpoint.restDurationSec = restSec;
            checkpoint.restAction = action;
        }
        if (typeof markRecordingEvent === "function") {
            markRecordingEvent("REST_END", { trial: trialNum, note: `${action}; ${restSec} s` });
        }
        if (typeof autoSaveSession === "function") autoSaveSession(true);
        if (action === "resume") {
            // โมเดลความล้า: เริ่มกลุ่ม baseline ใหม่หลังพัก (เหมือนเริ่มบล็อกใหม่ใน offline)
            if (!isFinalBlockEnd && typeof FatigueModelClient !== "undefined" && FatigueModelClient.markRest) {
                FatigueModelClient.markRest({ condition, resumeTrial: trialNum + 1, restSec });
            }
            onResume();
        } else {
            onExit();
        }
    };

    wins.forEach((w, i) => {
        const d = w.document;
        const isSubject = w === targetWin;
        const dark = isDarkThemeActive(d);
        const ov = d.createElement("div");
        ov.id = "dual-rest-overlay";
        ov.style.cssText = isSubject
            ? `position:fixed;inset:0;z-index:10001;display:flex;align-items:center;justify-content:center;background:${dark ? "#111827" : "#e2e8f0"};font-family:'Noto Sans Thai',sans-serif;`
            : `position:fixed;right:20px;bottom:20px;z-index:10001;font-family:'Noto Sans Thai',sans-serif;`;
        const card = dark ? "#253042" : "#ffffff";
        const txt = dark ? "#e8edf4" : "#0f172a";
        const sub = dark ? "#9fb0c4" : "#475569";
        ov.innerHTML = `
            <div style="background:${card};border-radius:${isSubject ? 34 : 20}px;padding:${isSubject ? "40px 44px" : "18px 20px"};
                        max-width:${isSubject ? 640 : 360}px;width:100%;text-align:center;box-shadow:0 30px 70px -15px rgba(0,0,0,0.45);">
                <div style="font-size:${isSubject ? 15 : 12}px;font-weight:700;color:#0d9488;letter-spacing:0.08em;">REST • ${isSubject ? "พักได้ตามต้องการ" : "อาสาสมัครกำลังพัก"}</div>
                <div style="font-size:${isSubject ? 40 : 22}px;font-weight:800;color:${txt};margin-top:8px;">กำลังพัก</div>
                <div class="rest-timer" style="font-size:${isSubject ? 54 : 26}px;font-weight:800;color:${txt};font-family:monospace;margin:${isSubject ? 14 : 6}px 0;">00:00</div>
                <div style="font-size:${isSubject ? 16 : 12}px;color:${sub};margin-bottom:${isSubject ? 24 : 12}px;">
                    ${isFinalBlockEnd ? "พร้อมแล้วเลือกทำต่อเพื่อไปเงื่อนไขถัดไป" : `พร้อมแล้วเลือกทำต่อ ระบบจะเริ่มจากรอบที่ ${trialNum + 1}`}
                </div>
                <div style="display:grid;grid-template-columns:1fr 1fr;gap:${isSubject ? 14 : 8}px;">
                    <button type="button" data-rest="exit" style="padding:${isSubject ? "18px 14px" : "10px 8px"};border-radius:16px;background:transparent;border:2px solid #fda4af;color:#be123c;font-weight:800;font-size:${isSubject ? 17 : 13}px;cursor:pointer;">
                        ✕ ออกจากการทดลอง <span style="font-family:monospace;opacity:0.8;">[Enter]</span>
                    </button>
                    <button type="button" data-rest="resume" style="padding:${isSubject ? "18px 14px" : "10px 8px"};border-radius:16px;background:#087f8c;border:none;color:#fff;font-weight:800;font-size:${isSubject ? 17 : 13}px;cursor:pointer;">
                        ▶ ทำต่อ <span style="font-family:monospace;opacity:0.85;">[Spacebar]</span>
                    </button>
                </div>
            </div>`;
        d.body.appendChild(ov);
        ov.querySelector('[data-rest="resume"]').addEventListener("click", () => finish("resume"));
        ov.querySelector('[data-rest="exit"]').addEventListener("click", () => finish("exit"));
        handlers[i] = (e) => {
            const isSpace = e.code === "Space" || e.key === " ";
            const isEnter = e.key === "Enter" || e.code === "NumpadEnter";
            if (!isSpace && !isEnter) return;
            e.preventDefault();
            e.stopImmediatePropagation();
            if (e.repeat) return;
            finish(isSpace ? "resume" : "exit");
        };
        d.addEventListener("keydown", handlers[i], true);
    });

    timerId = setInterval(() => {
        const t = fmt(Date.now() - restStart);
        wins.forEach(w => {
            try { w.document.querySelectorAll("#dual-rest-overlay .rest-timer").forEach(el => { el.textContent = t; }); } catch (e) { /* ignore */ }
        });
    }, 500);
}

async function finalizeBlockAfterSurvey(updatedMetrics, totalTrials) {
    const key = `${state.config.pattern}|${state.config.freqMode}`;
    state.completedConditions[key] = true;
    renderProtocolMatrix();

    const doneCount = getProtocolDoneCount();
    const reqCount = requiredConditionCount();
    const fmLabel = getCurrentConditionThaiLabel();

    state.conditionResults[key] = {
        correct: (state.currentBlockLogs || []).filter(l => l.isCorrect).length || Math.round(totalTrials * (Number(updatedMetrics.ssvepPct) / 100)),
        trials: totalTrials,
        ssvepPct: updatedMetrics.ssvepPct
    };

    const finalMetrics = evaluateCurrentBlockMetrics(doneCount, totalTrials);
    state.latestBlockResult = {
        ...finalMetrics,
        conditionName: doneCount >= reqCount
            ? (isCalibrateFirstMode() ? "Personalized (ตามผล Calibration)" : "ครบทั้ง 6 เงื่อนไข (All 6 Conditions)")
            : `${state.config.pattern} (${fmLabel})`,
        doneCount
    };

    const all6Keys = [];
    PATTERNS.forEach(p => {
        FREQ_MODES.forEach(f => {
            all6Keys.push(`${p}|${f.id}`);
        });
    });
    // โหมด Calibrate ก่อนการกระตุ้น: มีเงื่อนไขเดียว (Personalized) -> จบแล้วไปสรุปผล
    const remainingKeys = isCalibrateFirstMode()
        ? (state.completedConditions[PERSONALIZED_KEY] ? [] : [PERSONALIZED_KEY])
        : all6Keys.filter(k => !state.completedConditions[k]);

    if (remainingKeys.length > 0) {
        document.getElementById("trial-current").textContent = "0";
        document.getElementById("trial-progress-bar").style.width = "0%";
        state.currentBlockLogs = [];
        renderClassificationLogUI();

        if (isCalibrateFirstMode()) {
            setPersonalizedMode(true);
        } else {
            const [nextPat, nextFreq] = remainingKeys[0].split("|");
            selectPattern(nextPat);
            setFreqMode(nextFreq);
        }

        showToast(`บันทึกผลเรียบร้อยแล้ว (${doneCount}/${reqCount} เงื่อนไข) — เตรียมเริ่มเงื่อนไขถัดไป`);
        return;
    }

    state.hasExportedCSV = false;
    autoSaveSession(true);
    renderStage3Summary();
    if (typeof ITRDashboard !== "undefined") {
        ITRDashboard.updateAll();
    }
    navigateToStage(3);

    try {
        if (typeof exportSessionCSV === "function") {
            await exportSessionCSV(true);
        } else if (typeof generateAndExportCSV === "function") {
            await generateAndExportCSV(state.finalMentalFatigue || 3, state.finalEyeFatigue || 3, "Completed all 6 conditions");
        }
    } catch (err) {
        console.warn("[Export CSV] เกิดข้อผิดพลาดระหว่างส่งออกอัตโนมัติ:", err);
    }
}

// =========================================================================
// EXPERIMENT EXECUTION LOOP
// =========================================================================
function setCalibrationButtonsDisabled(disabled) {
    document.querySelectorAll(
        "#btn-open-eye-cal, [onclick*='EyeCalibrationClient.openModal'], [onclick*='EyeCalibrationClient.openBeforeStimulus']"
    ).forEach((btn) => {
        btn.disabled = disabled;
        btn.classList.toggle("opacity-50", disabled);
        btn.classList.toggle("cursor-not-allowed", disabled);
    });
}

function startExperiment() {
    if (typeof StimCalibration !== "undefined" && StimCalibration.isActive()) {
        showToast("กำลังทำ Stim Calibration อยู่ กรุณาหยุดหรือทำให้เสร็จก่อนเริ่มการกระตุ้น");
        return;
    }
    if (isCalibrateFirstMode()) {
        if (!(state.personalizedStim && state.personalizedStim.map)) {
            showToast("ลงทะเบียนแบบ Calibrate ก่อนการกระตุ้น — กรุณาทำ Stim Calibration ให้ได้ Best Stim ครบ 5 ความถี่ก่อน");
            if (typeof Stage2Tabs !== "undefined") Stage2Tabs.switchTo("stimcal", true);
            return;
        }
        if (state.config.freqMode !== "personalized") setPersonalizedMode(true);
    }
    if (state.config.freqMode === "personalized" && !isPersonalizedActive()) {
        showToast("โหมด Personalized ยังไม่มีชุดตัวกระตุ้น กรุณาทำ Stim Calibration ก่อน");
        return;
    }
    if (typeof EyeCalibrationClient !== "undefined") {
        const savedCal = JSON.parse(sessionStorage.getItem("ssvep_eye_calibration") || "null");
        const hasValidCal = savedCal && (savedCal.calibration_status === "PASS" || savedCal.calibration_status === "DEFAULT");

        if (EyeCalibrationClient.needsRecalibration || !hasValidCal) {
            if (typeof window.updateEyeCalibrationDisplay === "function") {
                window.updateEyeCalibrationDisplay();
            }
            // เปิดหน้าคาลิเบต เมื่อเสร็จหรือกดใช้ค่ามาตรฐาน (0.20) ให้อัปเดตกล่องสถานะเท่านั้น ไม่เริ่มกระตุ้นต่ออัตโนมัติ
            EyeCalibrationClient.openBeforeStimulus(() => {
                if (typeof window.updateEyeCalibrationDisplay === "function") {
                    window.updateEyeCalibrationDisplay();
                }
                if (typeof showToast === "function") {
                    showToast("บันทึกค่า Calibration เรียบร้อยแล้ว กด 'เริ่มการกระตุ้น' เพื่อเริ่มการทดลอง");
                }
            });
            return;
        }
    }

    // 2. ปิดหน้าต่าง Eye Calibration อัตโนมัติเมื่อผ่านเงื่อนไขแล้วและกำลังเริ่มการกระตุ้น
    if (typeof EyeCalibrationClient !== "undefined" && typeof EyeCalibrationClient.closeModal === "function") {
        EyeCalibrationClient.closeModal();
    }
    const calModal = document.getElementById("eye-calibration-modal");
    if (calModal) calModal.classList.add("hidden");

    // 3. หากเปิดกล้องอยู่และคุณภาพการตรวจจับดวงตาต่ำกว่า 95% ให้แจ้งเตือนเป็น Toast
    if (typeof EyeTrackerClient !== "undefined" && EyeTrackerClient.isCamRunning) {
        const detRate = window.latestPerclosResult?.detectionRatePct ?? 100;
        if (detRate < 95 && !window.latestPerclosResult?.isWarmup) {
            if (typeof showToast === "function") {
                showToast(`คุณภาพการตรวจจับดวงตาต่ำกว่า 95% (${detRate.toFixed(1)}%) กรุณาตรวจสอบตำแหน่งกล้อง`);
            }
        }
    }

    const mainModal = document.getElementById("dual-fatigue-survey-modal");
    const subModal = (externalSubjectWin && externalSubjectWin.document)
        ? externalSubjectWin.document.getElementById("dual-fatigue-survey-modal")
        : null;
    if (!mainModal && !subModal) {
        isFatigueModalOpen = false;
    }

    if (state.isRunning || isFatigueModalOpen) return;
    if (!ensureFatigueModelTiming()) return;

    const totalTrials = Number(document.getElementById("total-trials-input").value) || 60;
    const cueDur = Number(document.getElementById("dur-cue").value) || 1.0;
    const flickerDur = Number(document.getElementById("dur-flicker").value) || 6.0;
    const restDur = Number(document.getElementById("dur-rest").value) || 6.0;
    const stimTotal = cueDur + flickerDur;
    const feedbackDur = 2.5;

    if (!state.activeQueue || state.activeQueue.length !== totalTrials || state.activeTrialIndex === 0 || state.activeTrialIndex >= totalTrials) {
        clearClassificationLog();
        // สุ่มลำดับภายในแต่ละรอบ 5 trial: ทุกรอบมีครบ 6, 7, 8, 13, 15 Hz รอบละ 1 ครั้ง (เหมือน offline)
        state.activeQueue = buildRoundBalancedQueue(totalTrials);
        state.activeTrialIndex = 0;
        state.halfwayAsked = false;

        // รีเซ็ตค่า PERCLOS บนหน้าจอเป็น 0.00 เฉพาะตอนเริ่มการทดลองชุดใหม่ (trial 0)
        if (typeof EyeTrackerClient !== "undefined" && typeof EyeTrackerClient.resetMetrics === "function") {
            EyeTrackerClient.resetMetrics();
        }
        if (typeof window.startPerclosRecording === "function") {
            window.startPerclosRecording(true);
        }
    } else {
        // ทำต่อหลังพักครบ 5 รอบ: เปิดบันทึกต่อโดยไม่ล้างประวัติ PERCLOS เดิม
        if (typeof window.startPerclosRecording === "function") {
            window.startPerclosRecording(false);
        }
    }

    // เริ่มบันทึกสัญญาณต่อเนื่องอัตโนมัติ (1 ไฟล์ต่อ 1 เงื่อนไข; พักแล้วทำต่อ = ไฟล์เดิม)
    if (typeof ensureRecording === "function") {
        ensureRecording("stimulation", getCurrentConditionCode(), {
            condition: getCurrentConditionCode(), pattern: state.config.pattern, freq_mode: state.config.freqMode,
            total_trials: totalTrials, cue_s: cueDur, stim_s: flickerDur, rest_s: restDur,
            personalized: state.config.freqMode === "personalized" ? (state.personalizedStim || null) : null,
        });
    }

    state.isRunning = true;
    setCalibrationButtonsDisabled(true);
    window.isExperimentRunning = true;
    document.getElementById("btn-start-exp").disabled = true;
    document.getElementById("btn-pause-exp").disabled = false;

    const queue = state.activeQueue;
    let idx = state.activeTrialIndex;
    let phase = "FIXATION", phaseStart = performance.now();

    function tick() {
        if (!state.isRunning) return;
        const now = performance.now();
        const elapsed = (now - phaseStart) / 1000;
        const target = queue[idx];
        const freqModeLabel = state.config.freqMode === "harmonic" ? "Mixed" : "Fundamental";
        const condCode = getCurrentConditionCode();
        const personalizedExtra = getPersonalizedStatusExtra();
        const perTarget = isPersonalizedActive() ? getPersonalizedPerTarget() : undefined;

        if (phase === "FIXATION") {
            document.getElementById("stim-phase-badge").textContent = `พักสายตา (${Math.max(0, restDur - elapsed).toFixed(1)}s)`;
            currentRenderState = {
                phase: "FIXATION",
                isRunning: true,
                pattern: state.config.pattern,
                phaseStartEpoch: Date.now() - (elapsed * 1000)
            };

            const statusKey = `FIXATION_${idx}`;
            if (statusKey !== lastSentStatusKey) {
                lastSentStatusKey = statusKey;
                sendExperimentStatus({
                    is_running: true,
                    phase: "FIXATION",
                    condition: condCode,
                    trial_num: idx + 1,
                    total_trials: totalTrials,
                    target_pos: "center",
                    ...personalizedExtra
                });
            }

            if (elapsed >= restDur) {
                phase = "STIM";
                phaseStart = now;
                // เพิ่มบรรทัดนี้เพื่อเก็บ Trial Start Time
                currentTrialTiming.trialStartTimeISO = new Date().toISOString();
                currentTrialTiming.trialStartEpochMs = Date.now();

                if (typeof EyeTrackerClient !== "undefined" && typeof EyeTrackerClient.startTrialTracking === "function") {
                    EyeTrackerClient.startTrialTracking();
                }
            }
        } else if (phase === "STIM") {
            const freqStr = getTargetFreqStr(target, freqModeLabel);
            const subPhase = elapsed < cueDur ? "CUE" : "STIM";
            document.getElementById("stim-phase-badge").textContent = `เป้าหมาย ${freqStr} Hz`;
            const overlay = document.getElementById("eeg-stim-overlay");
            if (overlay) {
                overlay.classList.remove("hidden");
                document.getElementById("eeg-active-freq").textContent = `${freqStr} Hz`;
            }

            const statusKey = `${subPhase}_${idx}_${target.pos}`;
            if (statusKey !== lastSentStatusKey) {
                lastSentStatusKey = statusKey;
                sendExperimentStatus({
                    is_running: true,
                    phase: subPhase,
                    condition: condCode,
                    trial_num: idx + 1,
                    total_trials: totalTrials,
                    target_pos: target.pos,
                    target_freq: `${freqStr} Hz`,
                    ...personalizedExtra
                });
            }

            currentRenderState = {
                phase: subPhase,
                isRunning: true,
                pattern: state.config.pattern,
                freqMode: freqModeLabel,
                perTarget,
                targetPos: target.pos,
                cueDur,
                elapsed,
                phaseStartEpoch: Date.now() - (elapsed * 1000),
                trialIndex: idx
            };

            if (elapsed >= stimTotal) {
                // 1) จบช่วงกระตุ้น -> ส่ง TRIAL_END ให้ backend วิเคราะห์ "ก่อน" แล้วรอผลของรอบนี้
                //    (เดิมตัดสินก่อนส่ง TRIAL_END ผลที่ได้จึงเป็นของรอบก่อน / ไม่มีสัญญาณ เสมอ)
                if (!pendingTrialEnd || pendingTrialEnd.idx !== idx) {
                    sendExperimentStatus({
                        is_running: true,
                        phase: "TRIAL_END",
                        condition: condCode,
                        trial_num: idx + 1,
                        total_trials: totalTrials,
                        target_pos: target.pos,
                        ...personalizedExtra
                    });
                    pendingTrialEnd = { idx, at: now };
                }
                // ระหว่างรอผล (ปกติ 30–60 ms) คงภาพตัวกระตุ้นไว้ ไม่สลับเป็น "+" เพื่อให้ลำดับเป็น + → Stim → Feedback
                const rr = window.latestRealEEGResult;
                const resultReady = Boolean(rr && rr.predictedPos && rr.trialNum === idx + 1);
                const waitedMs = now - pendingTrialEnd.at;
                if (!resultReady && window.eegStreamConnected && waitedMs < TRIAL_RESULT_WAIT_MS) {
                    renderAllStimulusCanvases();
                    return;
                }
                pendingTrialEnd = null;

                // 2) ได้ผลของรอบนี้แล้ว (หรือหมดเวลารอ / ไม่ได้ต่อหมวก) -> ตัดสินและแสดง Feedback
                const clfResult = classifyTrialResponse(target, freqModeLabel, idx + 1);
                const eyeSummary = (typeof EyeTrackerClient !== "undefined" && typeof EyeTrackerClient.finishTrialTracking === "function")
                    ? EyeTrackerClient.finishTrialTracking()
                    : {
                        perclos: Number(window.latestPerclosResult?.perclos ?? 0).toFixed(4),
                        vigilanceLevel: window.latestPerclosResult?.vigilanceLevel || "High Vigilance",
                        eyeState: window.latestPerclosResult?.eyeState || "Fixation"
                    };

                const savedCal = JSON.parse(sessionStorage.getItem("ssvep_eye_calibration") || "null");

                const logItem = {
                    participantId: state.subject?.id || "SUB-01",
                    feedbackCondition: state.subject?.receiveFeedback !== false ? "With Feedback" : "Without Feedback",
                    blockNum: Math.ceil((idx + 1) / 5),
                    trialNum: idx + 1,
                    condition: condCode,
                    pattern: state.config.pattern,
                    freqMode: state.config.freqMode,
                    stimId: perTarget && perTarget[target.pos] ? perTarget[target.pos].stimId : `${state.config.pattern}_${freqModeLabel}`,
                    personalizedSet: perTarget ? Object.values(perTarget).map(v => v.stimId).join("|") : "",
                    pos: target.pos,
                    actualTarget: target.pos,
                    predictedTarget: clfResult.predictedPos || "no_signal",
                    freq: `${freqStr} Hz`,
                    targetFrequency: `${freqStr} Hz`, // <--- เพิ่มฟิลด์นี้
                    duration: stimTotal,
                    stimDurationSec: stimTotal,
                    totalTrialDurationSec: restDur + stimTotal,
                    processingLatencyMs: window.latestRealEEGResult?.processingLatencyMs || 0,
                    trialStartTime: currentTrialTiming.trialStartTimeISO || new Date().toISOString(), // <--- เพิ่มฟิลด์นี้
                    trialEndTime: new Date().toISOString(),
                    perclos: eyeSummary.perclos,
                    vigilanceLevel: eyeSummary.vigilanceLevel,
                    eyeState: eyeSummary.eyeState,
                    calibratedThresholdL: savedCal?.left_ear_threshold ?? 0.20,
                    calibratedThresholdR: savedCal?.right_ear_threshold ?? 0.20,
                    defaultThreshold: 0.20,
                    ...clfResult
                };
                if (typeof FatigueModelClient !== "undefined") FatigueModelClient.attachPending(logItem);
                // ข้อ 12: ผลจังหวะเฟรมของจอผู้ทดสอบใน trial นี้ (มาถึงเมื่อจอผู้ทดสอบออกจากช่วง STIM)
                if (window.FrameTimingSink) FrameTimingSink.attach("exp", idx, logItem);
                state.trialLogs.push(logItem);
                state.currentBlockLogs.push(logItem);
                renderClassificationLogUI();

                idx++;
                state.activeTrialIndex = idx;
                document.getElementById("trial-current").textContent = idx;
                document.getElementById("trial-progress-bar").style.width = `${(idx / totalTrials) * 100}%`;

                const canShowFeedback = state.subject.receiveFeedback !== false;
                if (canShowFeedback) {
                    showTrialFeedbackPopup(clfResult, idx, totalTrials);
                }

                phase = "FEEDBACK";
                phaseStart = now;
                currentRenderState = {
                    phase: "FEEDBACK",
                    isRunning: true,
                    pattern: state.config.pattern
                };
                document.getElementById("stim-phase-badge").textContent = canShowFeedback ? `ผลรอบที่ ${idx}` : `จบที่รอบ ${idx}`;
                const ov = document.getElementById("eeg-stim-overlay");
                if (ov) ov.classList.add("hidden");
            }
        } else if (phase === "FEEDBACK") {
            const activeFeedbackDur = (state.subject.receiveFeedback !== false) ? feedbackDur : 0;
            if (elapsed >= activeFeedbackDur) {
                hideTrialFeedbackPopup();

                if (idx >= totalTrials) {
                    state.activeQueue = [];
                    state.activeTrialIndex = 0;
                    state.halfwayAsked = false;
                    closeUserPOVFullscreen();
                    if (typeof stopRecording === "function") stopRecording("completed");   // ครบทุกรอบของเงื่อนไข -> ปิดไฟล์บันทึก
                    openEvery5TrialsFatigueModal(idx, totalTrials, true);
                    return;
                }

                if (idx % 5 === 0) {
                    openEvery5TrialsFatigueModal(idx, totalTrials, false);
                    return;
                }

                phase = "FIXATION";
                phaseStart = now;
                currentRenderState = {
                    phase: "FIXATION",
                    isRunning: true,
                    pattern: state.config.pattern,
                    phaseStartEpoch: Date.now()
                };
            }
        }

        renderAllStimulusCanvases();
    }

    updateRestartButtonState();
    currentRenderState = {
        phase: "FIXATION",
        isRunning: true,
        pattern: state.config.pattern,
        phaseStartEpoch: Date.now()
    };
    renderAllStimulusCanvases();
    clearInterval(state.animFrameId);
    state.animFrameId = setInterval(tick, 16);
}

function pauseExperiment() {
    state.isRunning = false;
    pendingTrialEnd = null;
    setCalibrationButtonsDisabled(false);
    window.isExperimentRunning = false;
    if (typeof window.stopPerclosRecording === "function") {
        window.stopPerclosRecording();
    }
    lastSentStatusKey = "";
    hideTrialFeedbackPopup();
    sendExperimentStatus({ is_running: false, phase: "IDLE", target_pos: "center" });
    currentRenderState = { phase: "IDLE", isRunning: false, pattern: state.config.pattern };
    renderAllStimulusCanvases();
    clearInterval(state.animFrameId);
    updateStartButtonRegistrationState();
    document.getElementById("btn-pause-exp").disabled = true;
    document.getElementById("stim-phase-badge").textContent = "Standby";
    const overlay = document.getElementById("eeg-stim-overlay");
    if (overlay) overlay.classList.add("hidden");
    updateRestartButtonState();
}

function evaluateCurrentBlockMetrics(doneCount, totalTrials) {
    let sumCorrect = 0;
    let sumTrials = 0;
    Object.values(state.conditionResults || {}).forEach(r => {
        sumCorrect += Number(r.correct) || 0;
        sumTrials += Number(r.trials) || 0;
    });

    const recordedLogs = state.currentBlockLogs || [];
    const currentKey = `${state.config.pattern}|${state.config.freqMode}`;
    const alreadySavedThisBlock = Boolean(state.conditionResults && state.conditionResults[currentKey]);

    let totalCorrectAll = sumCorrect;
    let totalTrialsAll = sumTrials;
    let ssvepPct = "0.0";

    if (!alreadySavedThisBlock && recordedLogs.length > 0) {
        const currentCorrect = recordedLogs.filter(l => l.isCorrect).length;
        totalCorrectAll += currentCorrect;
        totalTrialsAll += recordedLogs.length;
    }

    if (totalTrialsAll > 0) {
        ssvepPct = ((totalCorrectAll / totalTrialsAll) * 100).toFixed(1);
    }

    // ระดับความล้า = ผลโมเดลจาก rating ล่าสุด (EEG อย่างเดียว) — ไม่มีการเดาจากความแม่นยำ SSVEP หรือคะแนนแล้ว
    const latestModel = state.fatigueModelLatest || null;
    const fatigueLevel = (latestModel && latestModel.EEG_level) || "ไม่มีข้อมูล";
    const fatigueEng = FatigueModelClient.levelInfo(fatigueLevel).eng;
    const eegZ = latestModel && latestModel.EEG_Z_mean_last10 !== null && latestModel.EEG_Z_mean_last10 !== undefined
        ? Number(latestModel.EEG_Z_mean_last10) : null;

    return {
        fatigueLevel,
        fatigueEng,
        eegZ,
        advice: latestModel ? latestModel.Advice : "",
        ssvepPct,
        correctCount: totalCorrectAll,
        totalTrials: totalTrialsAll
    };
}

function buildRoundBalancedQueue(totalTrials) {
    const out = [];
    while (out.length < totalTrials) {
        const round = [...StimulusEngine.TARGETS];
        for (let i = round.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [round[i], round[j]] = [round[j], round[i]];
        }
        out.push(...round.slice(0, totalTrials - out.length));
    }
    return out;
}

// ค่าเวลาที่โมเดลความล้าต้องใช้ (ตัด 13 s: พักสายตา 6 s + Cue 1 s + กระพริบ 6 s เหมือน offline)
const FATIGUE_MODEL_TIMING = { rest: 6, cue: 1, flicker: 6 };
function ensureFatigueModelTiming() {
    const ids = { rest: "dur-rest", cue: "dur-cue", flicker: "dur-flicker" };
    const cur = {};
    Object.entries(ids).forEach(([k, id]) => { cur[k] = Number(document.getElementById(id)?.value); });
    const ok = Object.keys(ids).every(k => Math.abs(cur[k] - FATIGUE_MODEL_TIMING[k]) < 1e-6);
    if (ok) return true;
    const msg = `โมเดลความล้าต้องใช้เวลา พักสายตา 6 s / Cue 1 s / กระพริบ 6 s\n` +
        `ค่าปัจจุบัน: พัก ${cur.rest} s / Cue ${cur.cue} s / กระพริบ ${cur.flicker} s\n\n` +
        `กด OK เพื่อปรับเป็น 6 / 1 / 6 แล้วเริ่ม หรือ Cancel เพื่อยกเลิก`;
    if (!window.confirm(msg)) return false;
    Object.entries(ids).forEach(([k, id]) => {
        const el = document.getElementById(id);
        if (el) { el.value = FATIGUE_MODEL_TIMING[k].toFixed(1); el.dispatchEvent(new Event("input", { bubbles: true })); }
    });
    return true;
}

function completeCurrentCondition() {
    pauseExperiment();
    if (typeof stopRecording === "function") stopRecording("completed");
    closeUserPOVFullscreen();
    currentRenderState = { phase: "IDLE", isRunning: false };
    renderAllStimulusCanvases();
    const totalTrials = Number(document.getElementById("total-trials-input").value) || 60;
    openEvery5TrialsFatigueModal(totalTrials, totalTrials, true);
}

// =========================================================================
// POST-STIMULUS FATIGUE ASSESSMENT MODAL & SUMMARY
// =========================================================================
function goAssessmentStep(step) {
    const s1 = document.getElementById("assessment-step-1");
    const s2 = document.getElementById("assessment-step-2");
    const kicker = document.getElementById("post-stim-step-kicker");
    const title = document.getElementById("post-stim-modal-title");

    if (s1) s1.classList.toggle("hidden", step !== 1);
    if (s2) s2.classList.toggle("hidden", step !== 2);

    [1, 2].forEach(i => {
        const bar = document.getElementById(`main-bar-${i}`);
        const lbl = document.getElementById(`main-lbl-${i}`);
        if (bar) {
            bar.className = i <= step
                ? "h-1.5 rounded-full bg-[#0d9488] transition-all"
                : "h-1.5 rounded-full bg-slate-200 transition-all";
        }
        if (lbl) {
            lbl.className = i <= step
                ? "text-xs font-bold text-[#0f766e] mt-2"
                : "text-xs font-semibold text-slate-400 mt-2";
        }
    });

    if (kicker) kicker.textContent = `STEP ${step} OF 2`;
    if (title) {
        title.textContent = step === 1
            ? "ประเมินระดับความล้าทางจิตใจ"
            : "ผลการตรวจวัดความล้า (EEG Analysis)";
    }
}

// =========================================================================
// ALERT แจ้งเตือนฝั่งผู้ดูแลระบบ
// =========================================================================
function showOperatorSubjectDecisionAlert(fatigueLevelRaw, continueNext, subjectiveScoreText, progressLabel) {
    const existing = document.getElementById("operator-decision-alert-modal");
    if (existing) existing.remove();

    // ระดับจากโมเดล: น้อย / กลาง / มาก / ไม่มีข้อมูล  + Advice ของ rating ล่าสุด
    const cleanLevel = String(fatigueLevelRaw || "ไม่มีข้อมูล").replace("ระดับ", "").trim();
    const adviceText = (state.fatigueModelLatest && state.fatigueModelLatest.Advice) || "";
    const isRest = continueNext === "rest";
    const isContinue = !isRest && Boolean(continueNext);
    const modal = document.createElement("div");
    modal.id = "operator-decision-alert-modal";
    modal.className = "fixed inset-0 z-[80] bg-slate-950/55 backdrop-blur-sm flex items-center justify-center p-4 transition-opacity";

    let levelUi = {
        cardCls: "bg-amber-50/75 border-amber-200/90",
        iconCls: "bg-amber-100 text-amber-700",
        textCls: "text-amber-700",
        pillCls: "bg-amber-100/90 text-amber-800 border-amber-200",
        eng: "Medium",
        label: "ระดับกลาง"
    };

    if (cleanLevel === "ไม่มีข้อมูล") {
        levelUi = {
            cardCls: "bg-slate-50 border-slate-200",
            iconCls: "bg-slate-100 text-slate-500",
            textCls: "text-slate-500",
            pillCls: "bg-slate-100 text-slate-600 border-slate-200",
            eng: "No data",
            label: "ไม่มีข้อมูล"
        };
    } else if (cleanLevel === "น้อย") {
        levelUi = {
            cardCls: "bg-emerald-50/75 border-emerald-200/90",
            iconCls: "bg-emerald-100 text-emerald-700",
            textCls: "text-emerald-700",
            pillCls: "bg-emerald-100/90 text-emerald-800 border-emerald-200",
            eng: "Low",
            label: "ระดับน้อย"
        };
    } else if (cleanLevel === "มาก") {
        levelUi = {
            cardCls: "bg-rose-50/75 border-rose-200/90",
            iconCls: "bg-rose-100 text-rose-700",
            textCls: "text-rose-700",
            pillCls: "bg-rose-100/90 text-rose-800 border-rose-200",
            eng: "High",
            label: "ระดับมาก"
        };
    }

    const theme = isContinue
        ? {
            pillClass: "bg-emerald-50 text-emerald-700 border-emerald-200/80",
            dotClass: "bg-emerald-600",
            statusText: "CONTINUE • ดำเนินการทดสอบต่อ",
            iconWrap: "bg-emerald-50 text-emerald-600 ring-4 ring-emerald-50/60",
            headline: `อาสาสมัครเลือก <span class="text-emerald-600">"ดำเนินการทดสอบต่อ"</span>`,
            subtext: "ระบบกำลังดำเนินการกระตุ้นในรอบที่เหลือต่อโดยอัตโนมัติ",
            iconSvg: `<svg class="w-7 h-7" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.4" d="M5 13l4 4L19 7"/></svg>`
        }
        : isRest ? {
            pillClass: "bg-amber-50 text-amber-700 border-amber-200/80",
            dotClass: "bg-amber-500",
            statusText: "REST • กำลังพัก",
            iconWrap: "bg-amber-50 text-amber-600 ring-4 ring-amber-50/60",
            headline: `อาสาสมัครเลือก <span class="text-amber-600">"หยุดพัก"</span>`,
            subtext: "พักได้ไม่จำกัดเวลา — Spacebar = ทำต่อจากรอบเดิม, Enter = ออกจากการทดลอง (ผู้วิจัยกดปุ่มที่มุมขวาล่างแทนได้)",
            iconSvg: `<svg class="w-7 h-7" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.4" d="M10 9v6m4-6v6m7-3a9 9 0 11-18 0 9 9 0 0118 0z"/></svg>`
        }
        : {
            pillClass: "bg-rose-50 text-rose-700 border-rose-200/80",
            dotClass: "bg-rose-600",
            statusText: "STOP & REST • หยุดพัก",
            iconWrap: "bg-rose-50 text-rose-600 ring-4 ring-rose-50/60",
            headline: `อาสาสมัครเลือก <span class="text-rose-600">"ไม่ทำต่อ (หยุดพัก)"</span>`,
            subtext: "ระบบบันทึกข้อมูลรอบที่ทำไปแล้วเรียบร้อย และแสดงหน้าสรุปผลการทดลองทันที",
            iconSvg: `<svg class="w-7 h-7" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.4" d="M10 9v6m4-6v6m7-3a9 9 0 11-18 0 9 9 0 0118 0z"/></svg>`
        };

    modal.innerHTML = `
        <div class="w-full max-w-xl rounded-[32px] bg-white p-7 sm:p-8 shadow-[0_32px_90px_-16px_rgba(15,23,42,0.35)] border border-slate-100 space-y-6">
            <div class="flex items-center justify-between gap-2">
                <span class="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full border text-xs font-mono font-bold ${theme.pillClass}">
                    <span class="w-1.5 h-1.5 rounded-full ${theme.dotClass}"></span>
                    ${theme.statusText}
                </span>
                <span class="font-mono text-xs font-bold text-slate-400">${progressLabel}</span>
            </div>

            <div class="text-center space-y-2.5 pt-1">
                <div class="mx-auto w-14 h-14 rounded-2xl ${theme.iconWrap} flex items-center justify-center">
                    ${theme.iconSvg}
                </div>
                <h3 class="text-xl sm:text-2xl font-bold text-slate-900 pt-1">${theme.headline}</h3>
                <p class="text-xs sm:text-sm text-slate-500 max-w-md mx-auto leading-relaxed">${theme.subtext}</p>
            </div>

            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 bg-slate-50/90 border border-slate-200/70 rounded-2xl p-3">
                <div class="rounded-xl border px-4 py-3.5 flex items-center gap-3.5 transition-all ${levelUi.cardCls}">
                    <div class="w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${levelUi.iconCls}">
                        <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.2" d="M3 12h4l3-7 4 14 3-7h4"/>
                        </svg>
                    </div>
                    <div class="min-w-0 text-left">
                        <div class="text-xs font-semibold text-slate-500">ผลความล้า (EEG Analysis)</div>
                        <div class="flex items-center gap-2 mt-0.5">
                            <span class="text-base font-extrabold whitespace-nowrap ${levelUi.textCls}">${levelUi.label}</span>
                            <span class="px-2 py-0.5 rounded-md border text-[10px] font-mono font-bold ${levelUi.pillCls}">${levelUi.eng}</span>
                        </div>
                    </div>
                </div>

                <div class="bg-white rounded-xl border border-slate-200/80 px-4 py-3.5 flex items-center gap-3.5">
                    <div class="w-10 h-10 rounded-xl bg-teal-50 text-teal-700 flex items-center justify-center shrink-0">
                        <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.2" d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2"/>
                        </svg>
                    </div>
                    <div class="min-w-0 text-left">
                        <div class="text-xs font-semibold text-slate-400">คะแนนความล้า (ใจ / ตา)</div>
                        <div class="font-mono text-base font-extrabold text-teal-700 mt-0.5 whitespace-nowrap">${subjectiveScoreText}</div>
                    </div>
                </div>
            </div>

            ${adviceText ? `<div class="rounded-2xl border border-slate-200 bg-white px-4 py-3 text-sm font-semibold text-slate-700"><span class="text-xs font-bold text-slate-400 block mb-0.5">คำแนะนำจากระบบ (EEG + SSVEP + PERCLOS + คะแนน)</span>${adviceText}</div>` : ""}

            <button type="button" onclick="document.getElementById('operator-decision-alert-modal').remove()"
                class="w-full py-4 rounded-2xl bg-[#0d1526] hover:bg-slate-800 text-white font-bold text-sm shadow-lg shadow-slate-900/15 transition-all cursor-pointer">
                รับทราบและดำเนินการต่อ
            </button>
        </div>`;

    document.body.appendChild(modal);
}

// =========================================================================
// STAGE 3 SUMMARY RENDERER (SSVEP + ความล้า EEG + อัตราถูก–ผิด — ค่าจริงเท่านั้น)
// =========================================================================
function renderStage3Summary() {
    const subId = state.subject.id || "—";
    const totalTrials = Number(document.getElementById("total-trials-input")?.value) || 60;
    const completedCount = Object.keys(state.completedConditions || {}).length;
    const hasAnyData = completedCount > 0 || Boolean(state.latestBlockResult);

    const latest = state.latestBlockResult || { fatigueLevel: "ไม่มีข้อมูล", eegZ: null, ssvepPct: "0.0" };
    // แทนค่า % เดิม: z เฉลี่ยของ feature EEG ใน 10 trial ล่าสุด (โมเดล)
    const displayIdxText = hasAnyData && latest.eegZ !== null && latest.eegZ !== undefined ? `z = ${Number(latest.eegZ).toFixed(2)}` : "—";

    const subBadgeEl = document.getElementById("s3-sub-badge");
    if (subBadgeEl) subBadgeEl.textContent = subId;

    const fCard = document.getElementById("s3-fatigue-card");
    const fBadge = document.getElementById("s3-fatigue-badge");
    const fIcon = document.getElementById("s3-fatigue-icon");
    const fTitle = document.getElementById("s3-fatigue-title");
    const fIdx = document.getElementById("s3-fatigue-idx");

    if (!hasAnyData || latest.fatigueLevel === "ไม่มีข้อมูล") {
        fCard.className = "clinical-card border-2 border-slate-200 p-6 flex flex-col justify-between transition-all";
        fBadge.className = "px-2.5 py-0.5 text-xs font-mono font-bold rounded-lg bg-slate-100 text-slate-600 border border-slate-200";
        fIcon.className = "w-12 h-12 rounded-2xl bg-slate-100 border border-slate-200 flex items-center justify-center text-slate-500 shrink-0";
        fTitle.textContent = hasAnyData ? "ไม่มีข้อมูล EEG ที่ใช้ได้" : "ยังไม่มีข้อมูลการทดลอง";
        fTitle.className = "text-xl font-bold text-slate-600";
        fIdx.textContent = displayIdxText;
        fIdx.className = "font-mono font-bold text-slate-600";
    } else if (latest.fatigueLevel === "น้อย") {
        fCard.className = "clinical-card border-2 border-emerald-300 p-6 flex flex-col justify-between transition-all";
        fBadge.className = "px-2.5 py-0.5 text-xs font-mono font-bold rounded-lg bg-emerald-50 text-emerald-700 border border-emerald-200";
        fIcon.className = "w-12 h-12 rounded-2xl bg-emerald-50 border border-emerald-200 flex items-center justify-center text-emerald-600 shrink-0";
        fTitle.textContent = "ความล้าระดับน้อย (Low)";
        fTitle.className = "text-xl font-bold text-emerald-700";
        fIdx.textContent = displayIdxText;
        fIdx.className = "font-mono font-bold text-emerald-700";
    } else if (latest.fatigueLevel === "มาก") {
        fCard.className = "clinical-card border-2 border-rose-300 p-6 flex flex-col justify-between transition-all";
        fBadge.className = "px-2.5 py-0.5 text-xs font-mono font-bold rounded-lg bg-rose-50 text-rose-700 border border-rose-200";
        fIcon.className = "w-12 h-12 rounded-2xl bg-rose-50 border border-rose-200 flex items-center justify-center text-rose-600 shrink-0";
        fTitle.textContent = "ความล้าระดับมาก (High)";
        fTitle.className = "text-xl font-bold text-rose-700";
        fIdx.textContent = displayIdxText;
        fIdx.className = "font-mono font-bold text-rose-700";
    } else {
        fCard.className = "clinical-card border-2 border-amber-300 p-6 flex flex-col justify-between transition-all";
        fBadge.className = "px-2.5 py-0.5 text-xs font-mono font-bold rounded-lg bg-amber-50 text-amber-700 border border-amber-200";
        fIcon.className = "w-12 h-12 rounded-2xl bg-amber-50 border border-amber-200 flex items-center justify-center text-amber-600 shrink-0";
        fTitle.textContent = "ความล้าระดับกลาง (Medium)";
        fTitle.className = "text-xl font-bold text-amber-700";
        fIdx.textContent = displayIdxText;
        fIdx.className = "font-mono font-bold text-amber-700";
    }

    const conditionOrder = isCalibrateFirstMode() ? [
        { pattern: "Personalized", freqMode: "personalized", freqLabel: "ตามผล Calibration" }
    ] : [
        { pattern: "Checkerboard", freqMode: "single", freqLabel: "Fundamental" },
        { pattern: "Checkerboard", freqMode: "harmonic", freqLabel: "Mixed" },
        { pattern: "Dot 80", freqMode: "single", freqLabel: "Fundamental" },
        { pattern: "Dot 80", freqMode: "harmonic", freqLabel: "Mixed" },
        { pattern: "Dot 160", freqMode: "single", freqLabel: "Fundamental" },
        { pattern: "Dot 160", freqMode: "harmonic", freqLabel: "Mixed" }
    ];

    let sumCorrect = 0;
    let sumTrials = 0;
    state.stage3Rows = [];

    const tbody = document.getElementById("s3-conditions-tbody");
    tbody.innerHTML = conditionOrder.map((c, idx) => {
        const key = `${c.pattern}|${c.freqMode}`;
        const isCompleted = Boolean(state.completedConditions[key]);
        const saved = state.conditionResults[key];

        const usedTrials = isCompleted && saved ? Number(saved.trials || totalTrials) : 0;
        const correct = isCompleted && saved ? Number(saved.correct || 0) : 0;
        const ssvepPct = isCompleted && saved && usedTrials > 0
            ? Number(saved.ssvepPct || ((correct / usedTrials) * 100)).toFixed(1)
            : "0.0";

        if (isCompleted && saved) {
            sumCorrect += correct;
            sumTrials += usedTrials;
        }

        state.stage3Rows.push({
            index: idx + 1,
            pattern: c.pattern,
            freqLabel: c.freqLabel,
            correct,
            trials: usedTrials,
            ssvepPct,
            isCompleted
        });

        const freqTextColor = c.freqMode === "harmonic"
            ? "text-indigo-600 dark:text-indigo-400"
            : "text-sky-600 dark:text-sky-400";

        if (!isCompleted || !saved) {
            return `
                <tr class="bg-slate-50/60 text-slate-400">
                    <td class="py-3.5 px-6 font-mono font-bold">#${idx + 1}</td>
                    <td class="py-3.5 px-4 font-semibold">${c.pattern}</td>
                    <td class="py-3.5 px-4 font-bold text-xs opacity-60 ${freqTextColor}">${c.freqLabel}</td>
                    <td class="py-3.5 px-4 text-center font-mono">0 / 0</td>
                    <td class="py-3.5 px-6 text-right font-mono">0.0%</td>
                </tr>`;
        }

        return `
            <tr class="hover:bg-[#f8fafb] transition-colors">
                <td class="py-3.5 px-6 font-mono font-bold text-slate-500">#${idx + 1}</td>
                <td class="py-3.5 px-4 font-semibold text-slate-700">${c.pattern}</td>
                <td class="py-3.5 px-4 font-bold text-xs ${freqTextColor}">${c.freqLabel}</td>
                <td class="py-3.5 px-4 text-center font-mono font-bold text-[#14283f]">${correct} / ${usedTrials}</td>
                <td class="py-3.5 px-6 text-right font-mono font-bold text-[#087f8c]">${ssvepPct}%</td>
            </tr>`;
    }).join("");

    const sumWrong = Math.max(0, sumTrials - sumCorrect);
    const avgSsvep = sumTrials > 0 ? ((sumCorrect / sumTrials) * 100).toFixed(1) : "0.0";
    const wrongPct = sumTrials > 0 ? (100 - Number(avgSsvep)).toFixed(1) : "0.0";

    const condPillEl = document.getElementById("s3-cond-pill");
    const accEl = document.getElementById("s3-accuracy-pct");
    const fracEl = document.getElementById("s3-correct-fraction");
    const blocksEl = document.getElementById("s3-completed-blocks");
    if (condPillEl) condPillEl.textContent = `${completedCount} Conditions`;
    if (accEl) accEl.textContent = `${avgSsvep}%`;
    if (fracEl) fracEl.textContent = `(${sumCorrect} / ${sumTrials} รอบ)`;
    if (blocksEl) blocksEl.textContent = `${completedCount} / ${conditionOrder.length} เงื่อนไข`;

    const correctCntEl = document.getElementById("s3-correct-count");
    const wrongCntEl = document.getElementById("s3-wrong-count");
    const correctPillEl = document.getElementById("s3-correct-pct-pill");
    const wrongPillEl = document.getElementById("s3-wrong-pct-pill");
    const correctBarEl = document.getElementById("s3-clf-correct-bar");
    const wrongBarEl = document.getElementById("s3-clf-wrong-bar");
    const totalTrialsTxtEl = document.getElementById("s3-total-trials-txt");

    if (correctCntEl) correctCntEl.innerHTML = `${sumCorrect} <span class="text-xs font-medium text-[#0f766e]">ครั้ง</span>`;
    if (wrongCntEl) wrongCntEl.innerHTML = `${sumWrong} <span class="text-xs font-medium text-[#e11d48]">ครั้ง</span>`;
    if (correctPillEl) correctPillEl.textContent = `${avgSsvep}%`;
    if (wrongPillEl) wrongPillEl.textContent = `${wrongPct}%`;
    if (correctBarEl) correctBarEl.style.width = `${avgSsvep}%`;
    if (wrongBarEl) wrongBarEl.style.width = `${wrongPct}%`;
    if (totalTrialsTxtEl) totalTrialsTxtEl.textContent = `${sumTrials} รอบ`;

    if (isDualScreenActive() && typeof externalSubjectWin.showSubjectFinalSummary === "function") {
        externalSubjectWin.showSubjectFinalSummary({
            subId,
            fatigueLevel: hasAnyData ? latest.fatigueLevel : "ไม่มีข้อมูล",
            displayIdxText,
            avgSsvep,
            wrongPct,
            sumCorrect,
            sumWrong,
            sumTrials,
            completedCount,
            totalCount: conditionOrder.length, // <-- เพิ่มบรรทัดนี้เข้าไปครับ
            rows: state.stage3Rows
        });
    }
}