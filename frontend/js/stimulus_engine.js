/**
 * js/stimulus_engine.js — ตัวกระตุ้นสำหรับ "การกระตุ้นจริง" (โหมดตรวจจับความล้า)
 * ปรับให้ตรงกับต้นฉบับ Python (SSVEP_6Stim_Python-main) ยกเว้นขนาดและป้ายความถี่
 * - ขนาด: ปรับตามความกว้างจออัตโนมัติ (STIM_SIZE_RATIO = 0.075)
 * - ป้ายความถี่: แสดงเฉพาะความถี่ตัวแรก (${t.single} Hz)
 * - สีเริ่มต้น Dot: ครึ่งแรกดำ, ครึ่งหลังขาว (ตรงต้นฉบับ)
 * - จังหวะ Cue: นับเฟสตั้งแต่เริ่ม Cue และแสดงผลสลับสีเมื่อพ้นช่วง Cue (ตรงต้นฉบับ)
 */
const StimulusEngine = (() => {
    const ROWS = 4, COLS = 5;
    const STIM_SIZE_RATIO = 0.075;   // ความกว้างตัวกระตุ้น = 7.5% ของความกว้างจอ (คงไว้ตามที่ต้องการ)
    const TARGETS = [
        { pos: "top-center", single: 7, mixed: [7, 14] },
        { pos: "center-right", single: 8, mixed: [8, 16] },
        { pos: "center-bottom", single: 13, mixed: [13, 26] },
        { pos: "center-left", single: 6, mixed: [6, 18] },
        { pos: "center", single: 15, mixed: [15, 7.5] }
    ];

    // แคตตาล็อก StimID (ตามไฟล์ Calibrate_Stim.xlsx) -> รูปแบบการเรนเดอร์ของ engine เดิม
    const STIM_CATALOG = {
        CBFun: { pattern: "Checkerboard", freqMode: "Fundamental", stimType: "Checkerboard", freqType: "Fundamental" },
        Dot80Fun: { pattern: "Dot 80", freqMode: "Fundamental", stimType: "Dot 80", freqType: "Fundamental" },
        Dot160Fun: { pattern: "Dot 160", freqMode: "Fundamental", stimType: "Dot 160", freqType: "Fundamental" },
        CBMix: { pattern: "Checkerboard", freqMode: "Mixed", stimType: "Checkerboard", freqType: "Mix" },
        Dot80Mix: { pattern: "Dot 80", freqMode: "Mixed", stimType: "Dot 80", freqType: "Mix" },
        Dot160Mix: { pattern: "Dot 160", freqMode: "Mixed", stimType: "Dot 160", freqType: "Mix" }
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
        "Dot 80": TARGETS.map(() => generateDots(80, 150, 120, 2.0, true)),
        "Dot 160_Single": TARGETS.map(() => generateDots(160, 150, 120, 2.0, false)),
        "Dot 160_Mixed": TARGETS.map(() => generateDots(160, 150, 120, 2.0, true))
    };

    let lastTrialKey = "";
    let lastPhase = "IDLE";

    // ฟังก์ชันจัดการ Fullscreen อัตโนมัติตามสถานะการกระตุ้น
    function syncFullscreen(canvas, currentPhase) {
        if (currentPhase === lastPhase) return;

        const isRunning = currentPhase && currentPhase !== "IDLE";
        const wasRunning = lastPhase && lastPhase !== "IDLE";

        if (isRunning && !wasRunning) {
            if (!document.fullscreenElement && canvas.requestFullscreen) {
                canvas.requestFullscreen().catch(err => console.warn("Fullscreen blocked:", err));
            }
        } else if (!isRunning && wasRunning) {
            if (document.fullscreenElement && document.exitFullscreen) {
                document.exitFullscreen().catch(err => console.warn("Exit fullscreen error:", err));
            }
        }
        lastPhase = currentPhase || "IDLE";
    }

    // รูปแบบ (pattern/freqMode) ที่ใช้จริงของแต่ละเป้าหมาย: perTarget (Personalized) > ค่ารวมเดิม
    function resolveTargetStyle(state, t) {
        const pt = state && state.perTarget ? state.perTarget[t.pos] : null;
        if (pt && pt.pattern) return { pattern: pt.pattern, freqMode: pt.freqMode || "Fundamental" };
        return { pattern: state ? state.pattern : undefined, freqMode: state ? state.freqMode : undefined };
    }

    function refreshDotsIfNeeded(state, styles) {
        if (!state || state.phase !== "STIM") return;
        const used = styles.filter(s => s.pattern === "Dot 80" || s.pattern === "Dot 160");
        if (used.length === 0) return;

        const styleKey = styles.map(s => `${s.pattern}/${s.freqMode}`).join("|");
        const currentKey = `${state.trialIndex ?? ""}_${state.targetPos}_${styleKey}`;
        if (currentKey !== lastTrialKey) {
            lastTrialKey = currentKey;

            if (used.some(s => s.pattern === "Dot 80")) {
                dotCache["Dot 80"] = TARGETS.map(() => generateDots(80, 150, 120, 2.0, true));
            }
            if (used.some(s => s.pattern === "Dot 160" && s.freqMode === "Mixed")) {
                dotCache["Dot 160_Mixed"] = TARGETS.map(() => generateDots(160, 150, 120, 2.0, true));
            }
        }
    }

    function getBoxXY(pos, w, h, bw, bh) {
        const marginX = w * 0.08;
        const marginY = h * 0.08;
        if (pos === "top-center") return [(w - bw) / 2, marginY];
        if (pos === "center-bottom") return [(w - bw) / 2, h - bh - marginY - h * 0.035];
        if (pos === "center-left") return [marginX, (h - bh) / 2];
        if (pos === "center-right") return [w - bw - marginX, (h - bh) / 2];
        return [(w - bw) / 2, (h - bh) / 2];
    }

    function renderFrame(ctx, rawW, rawH, state) {
        const canvas = ctx.canvas;
        const currentPhase = state ? state.phase : "IDLE";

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
        if (!state || state.phase === "IDLE") {
            ctx.fillStyle = "#1E293B";
            ctx.font = `bold ${Math.round(20 * dpr)}px 'Noto Sans Thai', sans-serif`;
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.fillText("กดปุ่ม Spacebar เพื่อขยายเต็มหน้าจอและเริ่มการกระตุ้น", w / 2, h / 2 - Math.round(14 * dpr));

            ctx.fillStyle = "#334155";
            ctx.font = `500 ${Math.round(14 * dpr)}px 'Noto Sans Thai', sans-serif`;
            ctx.fillText("หรือคลิกปุ่ม 'เริ่มการกระตุ้น' ที่หน้าจอควบคุมหลัก", w / 2, h / 2 + Math.round(16 * dpr));
            return;
        }

        // ช่วง Feedback = จอเทาเปล่า (กล่องผลแสดงทับ) — "+" แสดงเฉพาะช่วง Fixation ก่อนตัวกระตุ้น
        if (state.phase === "FEEDBACK") return;
        if (state.phase === "FIXATION") {
            const cx = w / 2, cy = h / 2, len = Math.min(w, h) * 0.035;
            ctx.strokeStyle = "#000000";
            ctx.lineWidth = Math.max(2, 2 * dpr);
            ctx.beginPath();
            ctx.moveTo(cx - len, cy); ctx.lineTo(cx + len, cy);
            ctx.moveTo(cx, cy - len); ctx.lineTo(cx, cy + len);
            ctx.stroke();
            return;
        }

        const drawList = TARGETS.map((t, idx) => ({ t, idx }));
        const styles = drawList.map(d => resolveTargetStyle(state, d.t));
        refreshDotsIfNeeded(state, styles);

        // ขนาดตัวกระตุ้น (สัดส่วนความกว้างจอ) — คงไว้ตามที่ต้องการ
        const bw = Math.round(w * STIM_SIZE_RATIO);
        const bh = Math.round(bw * (ROWS / COLS));
        const cellW = bw / COLS;
        const cellH = bh / ROWS;

        const cueNum = Number(state.cueDur);
        const cueDuration = (state.cueDur !== undefined && state.cueDur !== null && Number.isFinite(cueNum)) ? cueNum : 1.0;
        const isFlickering = state.phase === "STIM" && state.elapsed >= cueDuration;

        // ใช้ state.elapsed โดยตรง (ตรงกับต้นฉบับ Python ที่นับเวลาสลับสีไปพร้อมกับช่วง Cue)
        const flickerTime = Math.max(0, state.elapsed);

        drawList.forEach(({ t, idx }, di) => {
            const style = styles[di];
            const [bx, by] = getBoxXY(t.pos, w, h, bw, bh);
            const isMixed = style.freqMode === "Mixed";
            const f1 = isMixed ? t.mixed[0] : t.single;
            const f2 = isMixed ? t.mixed[1] : t.single;

            const inv1 = isFlickering ? Math.floor(flickerTime * 2 * f1) % 2 === 1 : false;
            const inv2 = isFlickering ? Math.floor(flickerTime * 2 * f2) % 2 === 1 : false;

            if (style.pattern === "Checkerboard") {
                for (let r = 0; r < ROWS; r++) {
                    for (let c = 0; c < COLS; c++) {
                        const isEven = (r + c) % 2 === 0;
                        const inv = isEven ? inv1 : inv2;
                        const isWhite = isEven ? !inv : inv;
                        ctx.fillStyle = isWhite ? "#ffffff" : "#000000";
                        ctx.fillRect(bx + c * cellW, by + r * cellH, Math.ceil(cellW), Math.ceil(cellH));
                    }
                }
            } else if (style.pattern === "Dot 80" || style.pattern === "Dot 160") {
                const cacheKey = style.pattern === "Dot 80"
                    ? "Dot 80"
                    : (isMixed ? "Dot 160_Mixed" : "Dot 160_Single");
                const dots = dotCache[cacheKey][idx];
                const half = dots.length / 2;
                const scaleX = bw / 150, scaleY = bh / 120;

                dots.forEach((pt, i) => {
                    const isFirstHalf = i < half;
                    const inv = isFirstHalf ? inv1 : inv2;
                    // สีเริ่มต้นตรงต้นฉบับ Python: ครึ่งแรกเป็นดำ (!inv), ครึ่งหลังเป็นขาว (inv)
                    const isWhite = isFirstHalf ? inv : !inv;
                    ctx.fillStyle = isWhite ? "#ffffff" : "#000000";
                    ctx.beginPath();
                    ctx.arc(bx + pt.x * scaleX, by + pt.y * scaleY, Math.max(1.2, bw * 0.014), 0, Math.PI * 2);
                    ctx.fill();
                });
            }

            // ป้ายข้อความใต้กล่อง: แสดงเฉพาะความถี่ตัวแรกตามที่ต้องการ
            const fontSize = Math.max(12, Math.round(bh * 0.14));
            ctx.fillStyle = "#000000";
            ctx.font = `${fontSize}px 'Times New Roman', serif`;
            ctx.textAlign = "center";
            const label = `${t.single} Hz`;
            ctx.fillText(label, bx + bw / 2, by + bh + Math.round(fontSize * 1.3));

            if (t.pos === state.targetPos) {
                ctx.strokeStyle = "rgb(0, 0, 255)";
                ctx.lineWidth = Math.max(2, 2 * dpr);
                ctx.strokeRect(bx - 3 * dpr, by - 3 * dpr, bw + 6 * dpr, bh + 6 * dpr);
            }
        });
    }

    return { TARGETS, STIM_CATALOG, renderFrame };
})();
window.StimulusEngine = StimulusEngine;