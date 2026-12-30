let externalSubjectWin = null;
let cachedSecondBounds = null;
let cachedScreenDetails = null;
let currentRenderState = { phase: "IDLE", isRunning: false };
window.currentRenderState = currentRenderState;

const dualScreenChannel = typeof BroadcastChannel !== "undefined"
    ? new BroadcastChannel("ssvep_bci_dual_screen")
    : null;

function isDualScreenActive() {
    return Boolean(externalSubjectWin && !externalSubjectWin.closed);
}

function moveExternalSubjectToSecondScreen(extScreen) {
    if (!extScreen) return;
    cachedSecondBounds = {
        availLeft: extScreen.left ?? extScreen.availLeft,
        availTop: extScreen.top ?? extScreen.availTop,
        availWidth: extScreen.width ?? extScreen.availWidth,
        availHeight: extScreen.height ?? extScreen.availHeight
    };
    if (isDualScreenActive()) {
        try {
            externalSubjectWin.moveTo(cachedSecondBounds.availLeft, cachedSecondBounds.availTop);
            externalSubjectWin.resizeTo(cachedSecondBounds.availWidth, cachedSecondBounds.availHeight);
            externalSubjectWin.focus();
            if (typeof externalSubjectWin.enterSubjectFullscreen === "function") {
                externalSubjectWin.enterSubjectFullscreen();
            }
        } catch (e) { }
    }
}

async function cacheSecondScreenBounds() {
    try {
        if ("getScreenDetails" in window) {
            if (!cachedScreenDetails) {
                cachedScreenDetails = await window.getScreenDetails();
                cachedScreenDetails.addEventListener("screenschange", () => {
                    const ext = cachedScreenDetails.screens.find(s => s !== cachedScreenDetails.currentScreen);
                    if (ext) {
                        moveExternalSubjectToSecondScreen(ext);
                    }
                });
            }
            const extScreen = cachedScreenDetails.screens.find(s => s !== cachedScreenDetails.currentScreen);
            if (extScreen) {
                moveExternalSubjectToSecondScreen(extScreen);
            }
        }
    } catch (e) { }
}

function closeUserPOVFullscreen() {
    const modal = document.getElementById("user-pov-modal");
    if (modal) modal.classList.add("hidden");
    if (document.fullscreenElement && document.exitFullscreen) {
        document.exitFullscreen().catch(() => { });
    }
}

function openUserPOVFullscreen() {
    const modal = document.getElementById("user-pov-modal");
    if (!modal) return;
    modal.classList.remove("hidden");
    if (!document.fullscreenElement && modal.requestFullscreen) {
        modal.requestFullscreen().catch(() => { });
    }
    renderAllStimulusCanvases();
}

function renderAllStimulusCanvases() {
    window.currentRenderState = currentRenderState;

    const previewCanvas = document.getElementById("stim-preview-canvas");
    if (previewCanvas && typeof StimulusEngine !== "undefined") {
        // แท็บ Monitor แสดงการกระตุ้นจริงเสมอ (ตัวกระตุ้นของ Calibrate แสดงที่จอจำลองในแท็บ Stim Calibration)
        const monitorState = currentRenderState && currentRenderState.calibMode ? { phase: "IDLE", isRunning: false } : currentRenderState;
        StimulusEngine.renderFrame(previewCanvas.getContext("2d"), previewCanvas.width, previewCanvas.height, monitorState);
    }

    // จอจำลองอาสาสมัครในแท็บ Stim Calibration
    if (typeof StimCalibration !== "undefined" && StimCalibration.renderPreview) {
        try { StimCalibration.renderPreview(); } catch (e) { }
    }

    const povModal = document.getElementById("user-pov-modal");
    const povCanvas = document.getElementById("user-pov-canvas");
    if (povModal && !povModal.classList.contains("hidden") && povCanvas && typeof StimulusEngine !== "undefined") {
        window.renderStimulusFrame(povCanvas.getContext("2d"), povCanvas.width, povCanvas.height, currentRenderState);
    }

    if (dualScreenChannel) {
        try {
            dualScreenChannel.postMessage(currentRenderState);
        } catch (e) { }
    }

    if (isDualScreenActive() && typeof externalSubjectWin.updateSubjectRenderState === "function") {
        try {
            externalSubjectWin.updateSubjectRenderState(currentRenderState);
        } catch (e) { }
    }
}

async function openExternalSubjectMonitor(keepRunningState = false) {
    if (state.isRunning && !keepRunningState) {
        pauseExperiment();
    }
    closeUserPOVFullscreen();

    if (!keepRunningState) {
        state.isRunning = false;
        window.isExperimentRunning = false;
        currentRenderState = { phase: "IDLE", isRunning: false };
        window.currentRenderState = currentRenderState;
    }

    const isDark = document.documentElement.classList.contains("dark");

    // 1. ถ้าเปิดหน้าต่างค้างไว้อยู่แล้ว ให้โฟกัสและอัปเดตสถานะ
    if (externalSubjectWin && !externalSubjectWin.closed) {
        externalSubjectWin.document.documentElement.classList.toggle("dark", isDark);
        if (cachedSecondBounds) {
            try {
                externalSubjectWin.moveTo(cachedSecondBounds.availLeft, cachedSecondBounds.availTop);
                externalSubjectWin.resizeTo(cachedSecondBounds.availWidth, cachedSecondBounds.availHeight);
            } catch (e) { }
        }
        externalSubjectWin.focus();
        if (typeof externalSubjectWin.enterSubjectFullscreen === "function") {
            externalSubjectWin.enterSubjectFullscreen();
        }
        renderAllStimulusCanvases();
        await cacheSecondScreenBounds();
        return;
    }

    // 2. เปิดหน้าต่างทันทีตอนคลิก (ป้องกันเบราว์เซอร์บล็อก Pop-up ตอนรอ Allow)
    const targetLeft = cachedSecondBounds ? cachedSecondBounds.availLeft : (window.screen.left || window.screen.availLeft || 0);
    const targetTop = cachedSecondBounds ? cachedSecondBounds.availTop : (window.screen.top || window.screen.availTop || 0);
    const targetW = cachedSecondBounds ? cachedSecondBounds.availWidth : window.screen.width;
    const targetH = cachedSecondBounds ? cachedSecondBounds.availHeight : window.screen.height;

    const features = `popup=yes,fullscreen=yes,toolbar=no,location=no,directories=no,status=no,menubar=no,scrollbars=no,resizable=yes,left=${targetLeft},top=${targetTop},width=${targetW},height=${targetH}`;
    externalSubjectWin = window.open("subject_display.html?v=8", "SubjectStimulusWindow", features);

    if (!externalSubjectWin) {
        return showToast("เบราว์เซอร์บล็อก Pop-up กรุณาอนุญาต Pop-up");
    }

    try {
        externalSubjectWin.document.documentElement.requestFullscreen({ navigationUI: "hide" }).catch(() => { });
    } catch (e) { }

    externalSubjectWin.addEventListener("load", () => {
        const currentDark = document.documentElement.classList.contains("dark");
        externalSubjectWin.document.documentElement.classList.toggle("dark", currentDark);

        if (cachedSecondBounds) {
            try {
                externalSubjectWin.moveTo(cachedSecondBounds.availLeft, cachedSecondBounds.availTop);
                externalSubjectWin.resizeTo(cachedSecondBounds.availWidth, cachedSecondBounds.availHeight);
            } catch (e) { }
        }
        // ลองขยายเต็มจออัตโนมัติ (ถ้าเบราว์เซอร์อนุญาต)
        setTimeout(() => {
            if (typeof externalSubjectWin.enterSubjectFullscreen === "function") {
                externalSubjectWin.enterSubjectFullscreen();
            }
        }, 120);
        renderAllStimulusCanvases();
    });

    const badge = document.getElementById("dual-screen-badge");
    const dot = document.getElementById("dual-screen-dot");
    const text = document.getElementById("dual-screen-text");
    if (badge && dot && text) {
        badge.className = "inline-flex items-center gap-2 px-3 py-1 rounded-full bg-emerald-50 border border-emerald-200 text-xs";
        dot.className = "w-2 h-2 rounded-full bg-emerald-500 pulse-live";
        text.textContent = "เปิดจอที่ 2 แล้ว";
        text.className = "font-bold text-emerald-700";
    }

    externalSubjectWin.addEventListener("beforeunload", () => {
        if (badge && dot && text) {
            badge.className = "inline-flex items-center gap-2 px-3 py-1 rounded-full bg-[#f8fafb] border border-[#e2eaf0] text-xs";
            dot.className = "w-2 h-2 rounded-full bg-slate-300";
            text.textContent = "ยังไม่เปิด";
            text.className = "font-semibold text-slate-600";
        }
        externalSubjectWin = null;
    });

    // 3. ขอสิทธิ์และดักจับจอที่ 2 (HDMI) ทีหลัง พอกด Allow ปุ๊บจะย้ายและขยายเต็มจอให้ทันที
    await cacheSecondScreenBounds();
}