/**
 * js/frame_timing.js — ตรวจจังหวะเฟรมของจอผู้ถูกทดสอบระหว่างช่วงกระพริบ (ข้อ 12)
 *
 * ทำงานในหน้าต่างที่วาดตัวกระตุ้นจริง (subject_display.html) — เรียก FrameTiming.onFrame(ts, state)
 * ทุกครั้งหลังวาดเฟรม (ts = เวลา requestAnimationFrame) แล้วเมื่อจบช่วง STIM ของแต่ละ trial
 * จะสรุปผลและส่งให้หน้าจอหลัก (window.opener.FrameTimingSink) เพื่อแนบเข้ากับ log ของ trial นั้น
 *
 * ค่าที่วัด (เฉพาะช่วงที่ตัวกระตุ้นกระพริบจริง = phase STIM และ elapsed ≥ cueDur):
 *  - Refresh rate จริงของจอ = 1000 / median(ช่วงห่างระหว่างเฟรม)
 *  - เฟรมตก (dropped) = ช่วงห่าง > 1.5 × median -> นับจำนวนเฟรมที่หายไป round(gap/median) − 1
 *  - ความถี่กระพริบที่จอแสดงจริง = (จำนวนครั้งที่สีสลับ / 2) / เวลากระพริบ
 *    คำนวณด้วยสูตรเดียวกับ engine: inv = floor(elapsed · 2f) mod 2 ที่ "เวลาของเฟรมที่แสดงจริง"
 *  - จำนวนเฟรมต่อครึ่งรอบ (min–max) — เช่น 7 Hz บนจอ 60 Hz จะสลับ 4/5 เฟรม (ปกติ, เฉลี่ยยังเป็น 7 Hz)
 */
const FrameTiming = (() => {
    const ENGINE_TARGETS = [
        { pos: "top-center", single: 7, mixed: [7, 14] },
        { pos: "center-right", single: 8, mixed: [8, 16] },
        { pos: "center-bottom", single: 13, mixed: [13, 26] },
        { pos: "center-left", single: 6, mixed: [6, 18] },
        { pos: "center", single: 15, mixed: [15, 7.5] }
    ];
    const CALIB_MAP = { 6: [6, 18], 7: [7, 14], 8: [8, 16], 13: [13, 26], 15: [15, 7.5] };

    let cur = null;          // trial ที่กำลังวัด
    const history = [];      // ผลย้อนหลัง (สูงสุด 400 trial)

    function keyOf(s) {
        return `${s.calibMode ? "calib" : "exp"}|${s.trialIndex ?? ""}|${s.phaseStartEpoch ?? ""}`;
    }

    // ความถี่ที่แสดงบนจอใน trial นี้ (ต่อเป้าหมาย) -> [{pos, freqs:[f1,f2], isTarget}]
    function displayedFreqs(s) {
        if (s.calibMode) {
            const cs = s.calibStim || {};
            const fb = Number(cs.freqBase) || 7;
            const mixed = String(cs.stimId || "").endsWith("Mix");
            const pair = CALIB_MAP[fb] || [fb, fb * 2];
            return [{ pos: "center", freqs: mixed ? pair : [fb], isTarget: true }];
        }
        return ENGINE_TARGETS.map(t => {
            const pt = s.perTarget ? s.perTarget[t.pos] : null;
            const mode = (pt && pt.freqMode) || s.freqMode || "Fundamental";
            const mixed = mode === "Mixed";
            return { pos: t.pos, freqs: mixed ? t.mixed : [t.single], isTarget: t.pos === s.targetPos };
        });
    }

    function start(s) {
        const targets = displayedFreqs(s);
        const fset = [...new Set(targets.flatMap(t => t.freqs))];
        cur = {
            key: keyOf(s), kind: s.calibMode ? "calib" : "exp", trialIndex: s.trialIndex,
            stimId: s.calibMode ? (s.calibStim || {}).stimId : null,
            targets, freqs: fset, ts: [], el: [],
            last: {}, flips: {}, lastFlipFrame: {}, firstFlipTs: {}, lastFlipTs: {}, runMin: {}, runMax: {},
            startedAt: new Date().toISOString()
        };
        fset.forEach(f => { cur.flips[f] = 0; cur.runMin[f] = Infinity; cur.runMax[f] = 0; });
    }

    function median(a) {
        if (!a.length) return NaN;
        const b = [...a].sort((x, y) => x - y), m = b.length >> 1;
        return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2;
    }
    const r3 = v => (Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null);

    function finish() {
        if (!cur) return null;
        const c = cur; cur = null;
        if (c.ts.length < 10) return null;
        const iv = [];
        for (let i = 1; i < c.ts.length; i++) iv.push(c.ts[i] - c.ts[i - 1]);
        const med = median(iv);
        const mean = iv.reduce((a, b) => a + b, 0) / iv.length;
        const sd = Math.sqrt(iv.reduce((a, b) => a + (b - mean) ** 2, 0) / iv.length);
        let dropped = 0, lateFrames = 0;
        iv.forEach(g => { if (g > 1.5 * med) { lateFrames++; dropped += Math.max(1, Math.round(g / med) - 1); } });
        const flickerS = (c.ts[c.ts.length - 1] - c.ts[0]) / 1000;
        const eff = {}, halfFrames = {};
        c.freqs.forEach(f => {
            // ความถี่จริง = (จำนวนครึ่งรอบระหว่างการสลับครั้งแรกถึงครั้งสุดท้าย / 2) / ช่วงเวลานั้น
            const span = (c.lastFlipTs[f] - c.firstFlipTs[f]) / 1000;
            eff[f] = c.flips[f] >= 3 && span > 0 ? r3((c.flips[f] - 1) / 2 / span) : null;
            halfFrames[f] = Number.isFinite(c.runMin[f]) ? `${c.runMin[f]}–${c.runMax[f]}` : "";
        });
        const tgt = c.targets.find(t => t.isTarget) || c.targets[0];
        const tgtF = tgt ? tgt.freqs[0] : null;
        let maxErr = 0;
        c.freqs.forEach(f => { if (eff[f] !== null) maxErr = Math.max(maxErr, Math.abs(eff[f] - f)); });
        const rep = {
            kind: c.kind, trialIndex: c.trialIndex, trialNum: Number.isFinite(Number(c.trialIndex)) ? Number(c.trialIndex) + 1 : null,
            stimId: c.stimId, startedAt: c.startedAt,
            frames: c.ts.length, flickerSec: r3(flickerS),
            refreshHz: r3(1000 / med), meanFrameMs: r3(mean), sdFrameMs: r3(sd), maxFrameMs: r3(Math.max(...iv)),
            lateFrames, droppedFrames: dropped, droppedPct: r3(100 * dropped / (c.ts.length + dropped)),
            targetFreqHz: tgtF, targetEffHz: tgtF !== null ? eff[tgtF] : null,
            targetHalfCycleFrames: tgtF !== null ? halfFrames[tgtF] : "",
            maxFreqErrHz: r3(maxErr), effHz: eff, halfCycleFrames: halfFrames,
            screen: `${screen.width}x${screen.height}@${window.devicePixelRatio || 1}x`
        };
        history.push(rep); if (history.length > 400) history.shift();
        try {
            const op = (window.opener && !window.opener.closed) ? window.opener : null;
            const sink = op ? op.FrameTimingSink : window.FrameTimingSink;
            if (sink && typeof sink.push === "function") sink.push(rep);
        } catch (e) { }
        return rep;
    }

    // เรียกหลังวาดทุกเฟรม: ts = timestamp จาก requestAnimationFrame, s = state ที่ใช้วาดเฟรมนี้
    function onFrame(ts, s) {
        const cueNum = Number(s && s.cueDur);
        const cue = Number.isFinite(cueNum) ? cueNum : (s && s.calibMode ? 0 : 1.0);
        const flickering = s && s.isRunning && s.phase === "STIM" && Number(s.elapsed) >= cue;
        if (!flickering) { if (cur) finish(); return; }
        if (cur && cur.key !== keyOf(s)) finish();
        if (!cur) start(s);
        const t = Math.max(0, Number(s.elapsed) || 0);
        const fi = cur.ts.length;
        cur.ts.push(ts); cur.el.push(t);
        cur.freqs.forEach(f => {
            const inv = Math.floor(t * 2 * f) % 2;
            if (cur.last[f] === undefined) { cur.last[f] = inv; cur.lastFlipFrame[f] = null; return; }
            if (inv !== cur.last[f]) {
                cur.flips[f]++;
                if (cur.firstFlipTs[f] === undefined) cur.firstFlipTs[f] = ts;
                cur.lastFlipTs[f] = ts;
                if (cur.lastFlipFrame[f] !== null) {
                    const run = fi - cur.lastFlipFrame[f];
                    cur.runMin[f] = Math.min(cur.runMin[f], run); cur.runMax[f] = Math.max(cur.runMax[f], run);
                }
                cur.lastFlipFrame[f] = fi; cur.last[f] = inv;
            }
        });
    }

    return { onFrame, finish, history, _displayedFreqs: displayedFreqs };
})();
window.FrameTiming = FrameTiming;

/**
 * FrameTimingSink — อยู่ในหน้าจอหลัก รับผลจากจอผู้ถูกทดสอบ แล้วให้ log ของ trial ดึงไปแนบ
 *   FrameTimingSink.take(kind, trialIndex) -> ผลของ trial นั้น (หรือ null)
 */
window.FrameTimingSink = window.FrameTimingSink || (() => {
    const buf = [];
    const waiting = [];   // log ที่สร้างก่อนผลเฟรมมาถึง -> เติมให้เมื่อ push เข้ามา
    const sink = {
        push(rep) {
            const wi = waiting.findIndex(w => w.kind === rep.kind && String(w.trialIndex) === String(rep.trialIndex));
            if (wi >= 0) { const w = waiting.splice(wi, 1)[0]; Object.assign(w.obj, sink.flat(rep)); if (w.cb) try { w.cb(rep); } catch (e) { } return; }
            buf.push(rep); if (buf.length > 50) buf.shift();
        },
        // แนบผลให้ obj (log ของ trial): ถ้ามีแล้วแนบทันที ไม่งั้นรอ (สูงสุด 30 trial)
        attach(kind, trialIndex, obj, cb) {
            const rep = sink.take(kind, trialIndex);
            Object.assign(obj, sink.flat(rep));
            if (!rep) { waiting.push({ kind, trialIndex, obj, cb }); if (waiting.length > 30) waiting.shift(); }
            else if (cb) try { cb(rep); } catch (e) { }
        },
        take(kind, trialIndex) {
            for (let i = buf.length - 1; i >= 0; i--) {
                const r = buf[i];
                if (r.kind === kind && String(r.trialIndex) === String(trialIndex)) { buf.splice(i, 1); return r; }
            }
            return null;
        },
        // แปลงเป็นฟิลด์แบน ๆ สำหรับ log / Excel
        flat(rep) {
            if (!rep) return { ftRefreshHz: null, ftFrames: null, ftDroppedFrames: null, ftDroppedPct: null,
                ftMaxFrameMs: null, ftTargetFreqHz: null, ftTargetEffHz: null, ftTargetHalfCycleFrames: "",
                ftMaxFreqErrHz: null, ftEffHz: "", ftNote: "ไม่มีข้อมูลเฟรม (ไม่ได้เปิดจออาสาสมัครแยก)" };
            return {
                ftRefreshHz: rep.refreshHz, ftFrames: rep.frames, ftDroppedFrames: rep.droppedFrames,
                ftDroppedPct: rep.droppedPct, ftMaxFrameMs: rep.maxFrameMs, ftTargetFreqHz: rep.targetFreqHz,
                ftTargetEffHz: rep.targetEffHz, ftTargetHalfCycleFrames: rep.targetHalfCycleFrames,
                ftMaxFreqErrHz: rep.maxFreqErrHz,
                ftEffHz: Object.entries(rep.effHz || {}).map(([f, v]) => `${f}:${v}`).join(" | "),
                ftNote: rep.droppedPct > 1 ? "เฟรมตกเกิน 1% — ความถี่อาจคลาดเคลื่อน" : ""
            };
        }
    };
    return sink;
})();
