/**
 * Individual Eye Calibration Client (Fixed-Size Horizontal Card UI + Dual-Screen Sync + Color Feedback + Step Icons)
 * - ซิงก์สถานะการปรับเทียบตาไปยังหน้าจออาสาสมัคร (externalSubjectWin) แบบเรียลไทม์
 * - เปลี่ยนสีพื้นหลังอัตโนมัติ:
 *     • สีเหลือง (Amber) = กำลังวัด / เตรียมตัว
 *     • สีเขียว (Emerald) = เสร็จสิ้นขั้นตอน / ผ่าน (PASS)
 *     • สีแดง (Rose) = ขั้นที่ 4 ช่วงหลับตา (Validation - Closed)
 * - เพิ่มไอคอนประกอบคำอธิบายในทุกขั้นตอน (1–4) ทั้งจอผู้วิจัยและจออาสาสมัคร
 */
const EyeCalibrationClient = {
    isOpen: false,
    currentStep: 1,        // 1..4 = ขั้นตอนวัดค่า, 5 = สรุปผล
    completedSteps: {},
    subMode: "IDLE",       // "IDLE" | "PREP" | "MEASURE"
    timerId: null,
    timeLeft: 0,
    valPhase: "OPEN",      // "OPEN" | "CLOSED"
    needsRecalibration: false,
    onCompleteCallback: null,
    isRetryingSingleStep: false,

    // สีพื้นหลังของสเตตปัจจุบัน: "IDLE" | "MEASURING" | "DONE" | "CLOSED_RED" | "FAIL"
    visualState: "IDLE",

    calZoomFactor: 2.3,
    smoothX: 0.5,
    smoothY: 0.45,

    graphStarted: false,
    earHistory: [],
    maxHistoryLen: 90,

    _dom: {},
    _lastFaceState: null,
    _lastWarnMsg: null,

    wrongStateFrames: 0,
    lastOpenMedianL: 0.30,
    lastOpenMedianR: 0.30,

    samples: {
        align: [],
        open: [],
        closed: [],
        valOpen: [],
        valClosed: []
    },
    result: null,

    STEP_META: {
        1: {
            short: "จัดตำแหน่ง",
            title: "1. ตรวจสอบกล้องและตำแหน่ง",
            subtitle: "",
            desc: "มองตรงไปที่กล้อง ปรับระยะห่างให้ใบหน้าและดวงตาทั้งสองข้างอยู่ในกรอบชัดเจน (5 วินาที)",
            measureSec: 5,
            btnLabel: "เริ่มขั้นที่ 1",
            iconType: "camera"
        },
        2: {
            short: "ลืมตา",
            title: "2. วัดค่าตาเปิด",
            subtitle: "",
            desc: "ลืมตาปกติและมองตรงไปที่กล้องค้างไว้ (10 วินาที)",
            measureSec: 10,
            btnLabel: "เริ่มขั้นที่ 2",
            iconType: "eye-open"
        },
        3: {
            short: "หลับตา",
            title: "3. วัดค่าตาปิด",
            subtitle: "",
            desc: "หลับตาให้สนิทค้างไว้ (5 วินาที)",
            measureSec: 5,
            btnLabel: "เริ่มขั้นที่ 3",
            iconType: "eye-closed"
        },
        4: {
            short: "ทดสอบ",
            title: "4. ทดสอบความแม่นยำ",
            subtitle: "",
            desc: "ทดสอบลืมตา 5 วินาที และหลับตา 5 วินาทีตามคำแนะนำบนหน้าจอ",
            measureSec: 10,
            btnLabel: "เริ่มขั้นที่ 4",
            iconType: "shield-check"
        },
        5: {
            short: "สรุปผล"
        }
    },

    getStepIconSVG(iconType, size = 28, colorClass = "text-[#087f8c]") {
        const icons = {
            "camera": `
                <svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="${colorClass}">
                    <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"></path>
                    <circle cx="12" cy="13" r="4"></circle>
                </svg>`,
            "eye-open": `
                <svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="${colorClass}">
                    <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path>
                    <circle cx="12" cy="12" r="3"></circle>
                </svg>`,
            "eye-closed": `
                <svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="${colorClass}">
                    <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"></path>
                    <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"></path>
                    <line x1="1" y1="1" x2="23" y2="23"></line>
                </svg>`,
            "shield-check": `
                <svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="${colorClass}">
                    <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path>
                    <polyline points="9 12 11 14 15 10"></polyline>
                </svg>`
        };
        return icons[iconType] || icons["camera"];
    },

    getCheckBadgeSVG(sizeClass = "w-7 h-7 rounded-[9px]", iconSize = 15, strokeWidth = 3.2) {
        const dark = this.isDarkMode();
        const badgeTheme = dark
            ? "bg-emerald-950/70 border border-emerald-700/60 text-emerald-400"
            : "bg-[#ecfdf5] border border-[#d1fae5] text-[#059669] shadow-[0_2px_8px_rgba(16,185,129,0.12)]";
        return `
            <span class="${sizeClass} ${badgeTheme} inline-flex items-center justify-center shrink-0">
                <svg width="${iconSize}" height="${iconSize}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round">
                    <polyline points="20 6 9 17 4 12"></polyline>
                </svg>
            </span>
        `;
    },

    isDarkMode() {
        return document.documentElement.classList.contains("dark") ||
            localStorage.getItem("ssvep_theme") === "dark";
    },

    getThemeClasses() {
        const dark = this.isDarkMode();
        if (dark) {
            return {
                backdrop: "bg-black/80",
                card: "bg-[#222c3b] text-zinc-100 border-zinc-800 shadow-[0_32px_80px_-20px_rgba(0,0,0,0.85)]",
                headerBorder: "border-zinc-800/80",
                headerTitle: "text-white",
                stepText: "text-zinc-300",
                closeBtn: "text-zinc-400 hover:text-white hover:bg-zinc-800",
                camPaneBg: "bg-[#1a2230] border-zinc-800/80",
                camWrap: "bg-[#1d2a36] border-zinc-800",
                guideBorder: "border-teal-400/80 shadow-[0_0_0_9999px_rgba(0,0,0,0.28)]",
                statusChip: "bg-zinc-950/85 border-zinc-700/70",
                title: "text-white",
                subtitle: "text-teal-400",
                desc: "text-zinc-300",
                statCard: "bg-zinc-900/90 border-zinc-800",
                statLabel: "text-zinc-400",
                statVal: "text-zinc-100",
                earCard: "bg-zinc-900/90 border-zinc-800",
                earLabel: "text-zinc-400",
                earVal: "text-white",
                footerBorder: "border-zinc-800/80",
                resetBtn: "bg-zinc-900 hover:bg-zinc-800 border-zinc-700 text-zinc-200",
                defaultBtn: "bg-zinc-800 hover:bg-zinc-700 border-zinc-600 text-zinc-100",
                primaryBtn: "bg-teal-500 hover:bg-teal-400 text-zinc-950 shadow-lg shadow-teal-500/20",
                stepDotIdle: "bg-zinc-800 text-zinc-400 border border-zinc-700",
                stepDotActive: "bg-teal-500 text-zinc-950",
                stepLabelIdle: "text-zinc-500",
                stepLabelActive: "text-white",
                stepLabelDone: "text-emerald-400",
                heroPass: "bg-emerald-950/45 border-emerald-700/60",
                heroPassLabel: "text-emerald-300",
                heroPassVal: "text-emerald-400",
                heroFail: "bg-rose-950/45 border-rose-700/60",
                heroFailLabel: "text-rose-300",
                heroFailVal: "text-rose-400",
                passBanner: "bg-emerald-950/60 border-emerald-700/70 text-emerald-300",
                failBanner: "bg-rose-950/60 border-rose-700/70 text-rose-300",
                saveBtn: "bg-emerald-500 hover:bg-emerald-400 text-zinc-950",
                fallbackBtn: "bg-zinc-700 hover:bg-zinc-600 text-white"
            };
        }
        return {
            backdrop: "bg-slate-900/55",
            card: "bg-white text-slate-900 border-slate-200 shadow-[0_28px_70px_-18px_rgba(15,23,42,0.28)]",
            headerBorder: "border-slate-200/80",
            headerTitle: "text-slate-900",
            stepText: "text-slate-600",
            closeBtn: "text-slate-500 hover:text-slate-900 hover:bg-slate-100",
            camPaneBg: "bg-slate-50/90 border-slate-200/80",
            camWrap: "bg-slate-900 border-slate-200",
            guideBorder: "border-teal-300/90 shadow-[0_0_0_9999px_rgba(15,23,42,0.22)]",
            statusChip: "bg-slate-900/85 border-white/15",
            title: "text-slate-900",
            subtitle: "text-[#087f8c]",
            desc: "text-slate-600",
            statCard: "bg-slate-50 border-slate-200",
            statLabel: "text-slate-500",
            statVal: "text-slate-800",
            earCard: "bg-white border-slate-200",
            earLabel: "text-slate-500",
            earVal: "text-[#0f172a]",
            footerBorder: "border-slate-200/80",
            resetBtn: "bg-white hover:bg-slate-50 border-slate-300 text-slate-700",
            defaultBtn: "bg-slate-100 hover:bg-slate-200 border-slate-300 text-slate-800",
            primaryBtn: "bg-[#087f8c] hover:bg-[#076875] text-white shadow-lg shadow-[#087f8c]/25",
            stepDotIdle: "bg-slate-100 text-slate-500 border border-slate-200",
            stepDotActive: "bg-slate-900 text-white",
            stepLabelIdle: "text-slate-400",
            stepLabelActive: "text-slate-900",
            stepLabelDone: "text-[#059669]",
            heroPass: "bg-[#f0fdf4] border-[#bbf7d0]",
            heroPassLabel: "text-[#166534]",
            heroPassVal: "text-[#059669]",
            heroFail: "bg-rose-50 border-rose-200",
            heroFailLabel: "text-rose-700",
            heroFailVal: "text-rose-600",
            passBanner: "bg-emerald-50 border-emerald-200 text-emerald-700",
            failBanner: "bg-rose-50 border-rose-200 text-rose-700",
            saveBtn: "bg-[#059669] hover:bg-[#047857] text-white",
            fallbackBtn: "bg-slate-800 hover:bg-slate-700 text-white"
        };
    },

    // =========================================================================
    // ระบบเปลี่ยนสีพื้นหลัง (เหลือง = วัด / เขียว = ผ่าน / แดง = ขั้น 4 หลับตา)
    // =========================================================================
    fillPct: 0,
    _lastSyncedHTML: "",
    _lastSubGraphSyncAt: 0,
    _lastGraphDrawAt: 0,
    _lastTextSyncAt: 0,

    applyVisualState(stateKey, progressPct = null) {
        this.visualState = stateKey;
        if (progressPct !== null) {
            this.fillPct = Math.max(0, Math.min(100, progressPct));
        }

        const pane = document.getElementById("cal-right-content-area");
        if (pane) {
            const oldWave = pane.querySelector("#cal-bg-water-fill");
            if (oldWave) oldWave.remove();
            pane.classList.remove(
                "bg-amber-100/80", "bg-amber-900/40",
                "bg-emerald-100/80", "bg-emerald-900/40",
                "bg-rose-100/90", "bg-rose-900/50"
            );
            pane.classList.add("bg-transparent");
        }

        const modal = document.getElementById("eye-calibration-modal");
        if (modal) {
            const oldBackdropFill = modal.querySelector("#cal-backdrop-water-fill");
            if (oldBackdropFill) oldBackdropFill.remove();
        }

        this.syncToSubjectScreen();
    },

    // =========================================================================
    // Dual-Screen Sync: ส่งหน้าปรับเทียบตาไปแสดงบนจออาสาสมัคร (externalSubjectWin)
    // =========================================================================
    getSubjectWin() {
        if (typeof isDualScreenActive === "function" && isDualScreenActive() && typeof externalSubjectWin !== "undefined" && externalSubjectWin && !externalSubjectWin.closed) {
            return externalSubjectWin;
        }
        return null;
    },

    syncToSubjectScreen(custom = {}) {
        const win = this.getSubjectWin();
        if (!win || !win.document) return;
        const doc = win.document;

        let overlay = doc.getElementById("subject-eye-cal-overlay");
        if (!this.isOpen) {
            if (overlay) overlay.remove();
            this._lastSyncedHTML = "";
            return;
        }

        if (!doc.getElementById("subject-cal-synced-styles")) {
            const style = doc.createElement("style");
            style.id = "subject-cal-synced-styles";
            style.textContent = `
                #subject-eye-cal-overlay {
                    position: fixed;
                    inset: 0;
                    z-index: 2147482000;
                    display: flex;
                    align-items: center;
                    justify-content: center;
                    background: #eef4f6;
                    padding: 20px;
                    box-sizing: border-box;
                    overflow: hidden;
                    font-family: 'Noto Sans Thai', sans-serif;
                    transition: background 0.35s ease;
                }
                html.dark #subject-eye-cal-overlay {
                    background: #0f172a;
                }
                #subject-backdrop-water-fill {
                    position: fixed;
                    left: 0;
                    right: 0;
                    bottom: 0;
                    height: 0%;
                    z-index: 0;
                    pointer-events: none;
                    transition: height 0.9s cubic-bezier(0.22, 1, 0.36, 1), background 0.45s ease, opacity 0.35s ease;
                }
                #subject-cal-card {
                    position: relative;
                    z-index: 2;
                    width: min(980px, 94vw);
                    max-height: 92vh;
                    background: #ffffff;
                    border: 1px solid rgba(226, 234, 240, 0.95);
                    border-radius: 26px;
                    box-shadow: 0 24px 60px rgba(15, 23, 42, 0.12);
                    overflow: hidden;
                    display: flex;
                    flex-direction: column;
                    animation: sub-cal-card-rise 0.55s cubic-bezier(0.22, 1, 0.36, 1) both;
                }
                html.dark #subject-cal-card {
                    background: #222c3b;
                    border-color: rgba(51, 65, 85, 0.9);
                    box-shadow: 0 28px 80px rgba(0, 0, 0, 0.55);
                }
                #subject-cal-header {
                    display: flex;
                    align-items: center;
                    justify-content: space-between;
                    padding: 15px 24px;
                    border-bottom: 1px solid #edf1f4;
                    background: linear-gradient(110deg, rgba(20, 184, 166, 0.07), rgba(99, 102, 241, 0.05), transparent 72%);
                }
                html.dark #subject-cal-header {
                    border-bottom-color: rgba(51, 65, 85, 0.8);
                }
                #subject-cal-body {
                    display: grid;
                    grid-template-columns: minmax(300px, 42%) 1fr;
                    min-height: 500px;
                }
                @media (max-width: 760px) {
                    #subject-cal-body {
                        grid-template-columns: 1fr;
                        overflow-y: auto;
                    }
                }
                #subject-cal-left {
                    padding: 20px;
                    display: flex;
                    flex-direction: column;
                    gap: 14px;
                    background: rgba(248, 250, 252, 0.9);
                    border-right: 1px solid #edf1f4;
                }
                html.dark #subject-cal-left {
                    background: rgba(26, 34, 48, 0.85);
                    border-right-color: rgba(51, 65, 85, 0.8);
                }
                #subject-cal-right {
                    display: flex;
                    flex-direction: column;
                }
                .sub-cam-wrap {
                    position: relative;
                    width: 100%;
                    aspect-ratio: 4 / 3;
                    border-radius: 16px;
                    overflow: hidden;
                    background: #0f172a;
                    border: 1px solid #e2e8f0;
                }
                html.dark .sub-cam-wrap {
                    border-color: #334155;
                }
                #sub-cal-modal-canvas {
                    width: 100%;
                    height: 100%;
                    display: block;
                    object-fit: cover;
                }
                .sub-cam-guide {
                    position: absolute;
                    left: 22%;
                    right: 22%;
                    top: 12%;
                    bottom: 12%;
                    border-radius: 40%;
                    border: 2px dashed rgba(94, 234, 212, 0.9);
                    box-shadow: 0 0 0 9999px rgba(15, 23, 42, 0.22);
                    pointer-events: none;
                }
                .sub-cam-status {
                    position: absolute;
                    left: 10px;
                    bottom: 10px;
                    display: inline-flex;
                    align-items: center;
                    gap: 6px;
                    padding: 3px 10px;
                    border-radius: 999px;
                    background: rgba(15, 23, 42, 0.82);
                    border: 1px solid rgba(255, 255, 255, 0.16);
                    font-size: 11px;
                    font-weight: 700;
                }
                #subject-cal-stepper {
                    display: flex;
                    align-items: center;
                    justify-content: space-between;
                    gap: 8px;
                    padding: 16px 24px;
                    border-bottom: 1px solid #edf1f4;
                    overflow-x: auto;
                    white-space: nowrap;
                }
                html.dark #subject-cal-stepper {
                    border-bottom-color: rgba(51, 65, 85, 0.7);
                }
                .sub-step-item {
                    display: inline-flex;
                    align-items: center;
                    gap: 6px;
                    font-size: 12px;
                    font-weight: 600;
                    color: #94a3b8;
                }
                .sub-step-badge {
                    width: 22px;
                    height: 22px;
                    border-radius: 7px;
                    display: inline-flex;
                    align-items: center;
                    justify-content: center;
                    font-size: 11px;
                    font-weight: 700;
                    background: #f1f5f9;
                    color: #64748b;
                    border: 1px solid #e2e8f0;
                }
                html.dark .sub-step-badge {
                    background: #1e293b;
                    color: #94a3b8;
                    border-color: #334155;
                }
                .sub-step-item.active {
                    color: #0f172a;
                    font-weight: 700;
                }
                html.dark .sub-step-item.active {
                    color: #f8fafc;
                }
                .sub-step-item.active .sub-step-badge {
                    background: #0f172a;
                    color: #ffffff;
                    border-color: #0f172a;
                }
                html.dark .sub-step-item.active .sub-step-badge {
                    background: #14b8a6;
                    color: #042f2e;
                    border-color: #14b8a6;
                }
                .sub-step-item.done {
                    color: #059669;
                    font-weight: 700;
                }
                html.dark .sub-step-item.done {
                    color: #34d399;
                }
                .sub-step-item.done .sub-step-badge {
                    background: #ecfdf5;
                    color: #059669;
                    border-color: #a7f3d0;
                }
                html.dark .sub-step-item.done .sub-step-badge {
                    background: rgba(6, 78, 59, 0.7);
                    color: #34d399;
                    border-color: rgba(16, 185, 129, 0.45);
                }
                .sub-ear-card {
                    background: #ffffff;
                    border: 1px solid #e2e8f0;
                    border-radius: 14px;
                    padding: 10px 14px;
                    text-align: left;
                }
                html.dark .sub-ear-card {
                    background: rgba(15, 23, 42, 0.65);
                    border-color: rgba(51, 65, 85, 0.85);
                }
                #subject-cal-icon-box {
                    width: 76px;
                    height: 76px;
                    margin: 0 auto 18px;
                    border-radius: 22px;
                    background: linear-gradient(140deg, rgba(20,184,166,.16), rgba(59,130,246,.10));
                    border: 1.5px solid rgba(45,212,191,.35);
                    display: flex;
                    align-items: center;
                    justify-content: center;
                    color: #0d9488;
                    box-shadow: 0 10px 24px rgba(13,148,136,.12);
                    animation: sub-cal-icon-float 3.2s ease-in-out infinite;
                }
                html.dark #subject-cal-icon-box {
                    background: rgba(20, 184, 166, 0.14);
                    border-color: rgba(45, 212, 191, 0.35);
                    color: #2dd4bf;
                }
                #subject-cal-countdown {
                    margin-top: 18px;
                    font-size: 48px;
                    font-weight: 800;
                    color: #0f766e;
                    font-family: 'JetBrains Mono', monospace;
                    min-height: 58px;
                    line-height: 1.1;
                    display: inline-block;
                    transition: color 0.25s ease, transform 0.25s ease;
                }
                html.dark #subject-cal-countdown {
                    color: #2dd4bf;
                }
                @keyframes sub-cal-card-rise {
                    from { opacity: 0; transform: translateY(24px) scale(0.985); }
                    to   { opacity: 1; transform: translateY(0) scale(1); }
                }
                @keyframes sub-cal-icon-float {
                    0%, 100% { transform: translateY(0); }
                    50%      { transform: translateY(-5px); }
                }
            `;
            doc.head.appendChild(style);
        }

        doc.documentElement.classList.toggle("dark", this.isDarkMode());

        if (!overlay) {
            overlay = doc.createElement("div");
            overlay.id = "subject-eye-cal-overlay";
            overlay.innerHTML = `
                <div id="subject-backdrop-water-fill"></div>
                <div id="subject-cal-card">
                    <div id="subject-cal-header">
                        <div style="display:flex;align-items:center;gap:10px;">
                            <span style="width:10px;height:10px;border-radius:50%;background:#0d9488;display:inline-block;"></span>
                            <span style="font-size:16px;font-weight:700;" id="subject-cal-brand">Eye Calibration</span>
                        </div>
                        <span id="subject-cal-step-badge" style="font-size:12px;font-weight:700;padding:4px 12px;border-radius:999px;font-family:'JetBrains Mono',monospace;">
                            Step 1/5
                        </span>
                    </div>

                    <div id="subject-cal-body">
                        <div id="subject-cal-left">
                            <div class="sub-cam-wrap">
                                <canvas id="sub-cal-modal-canvas" width="420" height="315"></canvas>
                                <div class="sub-cam-guide"></div>
                                <div class="sub-cam-status">
                                    <span id="sub-cal-face-dot" style="width:8px;height:8px;border-radius:50%;background:#34d399;display:inline-block;"></span>
                                    <span id="sub-cal-face-label" style="color:#6ee7b7;">Searching...</span>
                                </div>
                            </div>

                            <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
                                <div class="sub-ear-card">
                                    <div style="font-size:11px;font-weight:600;color:#64748b;">Left EAR</div>
                                    <div id="sub-val-left-ear" style="font-family:'JetBrains Mono',monospace;font-size:19px;font-weight:700;margin-top:2px;">—</div>
                                </div>
                                <div class="sub-ear-card">
                                    <div style="font-size:11px;font-weight:600;color:#64748b;">Right EAR</div>
                                    <div id="sub-val-right-ear" style="font-family:'JetBrains Mono',monospace;font-size:19px;font-weight:700;margin-top:2px;">—</div>
                                </div>
                            </div>

                            <div class="sub-ear-card" style="flex:1;display:flex;flex-direction:column;justify-content:space-between;">
                                <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;">
                                    <span style="font-size:12px;font-weight:700;" id="sub-lbl-graph">EAR Real-time Graph</span>
                                    <div style="display:flex;align-items:center;gap:8px;font-family:'JetBrains Mono',monospace;font-size:10px;font-weight:700;">
                                        <span style="color:#087f8c;">● L</span>
                                        <span style="color:#f59e0b;">● R</span>
                                        <span style="color:#f43f5e;">-- Th</span>
                                    </div>
                                </div>
                                <canvas id="sub-cal-ear-graph" width="340" height="110" style="width:100%;height:110px;border-radius:8px;display:block;"></canvas>
                            </div>
                        </div>

                        <div id="subject-cal-right">
                            <div id="subject-cal-stepper">
                                <div class="sub-step-item" id="sub-step-1"><span class="sub-step-badge">1</span><span>จัดตำแหน่ง</span></div>
                                <div class="sub-step-item" id="sub-step-2"><span class="sub-step-badge">2</span><span>ลืมตา</span></div>
                                <div class="sub-step-item" id="sub-step-3"><span class="sub-step-badge">3</span><span>หลับตา</span></div>
                                <div class="sub-step-item" id="sub-step-4"><span class="sub-step-badge">4</span><span>ทดสอบ</span></div>
                                <div class="sub-step-item" id="sub-step-5"><span class="sub-step-badge">5</span><span>สรุปผล</span></div>
                            </div>

                            <div style="flex:1;padding:32px 28px;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;">
                                <div id="subject-cal-icon-box"></div>
                                <h2 id="subject-cal-title" style="font-size:24px;font-weight:700;margin:0 0 6px;line-height:1.3;"></h2>
                                <div id="subject-cal-subtitle" style="font-size:15px;font-weight:600;margin-bottom:12px;"></div>
                                <p id="subject-cal-desc" style="font-size:15px;margin:0 auto;max-width:400px;line-height:1.6;"></p>
                                <div id="subject-cal-countdown"></div>
                                <div id="subject-cal-warning" style="display:none;margin-top:12px;font-size:13px;font-weight:700;color:#e11d48;background:#fff1f2;border:1px solid #fecdd3;padding:6px 14px;border-radius:999px;"></div>
                            </div>
                        </div>
                    </div>
                </div>
            `;
            doc.body.appendChild(overlay);
        }

        const dark = this.isDarkMode();
        const step = Math.min(5, this.currentStep);
        const meta = this.STEP_META[step] || {};

        const brandEl = doc.getElementById("subject-cal-brand");
        const stepBadge = doc.getElementById("subject-cal-step-badge");
        const iconBox = doc.getElementById("subject-cal-icon-box");
        const titleEl = doc.getElementById("subject-cal-title");
        const subEl = doc.getElementById("subject-cal-subtitle");
        const descEl = doc.getElementById("subject-cal-desc");
        const countEl = doc.getElementById("subject-cal-countdown");
        const warnEl = doc.getElementById("subject-cal-warning");
        const waterFill = doc.getElementById("subject-backdrop-water-fill");
        const faceDot = doc.getElementById("sub-cal-face-dot");
        const faceLabel = doc.getElementById("sub-cal-face-label");

        if (faceDot && faceLabel && this._dom.faceLabel) {
            const detected = Boolean(this._lastFaceState);
            faceDot.style.background = detected ? "#34d399" : "#fb7185";
            faceLabel.style.color = detected ? "#6ee7b7" : "#fda4af";
            const txt = this._dom.faceLabel.textContent;
            if (faceLabel.textContent !== txt) faceLabel.textContent = txt;
        }

        for (let s = 1; s <= 5; s++) {
            const el = doc.getElementById(`sub-step-${s}`);
            if (!el) continue;
            const badge = el.querySelector(".sub-step-badge");
            const isDone = Boolean(this.completedSteps[s]) || (s < step);
            el.classList.remove("active", "done");
            if (isDone && s !== step) {
                el.classList.add("done");
                if (badge) badge.textContent = "✓";
            } else if (s === step) {
                el.classList.add("active");
                if (badge) badge.textContent = String(s);
            } else {
                if (badge) badge.textContent = String(s);
            }
        }

        const leftValEl = doc.getElementById("sub-val-left-ear");
        const rightValEl = doc.getElementById("sub-val-right-ear");
        const graphLblEl = doc.getElementById("sub-lbl-graph");
        const mainLeftText = this._dom.leftEar ? this._dom.leftEar.textContent : "—";
        const mainRightText = this._dom.rightEar ? this._dom.rightEar.textContent : "—";
        if (leftValEl) {
            if (leftValEl.textContent !== mainLeftText) leftValEl.textContent = mainLeftText;
            leftValEl.style.color = dark ? "#f8fafc" : "#0f172a";
        }
        if (rightValEl) {
            if (rightValEl.textContent !== mainRightText) rightValEl.textContent = mainRightText;
            rightValEl.style.color = dark ? "#f8fafc" : "#0f172a";
        }
        if (graphLblEl) graphLblEl.style.color = dark ? "#e2e8f0" : "#475569";

        if (brandEl) brandEl.style.color = dark ? "#f8fafc" : "#0f172a";
        if (stepBadge) {
            const stepText = `Step ${step}/5`;
            if (stepBadge.textContent !== stepText) stepBadge.textContent = stepText;
            stepBadge.style.background = dark ? "#1e293b" : "#f1f5f9";
            stepBadge.style.color = dark ? "#cbd5e1" : "#475569";
        }

        let titleText = meta.title || "Eye Calibration";
        let subText = meta.subtitle || "";
        let descText = meta.desc || "";
        let iconType = meta.iconType || "camera";
        let countText = "";
        let countColor = dark ? "#2dd4bf" : "#0f766e";

        if (step === 4 && this.subMode === "MEASURE") {
            if (this.valPhase === "OPEN") {
                titleText = "ทดสอบ: ลืมตาปกติ";
                subText = "";
                descText = "ลืมตามองตรงไปที่กล้อง 5 วินาที";
                iconType = "eye-open";
                countColor = dark ? "#fcd34d" : "#b45309";
            } else {
                titleText = "ทดสอบ: หลับตาสนิท";
                subText = "";
                descText = "หลับตาให้สนิทค้างไว้ 5 วินาที";
                iconType = "eye-closed";
                countColor = dark ? "#fda4af" : "#e11d48";
            }
        } else if (step === 5 && this.result) {
            const isPass = this.result.calibration_status === "PASS";
            titleText = isPass ? "ปรับเทียบสำเร็จ" : "ไม่ผ่านเกณฑ์";
            subText = isPass
                ? `Threshold L: ${this.result.left_ear_threshold.toFixed(3)} / R: ${this.result.right_ear_threshold.toFixed(3)}`
                : "ไม่ผ่านเกณฑ์คุณภาพ";
            descText = isPass
                ? "บันทึกค่าเกณฑ์ส่วนบุคคลเรียบร้อยแล้ว"
                : (this.result.fail_reasons && this.result.fail_reasons.length > 0)
                    ? `สาเหตุ: ${this.result.fail_reasons.join(" • ")}`
                    : "";
            iconType = "shield-check";
            countColor = isPass ? (dark ? "#6ee7b7" : "#059669") : (dark ? "#fda4af" : "#e11d48");
        }

        if (this.subMode === "PREP") {
            countText = `เริ่มใน ${this.timeLeft} วินาที`;
            countColor = dark ? "#fbbf24" : "#d97706";
        } else if (this.subMode === "MEASURE") {
            countText = `${this.timeLeft} s`;
        }

        if (titleEl) {
            if (titleEl.textContent !== titleText) titleEl.textContent = titleText;
            titleEl.style.color = dark ? "#f8fafc" : "#0f172a";
        }
        if (subEl) {
            if (subEl.textContent !== subText) subEl.textContent = subText;
            subEl.style.color = (step === 4 && this.valPhase === "CLOSED")
                ? (dark ? "#fda4af" : "#e11d48")
                : (dark ? "#2dd4bf" : "#0d9488");
        }
        if (descEl) {
            if (descEl.textContent !== descText) descEl.textContent = descText;
            descEl.style.color = dark ? "#cbd5e1" : "#475569";
        }
        if (countEl) {
            if (countEl.textContent !== countText) countEl.textContent = countText;
            countEl.style.color = countColor;
            countEl.style.fontSize = this.subMode === "PREP" ? "28px" : "48px";
        }
        if (iconBox) {
            const nextIconKey = `${iconType}-${step === 4 && this.valPhase === "CLOSED" ? "red" : "teal"}`;
            if (iconBox.dataset.iconKey !== nextIconKey) {
                iconBox.dataset.iconKey = nextIconKey;
                iconBox.innerHTML = this.getStepIconSVG(iconType, 36, step === 4 && this.valPhase === "CLOSED" ? "text-rose-500" : "text-[#0d9488] dark:text-teal-400");
            }
        }
        if (warnEl) {
            const msg = this._lastWarnMsg || "";
            if (msg) {
                warnEl.textContent = msg;
                warnEl.style.display = "inline-block";
            } else {
                warnEl.style.display = "none";
            }
        }



        if (waterFill) {
            const gradientMap = {
                "IDLE": "none",
                "MEASURING": "linear-gradient(to top, rgba(245, 158, 11, 0.42) 0%, rgba(251, 191, 36, 0.24) 60%, rgba(254, 243, 199, 0.08) 100%)",
                "DONE": "linear-gradient(to top, rgba(16, 185, 129, 0.42) 0%, rgba(167, 243, 208, 0.26) 60%, rgba(220, 252, 231, 0.08) 100%)",
                "CLOSED_RED": "linear-gradient(to top, rgba(244, 63, 94, 0.38) 0%, rgba(254, 202, 202, 0.24) 60%, rgba(254, 226, 226, 0.08) 100%)",
                "FAIL": "linear-gradient(to top, rgba(244, 63, 94, 0.42) 0%, rgba(254, 205, 211, 0.26) 60%, rgba(255, 228, 230, 0.08) 100%)"
            };
            const st = custom.visualState || this.visualState || "IDLE";
            const pct = st === "IDLE" ? 0 : Math.max(0, Math.min(100, custom.fillPct !== undefined ? custom.fillPct : this.fillPct));
            waterFill.style.background = gradientMap[st] || "none";
            waterFill.style.height = `${pct}%`;
            waterFill.style.opacity = st === "IDLE" ? "0" : "1";
        }
    },

    renderSubjectCamera(doc) {
        const srcCanvas = this._dom.canvas;
        const dstCanvas = doc.getElementById("sub-cal-modal-canvas");
        if (!srcCanvas || !dstCanvas) return;
        const ctx = dstCanvas.getContext("2d", { alpha: false });
        if (!ctx) return;
        ctx.imageSmoothingEnabled = false;
        try {
            ctx.drawImage(srcCanvas, 0, 0, dstCanvas.width, dstCanvas.height);
        } catch (e) { }
    },

    renderSubjectEarGraph(doc) {
        const canvas = doc.getElementById("sub-cal-ear-graph");
        if (!canvas) return;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;

        const w = canvas.width;
        const h = canvas.height;
        const dark = this.isDarkMode();

        ctx.clearRect(0, 0, w, h);
        ctx.fillStyle = dark ? "#1f2836" : "#f8fafc";
        ctx.fillRect(0, 0, w, h);

        const minY = 0.0;
        const maxY = 0.45;
        const mapY = (val) => h - Math.max(0, Math.min(1, (val - minY) / (maxY - minY))) * h;

        ctx.strokeStyle = dark ? "rgba(255,255,255,0.06)" : "rgba(15,23,42,0.06)";
        ctx.lineWidth = 1;
        [0.1, 0.2, 0.3, 0.4].forEach(v => {
            const y = mapY(v);
            ctx.beginPath();
            ctx.moveTo(0, y);
            ctx.lineTo(w, y);
            ctx.stroke();
        });

        const activeTh = this.result?.avg_ear_threshold ?? 0.20;
        const thY = mapY(activeTh);
        ctx.save();
        ctx.setLineDash([6, 4]);
        ctx.strokeStyle = "#f43f5e";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(0, thY);
        ctx.lineTo(w, thY);
        ctx.stroke();
        ctx.restore();

        if (!this.graphStarted || this.earHistory.length < 2) return;
        const stepX = w / (this.maxHistoryLen - 1);

        ctx.strokeStyle = dark ? "#2dd4bf" : "#087f8c";
        ctx.lineWidth = 2.2;
        ctx.beginPath();
        this.earHistory.forEach((pt, idx) => {
            const x = idx * stepX;
            const y = mapY(pt.l);
            if (idx === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
        });
        ctx.stroke();

        ctx.strokeStyle = "#f59e0b";
        ctx.lineWidth = 2.2;
        ctx.beginPath();
        this.earHistory.forEach((pt, idx) => {
            const x = idx * stepX;
            const y = mapY(pt.r);
            if (idx === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
        });
        ctx.stroke();
    },

    removeSubjectOverlay() {
        this._lastSyncedHTML = "";
        const win = this.getSubjectWin();
        if (win && win.document) {
            const ov = win.document.getElementById("subject-eye-cal-overlay");
            if (ov) ov.remove();
        }
    },

    ensureHorizontalModalDOM() {
        let modal = document.getElementById("eye-calibration-modal");
        if (!modal) {
            modal = document.createElement("div");
            modal.id = "eye-calibration-modal";
            document.body.appendChild(modal);
        }

        const t = this.getThemeClasses();

        modal.className = `fixed inset-0 z-[100] ${t.backdrop} flex items-center justify-center p-4 transition-colors`;
        modal.innerHTML = `
            <div class="w-[92vw] max-w-[960px] max-h-[92vh] rounded-[24px] border overflow-hidden flex flex-col font-sans transition-colors ${t.card}">
                <!-- Header -->
                <div class="h-[58px] shrink-0 px-6 flex items-center justify-between border-b ${t.headerBorder}">
                    <div class="flex items-center gap-2.5">
                        <span class="w-2.5 h-2.5 rounded-full bg-[#087f8c] dark:bg-teal-400"></span>
                        <span class="text-base font-bold tracking-tight ${t.headerTitle}">Eye Calibration</span>
                    </div>
                    <div class="flex items-center gap-2.5">
                        <span id="cal-step-counter" class="text-xs font-mono font-bold px-3 py-1 rounded-full ${t.statCard} ${t.stepText} border">Step 1/5</span>
                        <button type="button" onclick="EyeCalibrationClient.closeModal()"
                            class="w-8 h-8 flex items-center justify-center rounded-lg text-sm font-bold transition-all cursor-pointer ${t.closeBtn}">✕</button>
                    </div>
                </div>

                <!-- Main Horizontal Split Body -->
                <div class="flex-1 min-h-[500px] grid grid-cols-1 md:grid-cols-12 overflow-y-auto md:overflow-hidden">
                    <!-- Left Pane -->
                    <div class="md:col-span-5 p-5 flex flex-col justify-between gap-4 border-b md:border-b-0 md:border-r ${t.camPaneBg}">
                        <div class="relative w-full aspect-[4/3] rounded-2xl overflow-hidden border ${t.camWrap}">
                            <canvas id="cal-modal-canvas" width="420" height="315" class="w-full h-full object-cover block"></canvas>

                            <div class="pointer-events-none absolute inset-x-[22%] inset-y-[12%] rounded-[40%] border-2 border-dashed ${t.guideBorder}"></div>

                            <div id="cal-state-warning"
                                class="hidden absolute top-2.5 left-1/2 -translate-x-1/2 px-3.5 py-1 rounded-full bg-rose-600/95 text-white text-xs font-bold shadow-lg whitespace-nowrap">
                                กรุณาทำตามคำแนะนำ
                            </div>

                            <div id="cal-face-status-text"
                                class="absolute bottom-2.5 left-2.5 flex items-center gap-1.5 px-2.5 py-0.5 rounded-full border text-[11px] font-semibold ${t.statusChip}">
                                <span id="cal-face-dot" class="w-2 h-2 rounded-full bg-emerald-400"></span>
                                <span id="cal-face-label" class="text-emerald-300">Searching...</span>
                            </div>
                        </div>

                        <div class="shrink-0 grid grid-cols-2 gap-3">
                            <div class="px-4 py-3 rounded-xl border ${t.earCard}">
                                <div class="text-xs font-semibold ${t.earLabel}">Left EAR</div>
                                <div id="cal-left-ear-val" class="font-mono text-xl font-bold tabular-nums leading-tight mt-0.5 ${t.earVal}">—</div>
                            </div>
                            <div class="px-4 py-3 rounded-xl border ${t.earCard}">
                                <div class="text-xs font-semibold ${t.earLabel}">Right EAR</div>
                                <div id="cal-right-ear-val" class="font-mono text-xl font-bold tabular-nums leading-tight mt-0.5 ${t.earVal}">—</div>
                            </div>
                        </div>

                        <div class="shrink-0 flex-1 flex flex-col justify-between rounded-xl border p-3.5 ${t.earCard}">
                            <div class="flex items-center justify-between text-xs font-semibold mb-2 ${t.earLabel}">
                                <span>EAR Real-time Graph</span>
                                <div class="flex items-center gap-2 font-mono text-[10px]">
                                    <span class="text-[#087f8c] dark:text-teal-400">● L</span>
                                    <span class="text-amber-500">● R</span>
                                    <span class="text-rose-500">-- Th</span>
                                </div>
                            </div>
                            <canvas id="cal-ear-graph" width="340" height="115" class="w-full h-[115px] rounded-md block"></canvas>
                        </div>
                    </div>

                    <!-- Right Pane -->
                    <div class="md:col-span-7 flex flex-col justify-between overflow-hidden">
                        <div id="cal-stepper" class="shrink-0 px-6 md:px-8 pt-5 pb-4 flex items-center justify-between gap-2 whitespace-nowrap border-b overflow-x-auto ${t.headerBorder}">
                            <div id="cal-step-item-1" onclick="EyeCalibrationClient.onStepperClick(1)" class="flex items-center gap-1.5 text-xs font-semibold cursor-pointer shrink-0"></div>
                            <div id="cal-step-item-2" onclick="EyeCalibrationClient.onStepperClick(2)" class="flex items-center gap-1.5 text-xs font-semibold cursor-pointer shrink-0"></div>
                            <div id="cal-step-item-3" onclick="EyeCalibrationClient.onStepperClick(3)" class="flex items-center gap-1.5 text-xs font-semibold cursor-pointer shrink-0"></div>
                            <div id="cal-step-item-4" onclick="EyeCalibrationClient.onStepperClick(4)" class="flex items-center gap-1.5 text-xs font-semibold cursor-pointer shrink-0"></div>
                            <div id="cal-step-item-5" class="flex items-center gap-1.5 text-xs font-semibold shrink-0"></div>
                        </div>

                        <!-- Center Dynamic Area -->
                        <div id="cal-right-content-area" class="flex-1 min-h-0 px-6 md:px-8 py-6 flex flex-col justify-center overflow-hidden transition-colors duration-300 bg-transparent">
                            <!-- Active Step Panel (Steps 1..4) -->
                            <div id="cal-active-panel" class="flex flex-col items-center justify-center text-center space-y-3 h-full">
                                <div id="cal-step-big-icon" class="w-16 h-16 rounded-2xl bg-[#edf7f7] dark:bg-zinc-800/80 border border-[#cde6e6] dark:border-zinc-700 flex items-center justify-center mb-1"></div>
                                <h3 id="cal-phase-title" class="text-xl font-bold leading-snug tracking-tight ${t.title}">
                                    1. ตรวจสอบกล้องและตำแหน่ง
                                </h3>
                                <p id="cal-phase-desc" class="text-sm font-medium leading-relaxed max-w-md mx-auto ${t.desc}">
                                    มองตรงไปที่กล้อง ปรับระยะห่างให้ใบหน้าและดวงตาทั้งสองข้างอยู่ในกรอบชัดเจน (5 วินาที)
                                </p>
                                <div id="cal-countdown-box" class="pt-2 hidden">
                                    <span id="cal-countdown" class="font-mono text-4xl font-extrabold tracking-tight tabular-nums ${t.title}">3 s</span>
                                </div>
                            </div>

                            <!-- Summary Panel (Step 5) -->
                            <div id="cal-summary-panel" class="hidden h-full flex flex-col justify-center gap-3.5 text-left">
                                <!-- Icon + Title -->
                                <div class="flex flex-col items-start gap-2">
                                    <div id="cal-hero-icon"></div>
                                    <div>
                                        <h3 id="cal-sum-title" class="text-2xl font-extrabold tracking-tight leading-tight ${t.title}">
                                            Calibration Complete
                                        </h3>
                                        <p id="cal-sum-subtitle" class="text-xs font-bold mt-0.5 ${t.subtitle}">
                                            สรุปผลการปรับเทียบ
                                        </p>
                                    </div>
                                </div>

                                <!-- Big PASS / FAIL Display -->
                                <div class="flex items-baseline gap-2">
                                    <span id="cal-status-big" class="text-4xl font-black tracking-tight leading-none text-emerald-600 dark:text-emerald-400">
                                        PASS
                                    </span>
                                    <span id="cal-status-mark" class="text-xl font-bold text-emerald-600 dark:text-emerald-400">✓</span>
                                </div>

                                <!-- Short Status Description -->
                                <p id="cal-status-desc" class="text-sm font-medium leading-relaxed ${t.desc}">
                                    บันทึกค่าเกณฑ์ส่วนบุคคลเรียบร้อยแล้ว
                                </p>

                                <!-- Clean White Summary Table -->
                                <div class="rounded-2xl border overflow-hidden ${t.statCard}">
                                    <div class="px-4 py-2.5 flex items-center justify-between border-b ${t.headerBorder}">
                                        <span class="text-xs font-semibold ${t.statLabel}">Individual Threshold (L / R)</span>
                                        <span id="res-threshold" class="font-mono text-sm font-extrabold tabular-nums text-emerald-600 dark:text-emerald-400">— / —</span>
                                    </div>
                                    <div class="px-4 py-2.5 flex items-center justify-between border-b ${t.headerBorder}">
                                        <span class="text-xs font-semibold ${t.statLabel}">Open EAR (L / R)</span>
                                        <span id="res-open-ear" class="font-mono text-xs font-bold tabular-nums ${t.statVal}">—</span>
                                    </div>
                                    <div class="px-4 py-2.5 flex items-center justify-between border-b ${t.headerBorder}">
                                        <span class="text-xs font-semibold ${t.statLabel}">Closed EAR (L / R)</span>
                                        <span id="res-closed-ear" class="font-mono text-xs font-bold tabular-nums ${t.statVal}">—</span>
                                    </div>
                                    <div class="px-4 py-2.5 flex items-center justify-between border-b ${t.headerBorder}">
                                        <span class="text-xs font-semibold ${t.statLabel}">Valid Detection / Sep.</span>
                                        <span id="res-valid-sep" class="font-mono text-xs font-bold tabular-nums ${t.statVal}">—</span>
                                    </div>
                                    <div class="px-4 py-2.5 flex items-center justify-between">
                                        <span class="text-xs font-semibold ${t.statLabel}">Val Acc (Open / Closed)</span>
                                        <span id="res-val-acc" class="font-mono text-xs font-bold tabular-nums ${t.statVal}">—</span>
                                    </div>
                                </div>

                                <!-- ปุ่มแก้เฉพาะขั้น (แสดงเฉพาะตอน FAIL) -->
                                <div id="cal-retry-steps-bar" class="hidden flex-wrap items-center gap-1.5 pt-0.5"></div>
                            </div>
                        </div>

                        <!-- Footer Buttons -->
                        <div class="shrink-0 px-6 md:px-8 py-4 flex items-center gap-3 border-t ${t.footerBorder}">
                            <button type="button" onclick="EyeCalibrationClient.resetUI()"
                                class="px-4 py-2.5 rounded-full border text-sm font-semibold transition-all cursor-pointer whitespace-nowrap shrink-0 ${t.resetBtn}">
                                Reset
                            </button>
                            <button type="button" id="btn-cal-export-csv" onclick="EyeCalibrationClient.downloadCalibrationCSV()"
                                class="hidden px-4 py-2.5 rounded-full border text-sm font-semibold transition-all cursor-pointer whitespace-nowrap shrink-0 ${t.defaultBtn}">
                                CSV
                            </button>
                            <button type="button" id="btn-cal-use-default" onclick="EyeCalibrationClient.useDefaultThreshold()"
                                class="px-4 py-2.5 rounded-full border text-sm font-semibold transition-all cursor-pointer whitespace-nowrap shrink-0 ${t.defaultBtn}">
                                ใช้ค่า 0.20
                            </button>
                            <button type="button" id="btn-cal-primary" onclick="EyeCalibrationClient.handlePrimaryButton()"
                                class="flex-1 py-2.5 px-6 rounded-full text-sm font-bold transition-all cursor-pointer whitespace-nowrap ${t.primaryBtn}">
                                เริ่มขั้นที่ 1
                            </button>
                        </div>
                    </div>
                </div>
            </div>
        `;

        if (!document.getElementById("eye-calibration-visual-effects")) {
            const visualStyle = document.createElement("style");
            visualStyle.id = "eye-calibration-visual-effects";
            visualStyle.textContent = `
                @keyframes cal-card-enter {
                    from { opacity: 0; transform: translateY(18px) scale(.985); }
                    to   { opacity: 1; transform: translateY(0) scale(1); }
                }
                @keyframes cal-gradient-drift {
                    0%, 100% { background-position: 0% 50%; }
                    50%      { background-position: 100% 50%; }
                }
                @keyframes cal-soft-pulse {
                    0%, 100% { box-shadow: 0 0 0 0 rgba(20,184,166,.18); }
                    50%      { box-shadow: 0 0 0 8px rgba(20,184,166,0); }
                }
                @keyframes cal-icon-float {
                    0%, 100% { transform: translateY(0); }
                    50%      { transform: translateY(-4px); }
                }
                @keyframes cal-count-pop {
                    0% { opacity: .35; transform: scale(.82); }
                    65% { opacity: 1; transform: scale(1.08); }
                    100% { transform: scale(1); }
                }
                #eye-calibration-modal {
                    background:
                        radial-gradient(ellipse at 12% 12%, rgba(45,212,191,.17), transparent 38%),
                        radial-gradient(ellipse at 88% 86%, rgba(99,102,241,.15), transparent 42%),
                        rgba(15,23,42,.72) !important;
                    backdrop-filter: none;
                }
                #eye-calibration-modal > div {
                    animation: cal-card-enter .42s cubic-bezier(.2,.75,.25,1) both;
                    box-shadow: 0 28px 90px -24px rgba(15,23,42,.38);
                }
                #eye-calibration-modal > div > div:first-child {
                    background-image: linear-gradient(110deg, rgba(20,184,166,.07), rgba(99,102,241,.055), transparent 72%);
                }
                #eye-calibration-modal .bg-\\[\\#087f8c\\] {
                    background-image: linear-gradient(115deg, #0f9f9a, #087f8c 48%, #2563a6) !important;
                }
                #cal-step-big-icon {
                    background: linear-gradient(140deg, rgba(20,184,166,.16), rgba(59,130,246,.12), rgba(139,92,246,.10)) !important;
                    border-color: rgba(45,212,191,.32) !important;
                    box-shadow: 0 10px 28px rgba(13,148,136,.10);
                    animation: cal-icon-float 3.2s ease-in-out infinite;
                }
                #cal-step-big-icon svg { filter: drop-shadow(0 3px 5px rgba(13,148,136,.18)); }
                #btn-cal-primary {
                    background-image: linear-gradient(110deg, #0d9488, #0891b2 52%, #2563eb) !important;
                    background-size: 180% 180%;
                    animation: cal-gradient-drift 5s ease infinite;
                    box-shadow: 0 9px 22px rgba(8,145,178,.22);
                    transition: transform .2s ease, box-shadow .2s ease, filter .2s ease;
                }
                #btn-cal-primary:hover:not(:disabled) {
                    transform: translateY(-2px);
                    box-shadow: 0 13px 28px rgba(8,145,178,.30);
                    filter: saturate(1.12);
                }
                #btn-cal-primary:active:not(:disabled) { transform: translateY(0) scale(.985); }
                #btn-cal-primary:disabled { opacity: .72; cursor: wait; }
                #cal-countdown {
                    display: inline-block;
                    animation: cal-count-pop .38s ease both;
                    text-shadow: 0 5px 18px rgba(15,23,42,.10);
                }
                #cal-face-dot { animation: cal-soft-pulse 2s ease-in-out infinite; }
                #cal-left-ear-val, #cal-right-ear-val {
                    transition: color .25s ease, transform .25s ease;
                }
                #cal-stepper > div {
                    transition: transform .2s ease, opacity .2s ease;
                }
                #cal-stepper > div[onclick]:hover {
                    transform: translateY(-2px);
                }
                #cal-ear-graph {
                    box-shadow: inset 0 0 0 1px rgba(148,163,184,.10);
                }
                #cal-summary-panel > div {
                    animation: cal-card-enter .38s ease both;
                }
                #cal-summary-panel > div:nth-child(2) { animation-delay: .06s; }
                #cal-summary-panel > div:nth-child(3) { animation-delay: .12s; }
                #cal-summary-panel > div:nth-child(4) { animation-delay: .18s; }
                #eye-calibration-modal button {
                    transition: transform .18s ease, box-shadow .18s ease, background-color .18s ease;
                }
                #eye-calibration-modal button:focus-visible {
                    outline: 3px solid rgba(45,212,191,.48);
                    outline-offset: 3px;
                }
                @media (prefers-reduced-motion: reduce) {
                    #eye-calibration-modal * {
                        animation-duration: .01ms !important;
                        animation-iteration-count: 1 !important;
                        scroll-behavior: auto !important;
                        transition-duration: .01ms !important;
                    }
                }
            `;
            document.head.appendChild(visualStyle);
        }

        const canvas = document.getElementById("cal-modal-canvas");
        const graphCanvas = document.getElementById("cal-ear-graph");
        this._dom = {
            canvas,
            ctx: canvas ? canvas.getContext("2d", { alpha: false }) : null,
            graphCanvas,
            graphCtx: graphCanvas ? graphCanvas.getContext("2d") : null,
            warn: document.getElementById("cal-state-warning"),
            faceDot: document.getElementById("cal-face-dot"),
            faceLabel: document.getElementById("cal-face-label"),
            leftEar: document.getElementById("cal-left-ear-val"),
            rightEar: document.getElementById("cal-right-ear-val"),
            defaultBtn: document.getElementById("btn-cal-use-default"),
            csvBtn: document.getElementById("btn-cal-export-csv")
        };
        this._lastFaceState = null;
        this._lastWarnMsg = null;
    },

    onStepperClick(step) {
        if (this.subMode !== "IDLE") return;
        if (step < 1 || step > 4) return;
        if (this.currentStep === 5 || this.completedSteps[step]) {
            this.retryStep(step);
        }
    },

    retryStep(step) {
        if (step < 1 || step > 4) return;
        this.stopTimer();
        this.isRetryingSingleStep = (this.currentStep === 5 || Boolean(this.completedSteps[4]));
        this.currentStep = step;
        this.subMode = "IDLE";
        this.valPhase = "OPEN";
        this.wrongStateFrames = 0;

        if (step === 1) this.samples.align = [];
        else if (step === 2) this.samples.open = [];
        else if (step === 3) this.samples.closed = [];
        else if (step === 4) {
            this.samples.valOpen = [];
            this.samples.valClosed = [];
        }

        document.getElementById("cal-active-panel")?.classList.remove("hidden");
        document.getElementById("cal-summary-panel")?.classList.add("hidden");
        document.getElementById("cal-countdown-box")?.classList.add("hidden");
        this._dom.defaultBtn?.classList.remove("hidden");
        this._dom.csvBtn?.classList.add("hidden");
        this.setWarningBanner(null);
        this.resetEarDisplay();

        this.renderStepperUI();
        this.renderInstructionForStep(step);
        this.applyVisualState("IDLE", 0);
    },

    openBeforeStimulus(callback) {
        const saved = sessionStorage.getItem("ssvep_eye_calibration");
        if (saved) {
            try {
                const parsed = JSON.parse(saved);
                if (parsed.calibration_status === "PASS" || parsed.calibration_status === "DEFAULT") {
                    if (typeof EyeTrackerClient !== "undefined") {
                        EyeTrackerClient.applyCalibratedThresholds(
                            parsed.left_ear_threshold ?? 0.20,
                            parsed.right_ear_threshold ?? 0.20
                        );
                    }
                    if (typeof callback === "function") callback();
                    return;
                }
            } catch (_) {
                sessionStorage.removeItem("ssvep_eye_calibration");
            }
        }
        this.onCompleteCallback = typeof callback === "function" ? callback : null;
        this.openModal();
    },

    useDefaultThreshold() {
        const defaultResult = {
            participant_id: (typeof state !== "undefined" && state.subject?.id) ? state.subject.id : "SUB-01",
            session_id: (typeof state !== "undefined" && state.sessionId) ? state.sessionId : "SES-01",
            left_ear_threshold: 0.20,
            right_ear_threshold: 0.20,
            avg_ear_threshold: 0.20,
            default_ear_threshold: 0.20,
            calibration_status: "DEFAULT",
            calibrated_at: new Date().toISOString()
        };

        this.needsRecalibration = false;
        this.result = defaultResult;
        sessionStorage.setItem("ssvep_eye_calibration", JSON.stringify(defaultResult));

        if (typeof window.updateEyeCalibrationDisplay === "function") {
            window.updateEyeCalibrationDisplay();
        }
        if (typeof EyeTrackerClient !== "undefined") {
            EyeTrackerClient.applyCalibratedThresholds(0.20, 0.20);
        }
        if (typeof showToast === "function") {
            showToast("ใช้ค่ามาตรฐาน (0.20) แล้ว");
        }

        const cb = this.onCompleteCallback;
        this.onCompleteCallback = null;
        this.closeModal();
        if (typeof cb === "function") cb();
    },

    openModal() {
        if (typeof state !== "undefined" && state.isRunning) {
            if (typeof showToast === "function") {
                showToast("ไม่สามารถเปิด Eye Calibration ระหว่างกำลังรันการทดลองได้");
            }
            return;
        }
        this.ensureHorizontalModalDOM();
        const modal = document.getElementById("eye-calibration-modal");
        if (!modal) return;
        modal.classList.remove("hidden");
        this.isOpen = true;
        this.resetUI();

        if (typeof EyeTrackerClient !== "undefined" && !EyeTrackerClient.isCamRunning) {
            const videoEl = document.getElementById("eye-webcam-video");
            const canvasEl = document.getElementById("eye-overlay-canvas");
            const btnEl = document.getElementById("btn-toggle-eye-cam");
            EyeTrackerClient.toggleRealWebcam(videoEl, canvasEl, btnEl);
        }
    },

    closeModal() {
        this.stopTimer();
        this.isOpen = false;
        this.subMode = "IDLE";
        this.removeSubjectOverlay();
        const modal = document.getElementById("eye-calibration-modal");
        if (modal) modal.classList.add("hidden");
    },

    stopTimer() {
        if (this.timerId) {
            clearInterval(this.timerId);
            this.timerId = null;
        }
    },

    resetEarDisplay() {
        if (this._dom.leftEar) this._dom.leftEar.textContent = "—";
        if (this._dom.rightEar) this._dom.rightEar.textContent = "—";
    },

    resetUI() {
        this.stopTimer();
        this.currentStep = 1;
        this.completedSteps = {};
        this.isRetryingSingleStep = false;
        this.subMode = "IDLE";
        this.valPhase = "OPEN";
        this.wrongStateFrames = 0;
        this.graphStarted = false;
        this.earHistory = [];
        this.samples = { align: [], open: [], closed: [], valOpen: [], valClosed: [] };
        this.result = null;

        document.getElementById("cal-active-panel")?.classList.remove("hidden");
        document.getElementById("cal-summary-panel")?.classList.add("hidden");
        document.getElementById("cal-countdown-box")?.classList.add("hidden");
        this._dom.defaultBtn?.classList.remove("hidden");
        this._dom.csvBtn?.classList.add("hidden");
        this.setWarningBanner(null);
        this.resetEarDisplay();
        this.renderEarGraph();

        this.renderStepperUI();
        this.renderInstructionForStep(1);
        this.applyVisualState("IDLE", 0);
    },

    renderStepperUI() {
        const t = this.getThemeClasses();
        const counter = document.getElementById("cal-step-counter");
        if (counter) counter.textContent = `Step ${Math.min(5, this.currentStep)}/5`;

        for (let s = 1; s <= 5; s++) {
            const el = document.getElementById(`cal-step-item-${s}`);
            if (!el) continue;
            const label = this.STEP_META[s]?.short || `${s}`;
            const isDone = Boolean(this.completedSteps[s]) || (s < this.currentStep);
            if (isDone && s !== this.currentStep) {
                el.className = `flex items-center gap-1.5 text-xs font-bold shrink-0 ${t.stepLabelDone} ${s < 5 ? "cursor-pointer hover:opacity-80" : ""}`;
                el.innerHTML = `${this.getCheckBadgeSVG("w-6 h-6 rounded-[8px]", 13, 3.2)}<span class="hidden sm:inline">${label}</span>`;
            } else if (s === this.currentStep) {
                el.className = `flex items-center gap-1.5 text-xs font-bold shrink-0 ${t.stepLabelActive}`;
                el.innerHTML = `<span class="w-6 h-6 rounded-[8px] inline-flex items-center justify-center text-[11px] font-bold shrink-0 ${t.stepDotActive}">${s}</span><span class="hidden sm:inline">${label}</span>`;
            } else {
                el.className = `flex items-center gap-1.5 text-xs font-semibold shrink-0 ${t.stepLabelIdle}`;
                el.innerHTML = `<span class="w-6 h-6 rounded-[8px] inline-flex items-center justify-center text-[11px] font-bold shrink-0 ${t.stepDotIdle}">${s}</span><span class="hidden sm:inline">${label}</span>`;
            }
        }
    },

    renderInstructionForStep(step) {
        const meta = this.STEP_META[step];
        if (!meta) return;
        const t = this.getThemeClasses();

        const titleEl = document.getElementById("cal-phase-title");
        const descEl = document.getElementById("cal-phase-desc");
        const bigIcon = document.getElementById("cal-step-big-icon");
        const btn = document.getElementById("btn-cal-primary");

        if (titleEl) {
            if (meta.subtitle) {
                titleEl.innerHTML = `${meta.title}<span class="block text-sm font-semibold mt-1 ${t.subtitle}">${meta.subtitle}</span>`;
            } else {
                titleEl.textContent = meta.title;
            }
        }
        if (descEl) descEl.textContent = meta.desc;

        if (bigIcon) {
            bigIcon.className = "w-16 h-16 rounded-2xl bg-[#edf7f7] dark:bg-zinc-800/80 border border-[#cde6e6] dark:border-zinc-700 flex items-center justify-center mb-1";
            bigIcon.innerHTML = this.getStepIconSVG(meta.iconType, 30, "text-[#087f8c] dark:text-teal-400");
        }

        if (btn) {
            btn.disabled = false;
            btn.textContent = this.isRetryingSingleStep ? `วัดขั้นที่ ${step} ใหม่` : meta.btnLabel;
            btn.className = `flex-1 py-2.5 px-6 rounded-full text-sm font-bold transition-all cursor-pointer whitespace-nowrap ${t.primaryBtn}`;
        }
        this.syncToSubjectScreen();
    },

    handlePrimaryButton() {
        if (this.currentStep >= 5) {
            if (this.result?.calibration_status === "FAIL") {
                this.useDefaultThreshold();
                return;
            }
            const cb = this.onCompleteCallback;
            this.onCompleteCallback = null;
            this.closeModal();
            if (typeof cb === "function") cb();
            return;
        }
        if (this.subMode !== "IDLE") return;
        this.startPrepCountdown(this.currentStep);
    },

    startPrepCountdown(step) {
        this.stopTimer();
        this.subMode = "PREP";
        this.timeLeft = 3;
        this.wrongStateFrames = 0;
        this.resetEarDisplay();

        const btn = document.getElementById("btn-cal-primary");
        if (btn) {
            btn.disabled = true;
            btn.textContent = "กำลังเตรียม...";
        }

        const cdBox = document.getElementById("cal-countdown-box");
        const cdNum = document.getElementById("cal-countdown");
        if (cdBox) cdBox.classList.remove("hidden");
        if (cdNum) {
            cdNum.textContent = `เริ่มใน ${this.timeLeft} วินาที`;
            cdNum.className = "font-mono text-2xl sm:text-3xl font-extrabold text-amber-600 dark:text-amber-400";
        }

        this.applyVisualState("IDLE", 0);

        this.timerId = setInterval(() => {
            this.timeLeft -= 1;
            if (this.timeLeft > 0) {
                if (cdNum) cdNum.textContent = `เริ่มใน ${this.timeLeft} วินาที`;
                this.syncToSubjectScreen();
            } else {
                this.stopTimer();
                this.startMeasurePhase(step);
            }
        }, 1000);
    },

    startMeasurePhase(step) {
        const meta = this.STEP_META[step];
        const t = this.getThemeClasses();
        this.subMode = "MEASURE";
        this.timeLeft = meta.measureSec;
        const totalSec = meta.measureSec;
        this.valPhase = "OPEN";
        this.wrongStateFrames = 0;

        if (step === 1 && !this.graphStarted) {
            this.graphStarted = true;
            this.earHistory = [];
            this.renderEarGraph();
        }

        const cdNum = document.getElementById("cal-countdown");
        const titleEl = document.getElementById("cal-phase-title");
        const descEl = document.getElementById("cal-phase-desc");
        const bigIcon = document.getElementById("cal-step-big-icon");
        const btn = document.getElementById("btn-cal-primary");

        if (btn) btn.textContent = `กำลังวัด (${step}/4)...`;

        if (step === 4) {
            if (titleEl) titleEl.innerHTML = `ทดสอบ: ลืมตาปกติ`;
            if (descEl) descEl.textContent = "ลืมตามองตรงไปที่กล้อง 5 วินาที";
            if (bigIcon) bigIcon.innerHTML = this.getStepIconSVG("eye-open", 30, "text-amber-600 dark:text-amber-400");
        }

        if (cdNum) {
            cdNum.textContent = `${this.timeLeft} s`;
            cdNum.className = "font-mono text-4xl font-extrabold tabular-nums text-amber-700 dark:text-amber-300";
        }

        const initialPct = step === 4 ? (1 / 5) * 100 : (1 / totalSec) * 100;
        this.applyVisualState("MEASURING", initialPct);

        this.timerId = setInterval(() => {
            this.timeLeft -= 1;

            if (step === 4 && this.timeLeft === 5) {
                this.valPhase = "CLOSED";
                this.wrongStateFrames = 0;
                if (titleEl) titleEl.innerHTML = `ทดสอบ: หลับตาสนิท`;
                if (descEl) descEl.textContent = "หลับตาให้สนิทค้างไว้ 5 วินาที";
                if (cdNum) cdNum.className = "font-mono text-4xl font-extrabold tabular-nums text-rose-600 dark:text-rose-300";
                if (bigIcon) bigIcon.innerHTML = this.getStepIconSVG("eye-closed", 30, "text-rose-600 dark:text-rose-400");
                this.applyVisualState("CLOSED_RED", 20);
            }

            if (this.timeLeft > 0) {
                if (cdNum) cdNum.textContent = `${this.timeLeft} s`;
                let pct = 0;
                if (step === 4) {
                    if (this.timeLeft > 5) {
                        pct = ((5 - (this.timeLeft - 5)) / 5) * 100;
                        this.applyVisualState("MEASURING", pct);
                    } else {
                        pct = ((5 - this.timeLeft) / 5) * 100;
                        this.applyVisualState("CLOSED_RED", pct);
                    }
                } else {
                    pct = ((totalSec - this.timeLeft) / totalSec) * 100;
                    this.applyVisualState("MEASURING", pct);
                }
            } else {
                this.stopTimer();
                this.completeCurrentStep(step);
            }
        }, 1000);
    },

    completeCurrentStep(step) {
        this.completedSteps[step] = true;
        this.subMode = "IDLE";
        this.wrongStateFrames = 0;

        document.getElementById("cal-countdown-box")?.classList.add("hidden");
        this.setWarningBanner(null);
        this.resetEarDisplay();

        if (step === 2) {
            const openValid = this.samples.open.filter(s => s.detected);
            if (openValid.length > 0) {
                this.lastOpenMedianL = this.median(openValid.map(s => s.l)) || 0.30;
                this.lastOpenMedianR = this.median(openValid.map(s => s.r)) || 0.30;
            }
        }

        if (this.isRetryingSingleStep) {
            this.isRetryingSingleStep = false;
            this.currentStep = 5;
            this.renderStepperUI();
            this.computeCalibrationResult();
            return;
        }

        if (step < 4) {
            this.currentStep = step + 1;
            this.renderStepperUI();
            this.renderInstructionForStep(this.currentStep);
            this.applyVisualState("DONE", 100);
        } else {
            this.currentStep = 5;
            this.renderStepperUI();
            this.computeCalibrationResult();
        }
    },

    setWarningBanner(msg) {
        const key = msg || "";
        if (this._lastWarnMsg === key) return;
        this._lastWarnMsg = key;

        const warnEl = this._dom.warn;
        if (!warnEl) return;
        if (!msg) {
            warnEl.classList.add("hidden");
        } else {
            warnEl.textContent = msg;
            warnEl.classList.remove("hidden");
        }
    },

    onFrameFromTracker(videoEl, landmarks, leftEAR, rightEAR, detected) {
        if (!this.isOpen) return;

        // หยุดวาดกล้อง/กราฟซ้ำเมื่อเข้าหน้าสรุปผล (Step 5) เพื่อไม่ให้ UI ค้าง
        if (this.currentStep === 5) return;

        // 1. วาดกล้องจอมอนิเตอร์
        this.renderModalCamera(videoEl, landmarks, detected);

        // 2. วาดกล้องจอที่สองทันทีในเฟรมเดียวกัน (ไม่ดีเลย์)
        const subWin = this.getSubjectWin();
        if (subWin && subWin.document) {
            this.renderSubjectCamera(subWin.document);
        }

        const now = performance.now();

        if (this.graphStarted) {
            if (detected) {
                this.earHistory.push({ l: leftEAR, r: rightEAR });
                if (this.earHistory.length > this.maxHistoryLen) this.earHistory.shift();
            }
            this.renderEarGraph();
            if (subWin && subWin.document) {
                this.renderSubjectEarGraph(subWin.document); // วาดจอที่ 2 พร้อมจอหลักทุกเฟรม
            }
        }

        if (this._lastFaceState !== detected) {
            this._lastFaceState = detected;
            if (this._dom.faceDot && this._dom.faceLabel) {
                if (detected) {
                    this._dom.faceDot.className = "w-2 h-2 rounded-full bg-emerald-400";
                    this._dom.faceLabel.className = "text-emerald-300";
                    this._dom.faceLabel.textContent = "ตรวจพบใบหน้า";
                } else {
                    this._dom.faceDot.className = "w-2 h-2 rounded-full bg-rose-400";
                    this._dom.faceLabel.className = "text-rose-300";
                    this._dom.faceLabel.textContent = "ไม่พบใบหน้า";
                }
            }
            this.syncToSubjectScreen();
        }

        if (this.subMode !== "MEASURE") {
            this.setWarningBanner(null);
            return;
        }

        if (this._dom.leftEar) this._dom.leftEar.textContent = detected ? leftEAR.toFixed(3) : "—";
        if (this._dom.rightEar) this._dom.rightEar.textContent = detected ? rightEAR.toFixed(3) : "—";

        let isWrongState = false;
        if (detected) {
            const avgEar = (leftEAR + rightEAR) * 0.5;
            const openRefAvg = (this.lastOpenMedianL + this.lastOpenMedianR) * 0.5;

            if (this.currentStep === 2) {
                if (avgEar < 0.15) {
                    this.wrongStateFrames++;
                    isWrongState = true;
                    if (this.wrongStateFrames >= 3) this.setWarningBanner("กรุณาลืมตาปกติ!");
                } else {
                    this.wrongStateFrames = 0;
                    this.setWarningBanner(null);
                }
            } else if (this.currentStep === 3) {
                if (avgEar > openRefAvg * 0.85) {
                    this.wrongStateFrames++;
                    isWrongState = true;
                    if (this.wrongStateFrames >= 3) this.setWarningBanner("กรุณาหลับตาให้สนิท!");
                } else {
                    this.wrongStateFrames = 0;
                    this.setWarningBanner(null);
                }
            } else {
                this.setWarningBanner(null);
            }
        } else {
            this.setWarningBanner("ไม่พบใบหน้า กรุณามองตรงกล้อง");
        }

        const sample = { detected, l: leftEAR, r: rightEAR, t: Date.now() };
        if (this.currentStep === 1) {
            this.samples.align.push(sample);
        } else if (this.currentStep === 2) {
            if (!isWrongState) this.samples.open.push(sample);
        } else if (this.currentStep === 3) {
            if (!isWrongState) this.samples.closed.push(sample);
        } else if (this.currentStep === 4) {
            if (this.valPhase === "OPEN") this.samples.valOpen.push(sample);
            else this.samples.valClosed.push(sample);
        }

        if (now - (this._lastTextSyncAt || 0) >= 120) {
            this._lastTextSyncAt = now;
            this.syncToSubjectScreen();
        }
    },

    renderEarGraph() {
        const canvas = this._dom.graphCanvas;
        const ctx = this._dom.graphCtx;
        if (!canvas || !ctx) return;

        const w = canvas.width;
        const h = canvas.height;
        const dark = this.isDarkMode();

        ctx.clearRect(0, 0, w, h);
        ctx.fillStyle = dark ? "#1f2836" : "#f8fafc";
        ctx.fillRect(0, 0, w, h);

        const minY = 0.0;
        const maxY = 0.45;
        const mapY = (val) => h - Math.max(0, Math.min(1, (val - minY) / (maxY - minY))) * h;

        ctx.strokeStyle = dark ? "rgba(255,255,255,0.06)" : "rgba(15,23,42,0.06)";
        ctx.lineWidth = 1;
        [0.1, 0.2, 0.3, 0.4].forEach(v => {
            const y = mapY(v);
            ctx.beginPath();
            ctx.moveTo(0, y);
            ctx.lineTo(w, y);
            ctx.stroke();
        });

        const activeTh = this.result?.avg_ear_threshold ?? 0.20;
        const thY = mapY(activeTh);
        ctx.save();
        ctx.setLineDash([4, 3]);
        ctx.strokeStyle = "#f43f5e";
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(0, thY);
        ctx.lineTo(w, thY);
        ctx.stroke();
        ctx.restore();

        if (!this.graphStarted || this.earHistory.length < 2) return;
        const stepX = w / (this.maxHistoryLen - 1);

        ctx.strokeStyle = dark ? "#2dd4bf" : "#087f8c";
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        this.earHistory.forEach((pt, idx) => {
            const x = idx * stepX;
            const y = mapY(pt.l);
            if (idx === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
        });
        ctx.stroke();

        ctx.strokeStyle = "#f59e0b";
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        this.earHistory.forEach((pt, idx) => {
            const x = idx * stepX;
            const y = mapY(pt.r);
            if (idx === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
        });
        ctx.stroke();
    },

    renderModalCamera(videoEl, landmarks, detected) {
        const canvas = this._dom.canvas;
        const ctx = this._dom.ctx;
        if (!canvas || !ctx || !videoEl || videoEl.readyState < 2) return;

        const w = canvas.width;
        const h = canvas.height;
        const vw = videoEl.videoWidth || 640;
        const vh = videoEl.videoHeight || 480;

        if (detected && landmarks && landmarks.length > 263) {
            const leftEye = landmarks[33];
            const rightEye = landmarks[263];
            const targetX = (leftEye.x + rightEye.x) * 0.5;
            const targetY = (leftEye.y + rightEye.y) * 0.5;
            this.smoothX += (targetX - this.smoothX) * 0.65;
            this.smoothY += (targetY - this.smoothY) * 0.65;
        } else {
            this.smoothX += (0.5 - this.smoothX) * 0.4;
            this.smoothY += (0.45 - this.smoothY) * 0.4;
        }

        const cropW = vw / this.calZoomFactor;
        const cropH = vh / this.calZoomFactor;
        const sx = Math.max(0, Math.min(vw - cropW, (this.smoothX * vw) - (cropW * 0.5)));
        const sy = Math.max(0, Math.min(vh - cropH, (this.smoothY * vh) - (cropH * 0.5)));

        ctx.save();
        ctx.translate(w, 0);
        ctx.scale(-1, 1);
        ctx.drawImage(videoEl, sx, sy, cropW, cropH, 0, 0, w, h);
        ctx.restore();

        if (detected && landmarks && landmarks.length > 468) {
            const invCropW = w / cropW;
            const invCropH = h / cropH;

            const drawEye = (indices) => {
                ctx.beginPath();
                let started = false;
                for (let k = 0; k < indices.length; k++) {
                    const pt = landmarks[indices[k]];
                    if (!pt) continue;
                    const x = w - (((pt.x * vw) - sx) * invCropW);
                    const y = ((pt.y * vh) - sy) * invCropH;
                    if (!started) { ctx.moveTo(x, y); started = true; }
                    else { ctx.lineTo(x, y); }
                }
                if (!started) return;
                ctx.closePath();
                ctx.strokeStyle = "#2dd4bf";
                ctx.lineWidth = 2.0;
                ctx.stroke();

                ctx.fillStyle = "#5eead4";
                for (let k = 0; k < indices.length; k++) {
                    const pt = landmarks[indices[k]];
                    if (!pt) continue;
                    const x = w - (((pt.x * vw) - sx) * invCropW);
                    const y = ((pt.y * vh) - sy) * invCropH;
                    ctx.beginPath();
                    ctx.arc(x, y, 2.4, 0, Math.PI * 2);
                    ctx.fill();
                }
            };

            drawEye([33, 160, 158, 133, 153, 144]);
            drawEye([362, 385, 387, 263, 373, 380]);
        }
    },

    median(arr) {
        if (!arr.length) return 0;
        const s = [...arr].sort((a, b) => a - b);
        const mid = Math.floor(s.length / 2);
        return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
    },

    computeCalibrationResult() {
        const allSamples = [
            ...this.samples.align,
            ...this.samples.open,
            ...this.samples.closed,
            ...this.samples.valOpen,
            ...this.samples.valClosed
        ];
        const validAll = allSamples.filter(s => s.detected);
        const validRatePct = allSamples.length > 0 ? (validAll.length / allSamples.length) * 100 : 0;

        const openValid = this.samples.open.filter(s => s.detected);
        const closedValid = this.samples.closed.filter(s => s.detected);

        const openL = this.median(openValid.map(s => s.l)) || 0.30;
        const openR = this.median(openValid.map(s => s.r)) || 0.30;
        const closedL = this.median(closedValid.map(s => s.l)) || 0.10;
        const closedR = this.median(closedValid.map(s => s.r)) || 0.10;

        const openGtClosed = (openL > closedL) && (openR > closedR);

        const thL = openL - 0.8 * (openL - closedL);
        const thR = openR - 0.8 * (openR - closedR);

        const sepL = openL > 0 ? ((openL - closedL) / openL) * 100 : 0;
        const sepR = openR > 0 ? ((openR - closedR) / openR) * 100 : 0;
        const minSeparationPct = Math.min(sepL, sepR);

        const valOpenDet = this.samples.valOpen.filter(s => s.detected);
        const valClosedDet = this.samples.valClosed.filter(s => s.detected);

        const openAccPct = valOpenDet.length > 0
            ? (valOpenDet.filter(s => s.l >= thL && s.r >= thR).length / valOpenDet.length) * 100
            : 0;
        const closedAccPct = valClosedDet.length > 0
            ? (valClosedDet.filter(s => s.l < thL && s.r < thR).length / valClosedDet.length) * 100
            : 0;

        const failReasons = [];
        const failedSteps = new Set();

        if (validRatePct < 95) {
            failReasons.push(`Detection ${validRatePct.toFixed(1)}% (<95%)`);
            failedSteps.add(1);
        }
        if (!openGtClosed) {
            failReasons.push("Open EAR ≤ Closed EAR");
            failedSteps.add(2);
            failedSteps.add(3);
        }
        if (minSeparationPct < 50) {
            failReasons.push(`Separation ${minSeparationPct.toFixed(1)}% (<50%)`);
            failedSteps.add(2);
            failedSteps.add(3);
        }
        if (openAccPct < 95) {
            failReasons.push(`Val Open ${openAccPct.toFixed(1)}% (<95%)`);
            failedSteps.add(4);
        }
        if (closedAccPct < 95) {
            failReasons.push(`Val Closed ${closedAccPct.toFixed(1)}% (<95%)`);
            failedSteps.add(4);
        }

        const isPass = failReasons.length === 0;

        this.result = {
            participant_id: (typeof state !== "undefined" && state.subject?.id) ? state.subject.id : "SUB-01",
            session_id: (typeof state !== "undefined" && state.sessionId) ? state.sessionId : "SES-01",
            left_open_ear: Number(openL.toFixed(4)),
            right_open_ear: Number(openR.toFixed(4)),
            left_closed_ear: Number(closedL.toFixed(4)),
            right_closed_ear: Number(closedR.toFixed(4)),
            left_ear_threshold: Number(thL.toFixed(4)),
            right_ear_threshold: Number(thR.toFixed(4)),
            avg_ear_threshold: Number(((thL + thR) / 2).toFixed(4)),
            default_ear_threshold: 0.20,
            valid_detection_rate_pct: Number(validRatePct.toFixed(2)),
            open_closed_separation_pct: Number(minSeparationPct.toFixed(2)),
            validation_open_acc_pct: Number(openAccPct.toFixed(2)),
            validation_closed_acc_pct: Number(closedAccPct.toFixed(2)),
            calibration_status: isPass ? "PASS" : "FAIL",
            fail_reasons: failReasons,
            failed_steps: Array.from(failedSteps).sort((a, b) => a - b),
            calibrated_at: new Date().toISOString()
        };

        this.completedSteps[5] = isPass;
        this.renderStepperUI();
        this.renderSummaryUI();
        this.saveResultToServer();
    },

    /** บันทึกผล (PASS / FAIL) ลง eye_calibration.csv ที่ backend — ดูได้ที่แท็บ 04 */
    async saveResultToServer() {
        const r = this.result;
        try {
            if (!state.subject?.id) throw new Error("ยังไม่ได้ลงทะเบียนอาสาสมัคร");
            const res = await fetch(`${getBackendBaseUrl()}/api/cal/save`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    ...r,
                    valid_frame_rate: r.valid_detection_rate_pct,
                    validation_accuracy: Number(((r.validation_open_acc_pct + r.validation_closed_acc_pct) / 2).toFixed(2))
                })
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
        } catch (err) {
            console.warn("[Eye Calibration] บันทึกที่ backend ไม่สำเร็จ:", err);
            if (typeof showToast === "function") showToast("ผล Eye Calibration ยังไม่ถูกบันทึกที่เซิร์ฟเวอร์ กรุณากดปุ่ม CSV เพื่อเก็บไว้");
        }
    },

    renderSummaryUI() {
        const r = this.result;
        if (!r) return;
        const t = this.getThemeClasses();

        document.getElementById("cal-active-panel")?.classList.add("hidden");
        document.getElementById("cal-summary-panel")?.classList.remove("hidden");
        this._dom.defaultBtn?.classList.add("hidden");
        this._dom.csvBtn?.classList.remove("hidden");

        const setTxt = (id, val) => {
            const el = document.getElementById(id);
            if (el) el.textContent = val;
        };

        setTxt("res-open-ear", `${r.left_open_ear.toFixed(3)} / ${r.right_open_ear.toFixed(3)}`);
        setTxt("res-closed-ear", `${r.left_closed_ear.toFixed(3)} / ${r.right_closed_ear.toFixed(3)}`);
        setTxt("res-threshold", `${r.left_ear_threshold.toFixed(3)} / ${r.right_ear_threshold.toFixed(3)}`);
        setTxt("res-valid-sep", `${r.valid_detection_rate_pct.toFixed(1)}% / ${r.open_closed_separation_pct.toFixed(1)}%`);
        setTxt("res-val-acc", `${r.validation_open_acc_pct.toFixed(1)}% / ${r.validation_closed_acc_pct.toFixed(1)}%`);

        const heroIcon = document.getElementById("cal-hero-icon");
        const sumTitle = document.getElementById("cal-sum-title");
        const sumSub = document.getElementById("cal-sum-subtitle");
        const statusBig = document.getElementById("cal-status-big");
        const statusMark = document.getElementById("cal-status-mark");
        const statusDesc = document.getElementById("cal-status-desc");
        const resTh = document.getElementById("res-threshold");
        const retryBar = document.getElementById("cal-retry-steps-bar");
        const btn = document.getElementById("btn-cal-primary");

        if (r.calibration_status === "PASS") {
            this.needsRecalibration = false;
            sessionStorage.setItem("ssvep_eye_calibration", JSON.stringify(r));
            if (typeof window.updateEyeCalibrationDisplay === "function") {
                window.updateEyeCalibrationDisplay();
            }
            if (typeof EyeTrackerClient !== "undefined") {
                EyeTrackerClient.applyCalibratedThresholds(r.left_ear_threshold, r.right_ear_threshold);
            }

            if (heroIcon) heroIcon.innerHTML = this.getCheckBadgeSVG("w-11 h-11 rounded-2xl", 22, 3);
            if (sumTitle) sumTitle.textContent = "Calibration Complete";
            if (sumSub) {
                sumSub.textContent = "สรุปผลการปรับเทียบ";
                sumSub.className = "text-xs font-bold mt-0.5 text-emerald-600 dark:text-emerald-400";
            }
            if (statusBig) {
                statusBig.textContent = "PASS";
                statusBig.className = "text-4xl font-black tracking-tight leading-none text-emerald-600 dark:text-emerald-400";
            }
            if (statusMark) {
                statusMark.textContent = "✓";
                statusMark.className = "text-xl font-bold text-emerald-600 dark:text-emerald-400";
            }
            if (statusDesc) statusDesc.textContent = "การปรับเทียบเสร็จสมบูรณ์ บันทึกค่าเกณฑ์ส่วนบุคคลเรียบร้อยแล้ว";
            if (resTh) resTh.className = "font-mono text-sm font-extrabold tabular-nums text-emerald-600 dark:text-emerald-400";

            if (retryBar) {
                retryBar.classList.add("hidden");
                retryBar.innerHTML = "";
            }
            if (btn) {
                btn.disabled = false;
                btn.textContent = "เสร็จสิ้น ✓";
                btn.className = `flex-1 py-2.5 px-6 rounded-full text-sm font-bold transition-all cursor-pointer whitespace-nowrap ${t.saveBtn}`;
            }
            this.applyVisualState("DONE", 100);
        } else {
            this.needsRecalibration = true;
            sessionStorage.removeItem("ssvep_eye_calibration");
            if (typeof window.updateEyeCalibrationDisplay === "function") {
                window.updateEyeCalibrationDisplay();
            }
            if (typeof EyeTrackerClient !== "undefined") {
                EyeTrackerClient.applyCalibratedThresholds(0.20, 0.20);
            }

            if (heroIcon) {
                heroIcon.innerHTML = `
                    <span class="w-11 h-11 rounded-2xl bg-rose-50 dark:bg-rose-950/70 border border-rose-200 dark:border-rose-700/60 text-rose-600 dark:text-rose-400 inline-flex items-center justify-center shrink-0">
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
                            <line x1="18" y1="6" x2="6" y2="18"></line>
                            <line x1="6" y1="6" x2="18" y2="18"></line>
                        </svg>
                    </span>
                `;
            }
            if (sumTitle) sumTitle.textContent = "Calibration Failed";
            if (sumSub) {
                sumSub.textContent = "สรุปผลการปรับเทียบ (ไม่ผ่านเกณฑ์)";
                sumSub.className = "text-xs font-bold mt-0.5 text-rose-600 dark:text-rose-400";
            }
            if (statusBig) {
                statusBig.textContent = "FAIL";
                statusBig.className = "text-4xl font-black tracking-tight leading-none text-rose-600 dark:text-rose-400";
            }
            if (statusMark) {
                statusMark.textContent = "✕";
                statusMark.className = "text-xl font-bold text-rose-600 dark:text-rose-400";
            }
            const reasonText = (r.fail_reasons && r.fail_reasons.length > 0)
                ? r.fail_reasons.join(" • ")
                : "ไม่ผ่านเกณฑ์คุณภาพ";
            if (statusDesc) statusDesc.textContent = `สาเหตุ: ${reasonText}`;
            if (resTh) resTh.className = "font-mono text-sm font-extrabold tabular-nums text-rose-600 dark:text-rose-400";

            if (retryBar) {
                const steps = (r.failed_steps && r.failed_steps.length > 0) ? r.failed_steps : [1, 2, 3, 4];
                retryBar.classList.remove("hidden");
                retryBar.classList.add("flex");
                retryBar.innerHTML = steps.map(s => `
                    <button type="button" onclick="EyeCalibrationClient.retryStep(${s})"
                        class="px-2.5 py-1 rounded-full bg-amber-50 hover:bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300 border border-amber-200 dark:border-amber-700/60 text-[11px] font-bold cursor-pointer transition-all">
                        ↻ แก้ขั้น ${s} (${this.STEP_META[s]?.short || s})
                    </button>
                `).join("");
            }

            if (btn) {
                btn.disabled = false;
                btn.textContent = "ใช้ค่ามาตรฐาน 0.20";
                btn.className = `flex-1 py-2.5 px-6 rounded-full text-sm font-bold transition-all cursor-pointer whitespace-nowrap ${t.fallbackBtn}`;
            }
            this.applyVisualState("FAIL", 100);
        }
    },

    downloadCalibrationCSV() {
        const r = this.result || JSON.parse(sessionStorage.getItem("ssvep_eye_calibration") || "null");
        if (!r) return;
        const headers = [
            "Participant ID",
            "Session ID",
            "Timestamp",
            "Left Open EAR",
            "Right Open EAR",
            "Left Closed EAR",
            "Right Closed EAR",
            "Left EAR Threshold",
            "Right EAR Threshold",
            "Valid Frame Rate (%)",
            "Open-Closed Separation (%)",
            "Validation Open Accuracy (%)",
            "Validation Closed Accuracy (%)",
            "Calibration Status"
        ];
        const row = [
            r.participant_id ?? "",
            r.session_id ?? "",
            r.calibrated_at ?? new Date().toISOString(),
            r.left_open_ear ?? "",
            r.right_open_ear ?? "",
            r.left_closed_ear ?? "",
            r.right_closed_ear ?? "",
            r.left_ear_threshold ?? "",
            r.right_ear_threshold ?? "",
            r.valid_detection_rate_pct ?? "",
            r.open_closed_separation_pct ?? "",
            r.validation_open_acc_pct ?? "",
            r.validation_closed_acc_pct ?? "",
            r.calibration_status ?? ""
        ];

        const csvContent = `${headers.join(",")}\n${row.join(",")}\n`;
        const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = "eye_calibration.csv";
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    }
};

window.updateEyeCalibrationDisplay = function () {
    const badge = document.getElementById("eye-cal-status-badge");
    const disp = document.getElementById("eye-cal-threshold-disp");
    if (!badge || !disp) return;

    const savedCal = JSON.parse(sessionStorage.getItem("ssvep_eye_calibration") || "null");

    if (!savedCal || (savedCal.calibration_status !== "PASS" && savedCal.calibration_status !== "DEFAULT")) {
        badge.textContent = "ยังไม่ปรับเทียบ";
        badge.className = "px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-50 text-amber-700 border border-amber-200";
        disp.textContent = "L: — / R: —";
        return;
    }

    const thL = Number(savedCal.left_ear_threshold ?? 0.20).toFixed(2);
    const thR = Number(savedCal.right_ear_threshold ?? 0.20).toFixed(2);
    disp.textContent = `L: ${thL} / R: ${thR}`;

    if (savedCal.calibration_status === "PASS") {
        badge.textContent = "PASS";
        badge.className = "px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200";
    } else {
        badge.textContent = "Default (0.20)";
        badge.className = "px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-100 text-slate-600 border border-slate-200";
    }
};

let _calSpaceTimer = null;
let _calLastSpaceAt = 0;

document.addEventListener("DOMContentLoaded", () => {
    sessionStorage.removeItem("ssvep_eye_calibration");
    window.updateEyeCalibrationDisplay();

    document.addEventListener("keydown", (e) => {
        if ((e.code === "Space" || e.key === " ") && EyeCalibrationClient.isOpen) {
            if (e.repeat) return; // กันกดค้างแล้วนับเบิ้ล
            const tag = document.activeElement?.tagName;
            if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;

            e.preventDefault();
            e.stopPropagation();

            const now = Date.now();
            if (now - _calLastSpaceAt < 320) {
                // กด Spacebar 2 ครั้งติดกัน -> ขยายเต็มจอ (ไม่รีเซ็ต/ไม่ขัดจังหวะปรับเทียบ)
                clearTimeout(_calSpaceTimer);
                _calSpaceTimer = null;
                _calLastSpaceAt = 0;
                const subWin = EyeCalibrationClient.getSubjectWin();
                if (subWin && typeof subWin.enterSubjectFullscreen === "function") {
                    subWin.enterSubjectFullscreen();
                } else if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
                    document.documentElement.requestFullscreen({ navigationUI: "hide" }).catch(() => { });
                }
                return;
            }

            _calLastSpaceAt = now;
            clearTimeout(_calSpaceTimer);
            _calSpaceTimer = setTimeout(() => {
                _calSpaceTimer = null;
                if (EyeCalibrationClient.isOpen && EyeCalibrationClient.subMode === "IDLE") {
                    EyeCalibrationClient.handlePrimaryButton();
                }
            }, 320);
        }
    });
});