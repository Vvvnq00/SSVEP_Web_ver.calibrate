function showToast(message) {
    const container = document.getElementById("toast-container");
    if (!container) return;
    const toast = document.createElement("div");
    toast.className = "pointer-events-auto px-4 py-2.5 rounded-xl bg-white border border-[#bde2e3] text-[#14283f] shadow-lg text-xs font-semibold flex items-center gap-2 transition-all";
    toast.innerHTML = `<span class="w-2 h-2 rounded-full bg-[#087f8c]"></span><span>${message}</span>`;
    container.appendChild(toast);
    setTimeout(() => {
        toast.style.opacity = "0";
        setTimeout(() => toast.remove(), 300);
    }, 3000);
}

function navigateToStage(stageNum) {
    // ปิดหน้าต่าง Eye Calibration อัตโนมัติทุกครั้งที่เปลี่ยนหน้า
    if (typeof EyeCalibrationClient !== "undefined" && typeof EyeCalibrationClient.closeModal === "function") {
        EyeCalibrationClient.closeModal();
    }
    const calModal = document.getElementById("eye-calibration-modal");
    if (calModal) calModal.classList.add("hidden");

    state.currentStage = stageNum;

    // ซ่อน/แสดง Section ตามขั้นตอน
    document.querySelectorAll(".stage-section").forEach((el, idx) => {
        el.classList.toggle("hidden", idx + 1 !== stageNum);
    });

    // อัปเดตสถานะและล็อกขนาดปุ่มขั้นตอนด้านบนให้คงที่ (!text-sm font-bold)
    [1, 2, 3, 4, 5].forEach(num => {
        const btn = document.getElementById(`step-btn-${num}`);
        if (!btn) return;
        btn.className = (num === stageNum)
            ? "stage-link is-active !text-sm font-bold"
            : "stage-link !text-sm font-bold";
    });

    if (stageNum === 2) {
        if (typeof initEEGCanvas === "function") {
            initEEGCanvas();
        }
        if (typeof renderProtocolMatrix === "function") {
            renderProtocolMatrix();
        }
        if (typeof renderStimulusPreview === "function") {
            renderStimulusPreview();
        }
        if (typeof updateStartButtonRegistrationState === "function") {
            updateStartButtonRegistrationState();
        }

        if (typeof Stage2Tabs !== "undefined") Stage2Tabs.switchTo(Stage2Tabs.getCurrent(), true);
        
        // [เพิ่ม] อัปเดต Researcher ITR Dashboard บนหน้า Stage 2
        if (typeof ITRDashboard !== "undefined") {
            ITRDashboard.updateAll();
        }
        const eegCanvas = document.getElementById("eeg-canvas");
        if (eegCanvas && typeof MonitorCharts !== "undefined") {
            MonitorCharts.drawEEG(eegCanvas);
        }

    } else if (stageNum === 5) {
        if (typeof AuthUI !== "undefined") AuthUI.renderSettings();
    } else if (stageNum === 4) {
        if (typeof DataManager !== "undefined") DataManager.load();
    } else if (stageNum === 3) {
        if (typeof renderStage3Summary === "function") {
            renderStage3Summary();
        }
        if (typeof renderAnalyticsCharts === "function") {
            renderAnalyticsCharts();
        }
        if (typeof populateAnalyticsSummary === "function") {
            populateAnalyticsSummary();
        }
        // [เพิ่ม] อัปเดต Researcher ITR Dashboard บนหน้า Stage 3
        if (typeof ITRDashboard !== "undefined") {
            ITRDashboard.updateAll();
        }
    }

    window.scrollTo({ top: 0, behavior: "smooth" });
}

// ---------------------------------------------------------------- ตรวจรหัสอาสาสมัคร (หน้าลงทะเบียน)
// ช่องรหัสขึ้นต้นด้วย "SUB-" ไว้ให้แล้ว: ถ้ายังไม่มีอะไรต่อท้าย ถือว่ายังไม่ได้กรอก
let registeredSubjects = [];   // [{id, sources:["calibration","session"], calib_trials}]
function isSubIdEmpty(v) {
    return String(v || "").trim().replace(/^SUB-?/i, "").trim() === "";
}
function findRegisteredSubject(id) {
    const key = String(id || "").trim().toUpperCase();
    if (!key) return null;
    return registeredSubjects.find(x => String(x.id).trim().toUpperCase() === key) || null;
}
function fetchRegisteredSubjects() {
    const base = typeof getBackendBaseUrl === "function" ? getBackendBaseUrl() : "";
    return fetch(`${base}/api/subjects/registered`)
        .then(r => (r.ok ? r.json() : null))
        .then(d => { if (d && Array.isArray(d.subjects)) registeredSubjects = d.subjects; validateSubIdField(); })
        .catch(() => { });
}
function describeDuplicate(dup) {
    const parts = [];
    if (dup.sources.includes("calibration")) parts.push(`มีผล Stim Calibration แล้ว ${dup.calib_trials || 0}/30 Trials`);
    if (dup.sources.includes("session")) parts.push("มีไฟล์รายงานการทดลองแล้ว");
    if (dup.sources.includes("recording")) parts.push("มีไฟล์บันทึกสัญญาณแล้ว");
    if (dup.sources.includes("registration") && parts.length === 0) parts.push("ลงทะเบียนไว้แล้ว");
    return parts.join(" • ") || "มีข้อมูลในระบบแล้ว";
}
// คืน {empty, dup} และอัปเดตข้อความใต้ช่อง
//   - รหัสว่าง: แจ้งเตือนเฉพาะหลังกด "บันทึกและดำเนินการต่อ" (subIdSubmitTried) ไม่แสดงตั้งแต่เปิดหน้า
//   - รหัสซ้ำ: แจ้งเตือนทันทีที่พิมพ์
let subIdSubmitTried = false;
function validateSubIdField() {
    const input = document.getElementById("sub-id");
    const msg = document.getElementById("sub-id-msg");
    const hint = document.getElementById("sub-id-hint");
    const btn = document.getElementById("sub-submit-btn");
    if (!input) return { empty: true, dup: null };
    const v = input.value.trim();
    const empty = isSubIdEmpty(v);
    // ลงทะเบียนคนเดิมซ้ำในรอบนี้ (เช่น กลับมาแก้อายุ) ไม่ถือว่าซ้ำ
    const sameAsCurrent = state.subject && state.subject.id && state.subject.id.toUpperCase() === v.toUpperCase();
    const dup = !empty && !sameAsCurrent ? findRegisteredSubject(v) : null;
    const box = input.closest(".field-control");
    const showEmpty = empty && subIdSubmitTried;
    if (msg) {
        if (showEmpty) {
            msg.textContent = "กรุณากรอกรหัสอาสาสมัครต่อจาก SUB- ก่อนดำเนินการต่อ";
            msg.style.color = "#b91c1c";
        } else if (dup) {
            msg.textContent = `⚠ รหัส ${dup.id} มีอยู่ในระบบแล้ว (${describeDuplicate(dup)}) — ตรวจสอบว่าไม่ได้พิมพ์ซ้ำกับคนอื่น`;
            msg.style.color = "#b45309";
        }
        msg.style.display = showEmpty || dup ? "block" : "none";
    }
    if (hint) hint.style.display = showEmpty || dup ? "none" : "";
    if (box) {
        box.style.borderColor = showEmpty ? "#fca5a5" : dup ? "#f59e0b" : "";
        box.style.boxShadow = dup ? "0 0 0 3px rgba(245,158,11,.15)" : "";
    }
    if (btn) {   // ปุ่มกดได้เสมอ — การตรวจรหัสว่างทำตอนกด (handleStage1Submit)
        btn.disabled = false;
        btn.style.opacity = "";
        btn.style.cursor = "";
    }
    return { empty, dup };
}
function initSubIdValidation() {
    const input = document.getElementById("sub-id");
    if (!input || input.dataset.validated) return;
    input.dataset.validated = "1";
    input.addEventListener("input", validateSubIdField);
    input.addEventListener("focus", fetchRegisteredSubjects);
    validateSubIdField();
    fetchRegisteredSubjects();
}

function handleStage1Submit(e) {
    e.preventDefault();
    const newSubId = document.getElementById("sub-id").value.trim();
    const newSubAge = parseInt(document.getElementById("sub-age").value, 10);
    const newSubGender = document.getElementById("sub-gender").value;
    const receiveFeedback = document.getElementById("sub-feedback")?.value !== "false";
    const calibChoice = document.getElementById("sub-calib")?.value || "";
    const calibrateFirst = calibChoice === "calibrate";

    subIdSubmitTried = true;
    const idCheck = validateSubIdField();
    if (idCheck.empty) {
        showToast("กรุณากรอกรหัสอาสาสมัครก่อนดำเนินการต่อ");
        document.getElementById("sub-id")?.focus();
        return;
    }
    if (!newSubId || !newSubAge || !newSubGender || !calibChoice) {
        showToast("กรุณากรอกข้อมูลอาสาสมัครให้ครบถ้วน");
        return;
    }
    if (idCheck.dup && !window.confirm(`รหัส ${idCheck.dup.id} มีอยู่ในระบบแล้ว\n(${describeDuplicate(idCheck.dup)})\n\nถ้าเป็นอาสาสมัครคนเดิม กด OK เพื่อใช้ข้อมูลเดิมต่อ\nถ้าเป็นคนใหม่ กด Cancel แล้วแก้รหัส`)) {
        document.getElementById("sub-id")?.focus();
        return;
    }

    const validKeys = ["Checkerboard|single", "Checkerboard|harmonic", "Dot 80|single", "Dot 80|harmonic", "Dot 160|single", "Dot 160|harmonic"];
    const isAlreadyFull = validKeys.every(k => Boolean(state.completedConditions[k])) ||
        Boolean(state.completedConditions["Personalized|personalized"]);
    const modeChanged = Boolean(state.subject.calibrateFirst) !== calibrateFirst;

    if (state.subject.id !== newSubId || isAlreadyFull || modeChanged) {
        state.completedConditions = {};
        state.conditionResults = {};
        state.trialLogs = [];
        state.currentBlockLogs = [];
        state.fatigueCheckpointLogs = [];
        state.midwayMentalFatigue = null;
        state.finalMentalFatigue = null;
        state.finalEyeFatigue = null;
        state.latestBlockResult = null;
        state.fatigueModelLatest = null;
        state.stage3Rows = [];
        state.hasExportedCSV = false;
        clearAutoSavedSession();
        const curEl = document.getElementById("trial-current");
        const barEl = document.getElementById("trial-progress-bar");
        if (curEl) curEl.textContent = "0";
        if (barEl) barEl.style.width = "0%";
        renderClassificationLogUI();
        renderProtocolMatrix();
    }

    state.subject.id = newSubId;
    state.subject.age = newSubAge;
    state.subject.gender = newSubGender;
    state.subject.receiveFeedback = receiveFeedback;
    state.subject.calibrateFirst = calibrateFirst;

    // บันทึกลงทะเบียนกลางที่ backend (data_exports/participants/<รหัส>.json) — แท็บ "ข้อมูลอาสาสมัคร" ใช้ข้อมูลนี้
    try {
        fetch(`${typeof getBackendBaseUrl === "function" ? getBackendBaseUrl() : ""}/api/participants/register`, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ participant_id: newSubId, age: newSubAge, gender: newSubGender,
                receive_feedback: receiveFeedback, calibrate_first: calibrateFirst })
        }).catch(() => { });
    } catch (err) { }

    // ไม่มี Calibrate -> การกระตุ้นใช้รูปแบบเดิม (ปิด Personalized) | Calibrate -> อิงผล Calibration
    if (!calibrateFirst) {
        state.personalizedStim = null;
        if (typeof setPersonalizedMode === "function" && state.config.freqMode === "personalized") setPersonalizedMode(false);
    }
    if (typeof renderProtocolMatrix === "function") renderProtocolMatrix();

    if (typeof updateStartButtonRegistrationState === "function") {
        updateStartButtonRegistrationState();
    }
    // [เพิ่ม] อัปเดตข้อมูลอาสาสมัครใน ITR Dashboard
    if (typeof ITRDashboard !== "undefined") {
        ITRDashboard.updateAll();
    }

    // โหลด/เตรียมข้อมูล Stim Calibration ของอาสาสมัครคนนี้ (ถ้าเคยทำไว้จะโหลดผลเดิม)
    if (typeof StimCalibration !== "undefined") {
        StimCalibration.onSubjectChanged();
    }

    const fbLabel = receiveFeedback ? "รับฟีดแบค" : "ไม่รับฟีดแบค";
    const calLabel = calibrateFirst ? "Calibrate ก่อนการกระตุ้น" : "ไม่มี Calibrate";
    document.getElementById("disp-sub-id").textContent = state.subject.id;
    document.getElementById("disp-sub-meta").textContent = `• ${state.subject.age} ปี • ${state.subject.gender} • ${fbLabel} • ${calLabel}`;
    showToast(`บันทึกข้อมูลอาสาสมัคร ${state.subject.id} (${fbLabel} • ${calLabel}) เรียบร้อย`);
    navigateToStage(2);
    // เด้งไปแท็บตามที่เลือก: Calibrate -> Stim Calibration | ไม่มี Calibrate -> Monitor
    if (typeof Stage2Tabs !== "undefined") Stage2Tabs.switchTo(calibrateFirst ? "stimcal" : "monitor", true);
}

function startNewSubject(forceReset = false) {
    if (!forceReset && !state.hasExportedCSV && Object.keys(state.completedConditions).length > 0) {
        const subId = state.subject.id || "SUB-01";
        showToast(`⚠️ ยังไม่ได้บันทึกข้อมูลของ ${subId} กรุณากด "ส่งออกข้อมูลรวม (.csv)" ก่อน`);
        const warnModal = document.getElementById("unsaved-warning-modal");
        if (warnModal) {
            const subLabel = document.getElementById("unsaved-sub-id-label");
            if (subLabel) subLabel.textContent = subId;
            warnModal.classList.remove("hidden");
        }
        return;
    }

    const warnModal = document.getElementById("unsaved-warning-modal");
    if (warnModal) warnModal.classList.add("hidden");

    if (isDualScreenActive() && typeof externalSubjectWin.hideSubjectFinalSummary === "function") {
        externalSubjectWin.hideSubjectFinalSummary();
    }

    clearAutoSavedSession();
    if (typeof StimCalibration !== "undefined" && StimCalibration.isActive()) StimCalibration.stop(true, "subject_changed");
    state.personalizedStim = null;
    state.stimCalibration = null;
    if (state.config.freqMode === "personalized" && typeof setPersonalizedMode === "function") setPersonalizedMode(false);
    state.subject = { id: "", age: "", gender: "", receiveFeedback: true, calibrateFirst: false };
    state.completedConditions = {};
    state.conditionResults = {};
    state.trialLogs = [];
    state.currentBlockLogs = [];
    state.fatigueCheckpointLogs = [];
    state.midwayMentalFatigue = null;
    state.finalMentalFatigue = null;
    state.finalEyeFatigue = null;
    state.latestBlockResult = null;
    state.fatigueModelLatest = null;   // ผลโมเดลความล้าล่าสุด
    state.stage3Rows = [];
    state.hasExportedCSV = false;

    const subIdInput = document.getElementById("sub-id");
    const subAgeInput = document.getElementById("sub-age");
    const subGenderInput = document.getElementById("sub-gender");
    const subFeedbackInput = document.getElementById("sub-feedback");
    if (subIdInput) subIdInput.value = "SUB-";
    if (subAgeInput) subAgeInput.value = "";
    if (subGenderInput) subGenderInput.value = "";
    if (subFeedbackInput) subFeedbackInput.value = "";
    const subCalibInput = document.getElementById("sub-calib");
    if (subCalibInput) subCalibInput.value = "";
    subIdSubmitTried = false;
    setTimeout(() => { try { fetchRegisteredSubjects(); validateSubIdField(); } catch (e) { } }, 0);

    document.getElementById("disp-sub-id").textContent = "ยังไม่ระบุ";
    document.getElementById("disp-sub-meta").textContent = "";
    document.getElementById("trial-current").textContent = "0";
    document.getElementById("trial-progress-bar").style.width = "0%";
    renderClassificationLogUI();
    renderProtocolMatrix();

    if (typeof updateStartButtonRegistrationState === "function") {
        updateStartButtonRegistrationState();
    }
    // [เพิ่ม] รีเซ็ตค่าบน ITR Dashboard เมื่อเริ่มอาสาสมัครใหม่
    if (typeof ITRDashboard !== "undefined") {
        ITRDashboard.updateAll();
    }

    navigateToStage(1);
}

async function exportAndProceedNewSubject() {
    const warnModal = document.getElementById("unsaved-warning-modal");
    if (warnModal) warnModal.classList.add("hidden");
    await exportCurrentSessionReport();   // เดิมเรียก exportSessionCSV ซึ่งไม่มีอยู่จริง
    if (state.hasExportedCSV) {
        startNewSubject(true);
    }
}

function closeUnsavedWarningModal() {
    const warnModal = document.getElementById("unsaved-warning-modal");
    if (warnModal) warnModal.classList.add("hidden");
}

function mountAppComponents() {
    const mainContainer = document.getElementById("app-main-container");
    const modalsContainer = document.getElementById("app-modals-container");

    if (mainContainer) {
        mainContainer.innerHTML = [
            Stage1Component.render(),
            Stage2Component.render(),
            Stage3Component.render(),
            (typeof Stage4Component !== "undefined" ? Stage4Component.render() : ""),
            (typeof AuthUI !== "undefined" ? AuthUI.sectionHTML() : "")
        ].join("\n");
    }

    if (modalsContainer) {
        modalsContainer.innerHTML = ModalsComponent.render();
    }
}

// =========================================================================
// DARK MODE CONTROLLER
// =========================================================================
function applyTheme(isDark) {
    const htmlEl = document.documentElement;
    htmlEl.classList.toggle("dark", isDark);
    localStorage.setItem("ssvep_theme", isDark ? "dark" : "light");

    const btn = document.getElementById("btn-toggle-darkmode");
    if (btn) {
        btn.innerHTML = isDark
            ? `<svg class="w-4 h-4 text-amber-400 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2"
                    d="M12 3v1m0 16v1m9-9h-1M4 12H3m15.364 6.364l-.707-.707M6.343 3.43l-.707-.707m12.728 0l-.707.707M6.343 17.657l-.707.707M16 12a4 4 0 11-8 0 4 4 0 018 0z" />
               </svg><span class="whitespace-nowrap">Light Mode</span>`
            : `<svg class="w-4 h-4 text-slate-600 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2"
                    d="M20.354 15.354A9 9 0 018.646 3.646 9.003 9.003 0 0012 21a9.003 9.003 0 008.354-5.646z" />
               </svg><span class="whitespace-nowrap">Dark Mode</span>`;
    }

    const eegCanvas = document.getElementById("eeg-canvas");
    if (eegCanvas && typeof MonitorCharts !== "undefined") {
        MonitorCharts.drawEEG(eegCanvas);
    }

    // [เพิ่ม] วาดกราฟ ITR ใหม่เมื่อสลับโหมดมืด/สว่าง
    if (typeof ITRDashboard !== "undefined") {
        ITRDashboard.updateAll();
    }

    if (typeof externalSubjectWin !== "undefined" && externalSubjectWin && !externalSubjectWin.closed) {
        externalSubjectWin.document.documentElement.classList.toggle("dark", isDark);
    }
}

function toggleDarkMode() {
    const isCurrentlyDark = document.documentElement.classList.contains("dark");
    applyTheme(!isCurrentlyDark);
}

function initDarkModeButton() {
    const savedTheme = localStorage.getItem("ssvep_theme");
    const isDark = savedTheme === "dark";

    const headerInner = document.querySelector(".header-inner") || document.querySelector("header") || document.body;
    if (!document.getElementById("btn-toggle-darkmode")) {
        const btn = document.createElement("button");
        btn.id = "btn-toggle-darkmode";
        btn.type = "button";
        btn.onclick = toggleDarkMode;
        btn.className = "ml-2 shrink-0 whitespace-nowrap inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full border border-slate-200 bg-white text-xs font-bold text-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 transition-all cursor-pointer shadow-2xs";

        if (headerInner === document.body) {
            btn.style.cssText = "position:fixed;top:14px;right:16px;z-index:999;";
        }
        headerInner.appendChild(btn);
    }

    applyTheme(isDark);
}

window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeUserPOVFullscreen();
});

document.addEventListener("fullscreenchange", () => {
    if (!document.fullscreenElement) {
        const modal = document.getElementById("user-pov-modal");
        if (modal) modal.classList.add("hidden");
    }
});

window.addEventListener("DOMContentLoaded", () => {
    mountAppComponents();
    initDarkModeButton();
    if (typeof AuthUI !== "undefined") AuthUI.init();   // บัญชี / ทีม (js/auth-ui.js)
    try { initSubIdValidation(); } catch (e) { console.error(e); }
    clearAutoSavedSession();

    try { selectPattern(state.config.pattern || "Checkerboard"); } catch (e) { console.error(e); }
    try { setFreqMode(state.config.freqMode || "single"); } catch (e) { console.error(e); }
    try { regenerateBalancedQueue(); } catch (e) { console.error(e); }
    try { renderProtocolMatrix(); } catch (e) { console.error(e); }

    if (typeof updateStartButtonRegistrationState === "function") {
        updateStartButtonRegistrationState();
    }

    // [เพิ่ม] สร้างและอัปเดต ITR Dashboard ทันทีเมื่อโหลดหน้าเว็บเสร็จ
    try {
        if (typeof ITRDashboard !== "undefined") ITRDashboard.updateAll();
        if (typeof Stage2Tabs !== "undefined") Stage2Tabs.mount();
    } catch (e) { console.error(e); }

    try { if (typeof StimCalibration !== "undefined") StimCalibration.init(); } catch (e) { console.error(e); }
    try { updateTimingSummary(); } catch (e) { console.error(e); }
    try { renderClassificationLogUI(); } catch (e) { console.error(e); }
    try { renderAllStimulusCanvases(); } catch (e) { console.error(e); }
    try {
        if (typeof initEEGWebSocket === "function") initEEGWebSocket();
    } catch (e) { console.error(e); }

    const eegCanvas = document.getElementById("eeg-canvas");
    if (eegCanvas && typeof MonitorCharts !== "undefined") {
        MonitorCharts.drawEEG(eegCanvas);
    }
});