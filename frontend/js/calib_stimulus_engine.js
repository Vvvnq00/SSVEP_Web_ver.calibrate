/**
 * js/calib_stimulus_engine.js — ตัวกระตุ้นสำหรับโหมด Stim Calibration
 * ปรับให้ตรงกับต้นฉบับ Python (SSVEP_6Stim_Python-main) ยกเว้นขนาดและป้ายความถี่
 * - ขนาด: ปรับตามความกว้างจออัตโนมัติ (STIM_SIZE_RATIO = 0.075)
 * - ป้ายความถี่: แสดงเฉพาะความถี่ตัวแรก
 * - สีเริ่มต้น Dot: ครึ่งแรกดำ (#000000), ครึ่งหลังขาว (#ffffff)
 * - จังหวะ Cue: นับเฟสตั้งแต่เริ่ม Cue และแสดงผลสลับสีเมื่อพ้นช่วง Cue
 */
const CalibStimulusEngine = (() => {
    const ROWS = 4, COLS = 5;
    const STIM_SIZE_RATIO = 0.075;
    // กรอบของตัวกระตุ้นแบบจุด: พื้นหลังเป็นเทากลาง rgb(128) จึงใช้เทาเข้มให้มองเห็นกรอบ (ปรับได้ที่นี่)
    const DOT_FRAME_COLOR = "rgb(80, 80, 80)";
    const DOT_FRAME_WIDTH = 2;   // px (คูณ devicePixelRatio)

    const STIM_CATALOG = {
        CBFun: { pattern: "Checkerboard", freqMode: "Fundamental" },
        Dot80Fun: { pattern: "Dot 80", freqMode: "Fundamental" },
        Dot160Fun: { pattern: "Dot 160", freqMode: "Fundamental" },
        CBMix: { pattern: "Checkerboard", freqMode: "Mixed" },
        Dot80Mix: { pattern: "Dot 80", freqMode: "Mixed" },
        Dot160Mix: { pattern: "Dot 160", freqMode: "Mixed" }
    };

    const FREQ_MAP = {
        6: { single: 6, mixed: [6, 18] },
        7: { single: 7, mixed: [7, 14] },
        8: { single: 8, mixed: [8, 16] },
        13: { single: 13, mixed: [13, 26] },
        15: { single: 15, mixed: [15, 7.5] }
    };

    function generateDots(count, width, height, radius = 2.0, isPoisson = true) {
        const minDist = isPoisson ? (3.5 * radius + 1) : (2 * radius + 2);
        const pts = [];
        let attempts = 0;
        const maxAttempts = 100000;

        while (pts.length < count && attempts < maxAttempts) {
            const x = radius + Math.random() * (width - 2 * radius);
            const y = radius + Math.random() * (height - 2 * radius);
            let valid = true;
            for (let i = 0; i < pts.length; i++) {
                if (Math.hypot(x - pts[i].x, y - pts[i].y) < minDist) {
                    valid = false;
                    break;
                }
            }
            if (valid) pts.push({ x, y });
            attempts++;
        }
        return pts;
    }

    let dotCache = {
        "Dot 80": generateDots(80, 150, 120, 2.0, true),
        "Dot 160_Single": generateDots(160, 150, 120, 2.0, false),
        "Dot 160_Mixed": generateDots(160, 150, 120, 2.0, true)
    };
    let lastTrialKey = "";

    function refreshDotsIfNeeded(state, pattern, freqMode) {
        if (!state || state.phase !== "STIM") return;
        const key = `${state.trialIndex ?? ""}_${pattern}_${freqMode}`;
        if (key === lastTrialKey) return;
        lastTrialKey = key;

        if (pattern === "Dot 80") {
            dotCache["Dot 80"] = generateDots(80, 150, 120, 2.0, true);
        } else if (pattern === "Dot 160" && freqMode === "Mixed") {
            dotCache["Dot 160_Mixed"] = generateDots(160, 150, 120, 2.0, true);
        }
    }

    function renderFrame(ctx, rawW, rawH, state) {
        const canvas = ctx.canvas;
        const dpr = window.devicePixelRatio || 1;
        const rect = canvas.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
            const targetW = Math.round(rect.width * dpr);
            const targetH = Math.round(rect.height * dpr);
            if (canvas.width !== targetW || canvas.height !== targetH) {
                canvas.width = targetW;
                canvas.height = targetH;
            }
        }
        const w = canvas.width;
        const h = canvas.height;

        ctx.fillStyle = "rgb(128, 128, 128)";
        ctx.fillRect(0, 0, w, h);

        if (!state || state.phase === "CALIB_IDLE" || state.phase === "IDLE") {
            ctx.fillStyle = "#1E293B";
            ctx.font = `bold ${Math.round(18 * dpr)}px 'Noto Sans Thai', sans-serif`;
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.fillText("พร้อมสำหรับ Stim Calibration", w / 2, h / 2 - Math.round(12 * dpr));
            ctx.fillStyle = "#334155";
            ctx.font = `500 ${Math.round(13 * dpr)}px 'Noto Sans Thai', sans-serif`;
            ctx.fillText("กด Spacebar หรือคลิก 'เริ่ม Calibrate'", w / 2, h / 2 + Math.round(14 * dpr));
            return;
        }

        if (state.phase === "CALIB_RATING") {
            return;
        }

        const cs = state.calibStim || {};
        const cat = STIM_CATALOG[cs.stimId] || { pattern: state.pattern || "Checkerboard", freqMode: state.freqMode || "Fundamental" };
        const freqDef = FREQ_MAP[Number(cs.freqBase)] || { single: Number(cs.freqBase) || 7, mixed: [Number(cs.freqBase) || 7, (Number(cs.freqBase) || 7) * 2] };

        const pattern = cat.pattern;
        const freqMode = cat.freqMode;
        const isMixed = freqMode === "Mixed";
        refreshDotsIfNeeded(state, pattern, freqMode);

        const bw = Math.round(w * STIM_SIZE_RATIO);
        const bh = Math.round(bw * (ROWS / COLS));
        const bx = (w - bw) / 2;
        const by = (h - bh) / 2;
        const cellW = bw / COLS;
        const cellH = bh / ROWS;

        const cueNum = Number(state.cueDur);
        const cueDuration = (state.cueDur !== undefined && state.cueDur !== null && Number.isFinite(cueNum)) ? cueNum : 0;
        const isFlickering = state.phase === "STIM" && (state.elapsed || 0) >= cueDuration;

        // ใช้ state.elapsed โดยตรง (ตรงกับต้นฉบับ Python)
        const flickerTime = Math.max(0, state.elapsed || 0);
        const f1 = isMixed ? freqDef.mixed[0] : freqDef.single;
        const f2 = isMixed ? freqDef.mixed[1] : freqDef.single;

        const inv1 = isFlickering ? Math.floor(flickerTime * 2 * f1) % 2 === 1 : false;
        const inv2 = isFlickering ? Math.floor(flickerTime * 2 * f2) % 2 === 1 : false;

        if (pattern === "Checkerboard") {
            for (let r = 0; r < ROWS; r++) {
                for (let c = 0; c < COLS; c++) {
                    const isEven = (r + c) % 2 === 0;
                    const inv = isEven ? inv1 : inv2;
                    const isWhite = isEven ? !inv : inv;
                    ctx.fillStyle = isWhite ? "#ffffff" : "#000000";
                    ctx.fillRect(bx + c * cellW, by + r * cellH, Math.ceil(cellW), Math.ceil(cellH));
                }
            }
        } else if (pattern === "Dot 80" || pattern === "Dot 160") {
            const cacheKey = pattern === "Dot 80"
                ? "Dot 80"
                : (isMixed ? "Dot 160_Mixed" : "Dot 160_Single");
            const dots = dotCache[cacheKey];
            const half = dots.length / 2;
            const scaleX = bw / 150, scaleY = bh / 120;

            dots.forEach((pt, i) => {
                const isFirstHalf = i < half;
                const inv = isFirstHalf ? inv1 : inv2;
                // สีเริ่มต้นตรงต้นฉบับ Python: ครึ่งแรกดำ (!inv), ครึ่งหลังขาว (inv)
                const isWhite = isFirstHalf ? inv : !inv;
                ctx.fillStyle = isWhite ? "#ffffff" : "#000000";
                ctx.beginPath();
                ctx.arc(bx + pt.x * scaleX, by + pt.y * scaleY, Math.max(1.2, bw * 0.014), 0, Math.PI * 2);
                ctx.fill();
            });
            // กรอบสีเทารอบตัวกระตุ้นแบบจุด (ไม่กระพริบ) ให้เห็นขอบเขตเท่ากับ Checkerboard — เฉพาะ Stim Calibration
            const dprF = window.devicePixelRatio || 1;
            const lw = Math.max(2, Math.round(DOT_FRAME_WIDTH * dprF));
            const gap = Math.max(1, Math.round(2 * dprF));
            ctx.strokeStyle = DOT_FRAME_COLOR;
            ctx.lineWidth = lw;
            ctx.strokeRect(bx - gap - lw / 2, by - gap - lw / 2, bw + 2 * gap + lw, bh + 2 * gap + lw);
        }

        // ป้ายข้อความใต้กล่อง: แสดงเฉพาะความถี่ตัวแรกตามที่ต้องการ
        const fontSize = Math.max(12, Math.round(bh * 0.14));
        ctx.fillStyle = "#000000";
        ctx.font = `${fontSize}px 'Times New Roman', serif`;
        ctx.textAlign = "center";
        ctx.fillText(`${freqDef.single} Hz`, bx + bw / 2, by + bh + Math.round(fontSize * 1.3));
    }

    return { STIM_CATALOG, renderFrame };
})();

window.CalibStimulusEngine = CalibStimulusEngine;
window.renderStimulusFrame = function (ctx, w, h, state) {
    if (state && state.calibMode) {
        CalibStimulusEngine.renderFrame(ctx, w, h, state);
    } else if (typeof StimulusEngine !== "undefined") {
        StimulusEngine.renderFrame(ctx, w, h, state);
    }
};