const StimCalibration = (() => {
    const FREQ_BASES = [6, 7, 8, 13, 15];
    const HARMONICS = { 6: 18, 7: 14, 8: 16, 13: 26, 15: 7.5 };
    const STIM_ORDER = [
        ["CBFun", "Checkerboard", "Fundamental"],
        ["Dot80Fun", "Dot 80", "Fundamental"],
        ["Dot160Fun", "Dot 160", "Fundamental"],
        ["CBMix", "Checkerboard", "Mix"],
        ["Dot80Mix", "Dot 80", "Mix"],
        ["Dot160Mix", "Dot 160", "Mix"]
    ];
    const STIM_IDS = STIM_ORDER.map(s => s[0]);
    const FREQ_POS = { 6: "center-left", 7: "top-center", 8: "center-right", 13: "center-bottom", 15: "center" };
    const STIM_SEC = 6.0;
    const DEFAULT_DELTA = 0.1;

    // ------------------------------------------------------------------ helpers
    const fmtNum = (x) => (Number.isInteger(Number(x)) ? String(Number(x)) : String(Number(x)));
    const stimFreqLabel = (fb, ft) => ft === "Mix" ? `${fmtNum(fb)} + ${fmtNum(HARMONICS[fb])}` : fmtNum(fb);
    const esc = (s) => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    const baseUrl = () => (typeof getBackendBaseUrl === "function" ? getBackendBaseUrl() : "");

    function buildTrialPlan() {
        const plan = [];
        let tr = 1;
        FREQ_BASES.forEach(fb => {
            STIM_ORDER.forEach(([id, stimType, freqType]) => {
                plan.push({
                    TrID: tr++, StimID: id, Stim_type: stimType, Freq_type: freqType, Freq_base: fb,
                    Freq_harmonic: freqType === "Mix" ? HARMONICS[fb] : null,
                    Stim_Frequency: stimFreqLabel(fb, freqType),
                    preference: null, rating_rt_ms: null, target_psd: null, psd_threshold: null,
                    psd_0_2: null, psd_2_4: null, psd_4_6: null, pred_label: null, noise_psd: null, snr: null, class_scores: null,
                    exclude: false, attempts: 0, recorded_at: null, source: null, data_gap: false, max_gap_s: null
                });
            });
        });
        return plan;
    }

    // ------------------------------------------- decision logic (= calibration_logic.py)
    function num(v) {
        if (v === null || v === undefined || v === "" || typeof v === "boolean") return null;
        const f = Number(v);
        return Number.isFinite(f) ? f : null;
    }
    function pref(v) {
        const f = num(v);
        return f !== null && f >= 1 && f <= 5 ? f : null;
    }
    const round10 = (x) => parseFloat(x.toFixed(10));
    // เกณฑ์ ก. (= calibration_logic.null_threshold): เทียบกับ Trial อื่นของคนเดียวกันที่ไม่ได้กระตุ้นความถี่นั้น
    const Z_MIN = 2.0, Z_MIN_NULL = 8, HARM_GUARD_HZ = 0.6, N_HARM = 3, FR_LO = 4.0, FR_HI = 45.0;
    const classKey = (t) => (t.Freq_type === "Mix" ? "M" : "F") + fmtNum(num(t.Freq_base) || 0);
    const comps = (t) => t.Freq_type === "Mix" ? [num(t.Freq_base), Number(HARMONICS[t.Freq_base])] : [num(t.Freq_base)];
    const harmonics = (cs) => cs.flatMap(c => [1, 2, 3].slice(0, N_HARM).map(h => c * h)).filter(x => x >= FR_LO && x <= FR_HI);
    function nullThreshold(t, trials) {
        const key = classKey(t);
        let e = num(t.target_psd);
        const own = num((t.class_scores || {})[key]);
        if (own !== null) e = own;
        const hT = harmonics(comps(t));
        const vals = [];
        trials.forEach(u => {
            if (u === t || u.exclude || num(u.Freq_base) === num(t.Freq_base)) return;
            const v = num((u.class_scores || {})[key]);
            if (v === null || v <= 0) return;
            const hU = harmonics(comps(u));
            if (hT.some(x => hU.some(y => Math.abs(x - y) < HARM_GUARD_HZ))) return;
            vals.push(Math.log(v));
        });
        const out = { psd_threshold: null, z: null, n_null: vals.length };
        if (vals.length < Z_MIN_NULL) return out;
        const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
        const sd = Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / (vals.length - 1));
        if (!(sd > 0)) return out;
        out.psd_threshold = Math.round(Math.exp(mean + Z_MIN * sd) * 1e6) / 1e6;
        if (e !== null && e > 0) out.z = Math.round(((Math.log(e) - mean) / sd) * 1e4) / 1e4;
        return out;
    }
    // สำเนาสำรองในเบราว์เซอร์แยกตามทีม (รหัสอาสาสมัครเดียวกันในสองทีมไม่ปนกัน)
    function teamKey() { return (window.AuthUI && AuthUI.me && AuthUI.me.current_team_id) || "0"; }
    // เกณฑ์ Pass ที่ใช้ตัดสิน (= calibration_logic.PASS_METHOD) — อ่านจาก /api/calibration/config
    let PASS_METHOD = "z", SNR_MIN = 2.5;
    function snrThreshold(t) {
        const noise = num(t.noise_psd), e = num(t.target_psd);
        let snr = num(t.snr);
        if (snr === null && e !== null && noise) snr = Math.round((e / noise) * 1e4) / 1e4;
        return { psd_threshold: noise !== null && noise > 0 ? Math.round(SNR_MIN * noise * 1e6) / 1e6 : null, snr };
    }
    function detectionStatus(t, threshold) {
        if (t.exclude) return "Excluded";
        const e = num(t.target_psd), f = threshold === undefined ? num(t.psd_threshold) : num(threshold);
        if (e === null || f === null || e < 0 || f <= 0) return "";
        return e >= f ? "Pass" : "No Detection";
    }
    function deltaAgainst(v, mx) {
        if (mx === null || mx === undefined || mx <= 0) return null;
        return Math.max(0, round10(1 - v / mx));
    }
    function decide(cands, valKey, delta, complete, anyValid) {
        if (!complete) return "";
        if (!anyValid) return "Recalibrate";
        const within = cands.filter(c => c._d !== null && c._d <= delta);
        if (within.some(c => pref(c.preference) === null)) return "รอ Preference";
        if (within.length === 0) return "";
        const bestPref = Math.max(...within.map(c => pref(c.preference)));
        const top = within.filter(c => pref(c.preference) === bestPref);
        const bestVal = Math.max(...top.map(c => num(c[valKey])));
        const ties = top.filter(c => num(c[valKey]) === bestVal).map(c => c.StimID);
        return ties.length === 1 ? ties[0] : "Retest: " + ties.join(" / ");
    }
    // Recalibrate สูงสุด MAX_RECAL_ROUNDS รอบ -> ยังไม่มี Pass = Fallback (= calibration_logic.py)
    let MAX_RECAL_ROUNDS = 2, FALLBACK_WEAK_Z = 1.0, FALLBACK_WEAK_SNR = 1.2;
    function measurements(t) {
        const h = (Array.isArray(t.history) ? t.history : []).filter(m => m && typeof m === "object");
        return h.length ? h : [{ target_psd: t.target_psd, class_scores: t.class_scores, snr: t.snr, noise_psd: t.noise_psd }];
    }
    function meanMetric(t, trials, method = PASS_METHOD) {
        const vals = [];
        measurements(t).forEach(m => {
            const u = { ...t, target_psd: m.target_psd, class_scores: m.class_scores, snr: m.snr, noise_psd: m.noise_psd };
            const v = method === "snr" ? snrThreshold(u).snr : (u.class_scores ? nullThreshold(u, trials).z : null);
            if (v !== null && v !== undefined && Number.isFinite(Number(v))) vals.push(Number(v));
        });
        return { mean: vals.length ? Math.round(vals.reduce((a, b) => a + b, 0) / vals.length * 1e4) / 1e4 : null, n: vals.length };
    }
    function recalRounds(group) {
        const live = group.filter(t => !t.exclude);
        const g = live.length ? live : group;
        if (!g.length) return 0;
        return Math.max(0, Math.min(...g.map(t => Math.trunc(num(t.attempts) || 0))) - 1);
    }
    function fallbackPick(group, trials, delta) {
        const method = PASS_METHOD;
        const cands = [];
        group.forEach(t => {
            if (t.exclude) return;
            const mm = meanMetric(t, trials, method);
            if (mm.mean === null) return;
            const sn = meanMetric(t, trials, "snr").mean;
            cands.push({ t, m: mm.mean, n: mm.n, snr: sn === null ? -Infinity : sn });
        });
        if (!cands.length) return null;
        const top = Math.max(...cands.map(c => c.m));
        const within = cands.filter(c => (top > 0 && 1 - c.m / top <= delta + 1e-12) || c.m === top);
        if (within.some(c => pref(c.t.preference) === null)) return { status: "รอ Preference" };
        const bestPref = Math.max(...within.map(c => pref(c.t.preference)));
        // เหมือน Python max(key=(snr, m)): ตัวแรกที่ค่าสูงสุด
        let pick = null;
        within.filter(c => pref(c.t.preference) === bestPref).forEach(c => {
            if (!pick || c.snr > pick.snr || (c.snr === pick.snr && c.m > pick.m)) pick = c;
        });
        const weakAt = method === "snr" ? FALLBACK_WEAK_SNR : FALLBACK_WEAK_Z;
        return { status: pick.t.StimID, stim: pick.t.StimID, metric: method, mean: pick.m, n_measure: pick.n,
            weak: pick.m < weakAt, weak_threshold: weakAt,
            ranking: [...cands].sort((a, b) => b.m - a.m).map(c => ({ StimID: c.t.StimID, mean: c.m, n: c.n })) };
    }
    function evaluateParticipant(trials, delta = DEFAULT_DELTA, locks = null) {
        const rows = {}, best = {}, recal = {}, fallback = {};
        const thr = {};
        trials.forEach(t => {
            const zt = t.class_scores ? nullThreshold(t, trials)
                : { psd_threshold: num(t.psd_threshold), z: null, n_null: 0, legacy: true };
            const st = snrThreshold(t);
            const active = PASS_METHOD === "snr" ? st : zt;
            thr[t.TrID] = { ...zt, psd_threshold: active.psd_threshold, snr: st.snr,
                pass_z: detectionStatus(t, zt.psd_threshold === null ? -1 : zt.psd_threshold),
                pass_snr: detectionStatus(t, st.psd_threshold === null ? -1 : st.psd_threshold) };
        });
        FREQ_BASES.forEach(fb => {
            const group = trials.filter(t => Number(t.Freq_base) === fb);
            const stat = {};
            group.forEach(t => { const f = thr[t.TrID].psd_threshold; stat[t.TrID] = detectionStatus(t, f === null ? -1 : f); });
            const passed = group.filter(t => stat[t.TrID] === "Pass");
            const mx = passed.length ? Math.max(...passed.map(t => num(t.target_psd))) : null;
            const cands = [];
            group.forEach(t => {
                const d = stat[t.TrID] === "Pass" ? deltaAgainst(num(t.target_psd), mx) : null;
                const th = thr[t.TrID];
                rows[t.TrID] = { detection_status: stat[t.TrID], delta_psd: d,
                    psd_threshold: th.psd_threshold, z: th.z, n_null: th.n_null,
                    snr: th.snr, pass_snr: th.pass_snr, pass_z: th.pass_z, pass_method: PASS_METHOD };
                if (stat[t.TrID] === "Pass") cands.push({ ...t, _d: d });
            });
            const complete = Object.values(stat).filter(s => s === "Pass" || s === "No Detection" || s === "Excluded").length >= 6;
            best[fb] = decide(cands, "target_psd", delta, complete, passed.length > 0);
            group.forEach(t => { const mm = meanMetric(t, trials); rows[t.TrID].metric_mean = mm.mean; rows[t.TrID].n_measure = mm.n; });
            const rounds = recalRounds(group);
            recal[fb] = { rounds, max: MAX_RECAL_ROUNDS, left: Math.max(0, MAX_RECAL_ROUNDS - rounds) };
            if (best[fb] === "Recalibrate" && rounds >= MAX_RECAL_ROUNDS) {
                const fk = fallbackPick(group, trials, delta);
                if (fk) {
                    best[fb] = fk.status;
                    if (fk.stim) { const { status, ...rest } = fk; fallback[fb] = rest; }
                }
            }

            const live = group.filter(t => !t.exclude);
            [["psd_0_2", "delta_psd_2s"], ["psd_2_4", "delta_psd_4s"], ["psd_4_6", "delta_psd_6s"]].forEach(([key, out]) => {
                const vals = live.map(t => num(t[key])).filter(v => v !== null);
                const m = vals.length ? Math.max(...vals) : null;
                group.forEach(t => {
                    const v = num(t[key]);
                    rows[t.TrID][out] = (t.exclude || v === null || v < 0) ? null : deltaAgainst(v, m);
                });
            });
        });
        // ความถี่ที่ล็อกแล้ว (= calibration_logic.py): ใช้ StimID และผลราย Trial ตามที่ล็อกไว้
        const locked = {};
        Object.entries(locks || {}).forEach(([key, lk]) => {
            const fb = Number(key);
            if (!FREQ_BASES.includes(fb) || !lk || !STIM_IDS.includes(lk.stim)) return;
            best[fb] = lk.stim;
            locked[fb] = lk.locked_at || "";
            if (fallback[fb] && fallback[fb].stim !== lk.stim) delete fallback[fb];
            const snap = lk.rows || {};
            trials.filter(t => Number(t.Freq_base) === fb).forEach(t => {
                const r = snap[String(t.TrID)];
                if (r && typeof r === "object") rows[t.TrID] = { ...(rows[t.TrID] || {}), ...r, locked: true };
            });
        });
        // Best Stim ที่ใช้จริง = เกณฑ์ ก. (z-score) บนหน้าต่าง 0–6 s
        return { rows, best, final: { ...best }, locked, fallback, recal };
    }
    const isFinalStim = (v) => STIM_IDS.includes(v);

    // ------------------------------------------------------------- ลำดับ Trial แบบสุ่ม
    // สุ่มลำดับทั้ง 30 Trials แยกรายคน (ไม่ให้ความถี่เดียวกันติดกัน) เพื่อไม่ให้ความล้า/การเปลี่ยนแปลงของสัญญาณ
    // ระหว่าง Calibrate ปนกับความถี่หรือรูปแบบ และให้ null ของ z กระจายทั่วทั้งช่วงเวลา
    function shuffled(a) {
        const b = [...a];
        for (let i = b.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [b[i], b[j]] = [b[j], b[i]];
        }
        return b;
    }
    function randomOrder(ids, prevFb = null) {
        const fbOf = id => Number(trialById(id)?.Freq_base);
        if (new Set(ids.map(fbOf)).size <= 1) return shuffled(ids);   // วัดซ้ำความถี่เดียว: สุ่มธรรมดา
        // สุ่มทีละตัวจากความถี่ที่ไม่ซ้ำกับตัวก่อนหน้า (ความถี่ที่เหลือมากมีโอกาสสูงกว่า เพื่อไม่ให้ตันตอนท้าย)
        for (let attempt = 0; attempt < 200; attempt++) {
            const pools = {};
            shuffled(ids).forEach(id => { (pools[fbOf(id)] = pools[fbOf(id)] || []).push(id); });
            const out = [];
            let prev = prevFb, dead = false;
            while (out.length < ids.length) {
                const rem = ids.length - out.length;
                const fbs = Object.keys(pools).map(Number).filter(fb => pools[fb].length && fb !== prev);
                if (!fbs.length) { dead = true; break; }
                // ถ้าความถี่ใดเหลือเกินครึ่ง ต้องเลือกตัวนั้น ไม่งั้นจะวางไม่ได้
                const forced = fbs.find(fb => pools[fb].length > Math.floor(rem / 2));
                let pick = forced;
                if (pick === undefined) {
                    const tot = fbs.reduce((a, fb) => a + pools[fb].length, 0);
                    let r = Math.random() * tot;
                    pick = fbs.find(fb => (r -= pools[fb].length) < 0) ?? fbs[fbs.length - 1];
                }
                out.push(pools[pick].pop());
                prev = pick;
            }
            if (!dead) return out;
        }
        return shuffled(ids);
    }
    function ensureTrialOrder() {
        const s = S();
        const all = s.trials.map(t => t.TrID);
        const valid = Array.isArray(s.trialOrder) && s.trialOrder.length === all.length
            && all.every(id => s.trialOrder.includes(id));
        if (!valid) s.trialOrder = randomOrder(all);
        return s.trialOrder;
    }
    function nextMeasureSeq() {
        const s = S();
        let mx = 0;
        s.trials.forEach(t => {
            mx = Math.max(mx, Number(t.last_seq) || 0);
            (t.history || []).forEach(h => { mx = Math.max(mx, Number(h.seq) || 0); });
        });
        return mx + 1;
    }

    // ------------------------------------------------------------------ state
    function S() {
        if (!state.stimCalibration) {
            state.stimCalibration = {
                participantId: "", delta: DEFAULT_DELTA, trials: buildTrialPlan(),
                locks: {}, round1Done: false, trialOrder: null,
                evaluation: null, excel: null, simulate: false, saveState: "idle"
            };
        }
        return state.stimCalibration;
    }
    function evalLocal() {
        const s = S();
        s.evaluation = evaluateParticipant(s.trials, s.delta, s.locks);
        return s.evaluation;
    }

    // ------------------------------------------------- ล็อก Best Stim หลังครบ 30 Trials รอบแรก
    //  - ล็อกเมื่อทำครบ 30 Trials ครั้งแรก (เฉพาะความถี่ที่ได้ Best Stim แล้ว) และทุกครั้งที่จบการวัดซ้ำหลังจากนั้น
    //  - ความถี่ที่ล็อกแล้วไม่เปลี่ยนเมื่อ Calibrate ความถี่อื่นใหม่ หรือเปลี่ยน δ
    //  - ปลดล็อก: ↻ วัดซ้ำ Trial ของความถี่นั้น (ยืนยันก่อน) / แก้ Preference หรือ "ไม่พิจารณา" / Calibrate ใหม่ทั้งหมด
    function isLocked(fb) { return Boolean(S().locks && S().locks[String(fb)]); }
    function lockFinals() {
        const s = S();
        if (!s.round1Done && doneCount() >= 30) s.round1Done = true;
        if (!s.round1Done) return [];
        const ev = evalLocal();
        const newly = [];
        FREQ_BASES.forEach(fb => {
            if (isLocked(fb) || !isFinalStim(ev.final[fb])) return;
            const rows = {};
            s.trials.filter(t => Number(t.Freq_base) === fb).forEach(t => { rows[String(t.TrID)] = { ...(ev.rows[t.TrID] || {}) }; });
            const d = new Date(), p2 = (x) => String(x).padStart(2, "0");   // เวลาเครื่อง (ไม่ใช่ UTC)
            const localIso = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}T${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
            s.locks[String(fb)] = { stim: ev.final[fb], locked_at: localIso, rows };
            newly.push(fb);
        });
        if (newly.length) evalLocal();
        return newly;
    }
    function unlock(fb) {
        const s = S();
        if (!isLocked(fb)) return false;
        delete s.locks[String(fb)];
        return true;
    }
    function trialById(id) { return S().trials.find(t => t.TrID === Number(id)); }
    function doneCount() {
        return S().trials.filter(t => t.attempts > 0 && pref(t.preference) !== null).length;
    }

    // ------------------------------------------------------------------ backend I/O
    let saveTimer = null;
    let saveSeq = 0;
    function scheduleSave(delayMs = 600) {
        const s = S();
        if (!s.participantId) return;
        s.saveState = "dirty";
        try { localStorage.setItem(`ssvep_stimcal_t${teamKey()}_${s.participantId}`, JSON.stringify({ trials: s.trials })); } catch (e) { }
        clearTimeout(saveTimer);
        saveTimer = setTimeout(saveNow, delayMs);
        renderPanel();
    }
    async function saveNow() {
        const s = S();
        if (!s.participantId) return;
        const seq = ++saveSeq;
        s.saveState = "saving";
        renderStatusChips();
        try {
            const res = await fetch(`${baseUrl()}/api/calibration/participant/${encodeURIComponent(s.participantId)}`, {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    subject: { age: state.subject?.age, gender: state.subject?.gender },
                    trials: s.trials, locks: s.locks || {}, round1_done: Boolean(s.round1Done),
                    trial_order: Array.isArray(s.trialOrder) ? s.trialOrder : null
                })
            });
            if (!res.ok) throw new Error(await res.text());
            const data = await res.json();
            if (seq !== saveSeq) return;
            s.excel = data.excel;
            s.saveState = "saved";
            pollExcelStatus();
        } catch (err) {
            console.warn("[StimCal] save failed", err);
            if (seq === saveSeq) s.saveState = "error";
        }
        renderStatusChips();
    }
    let excelPollTimer = null;
    function pollExcelStatus(tries = 12) {
        clearTimeout(excelPollTimer);
        excelPollTimer = setTimeout(async () => {
            try {
                const r = await fetch(`${baseUrl()}/api/calibration/excel-status`);
                if (r.ok) S().excel = await r.json();
            } catch (e) { }
            renderStatusChips();
            const st = S().excel?.state;
            if ((st === "writing" || st === "pending" || st === "error") && tries > 1) {
                pollExcelStatus(st === "writing" ? tries - 1 : 2); // pending: ตรวจซ้ำเรื่อย ๆ จนกว่าจะเขียนได้
            }
        }, 1000);
    }

    async function loadParticipant(pid) {
        const s = S();
        Object.assign(s, { participantId: pid, trials: buildTrialPlan(), locks: {}, round1Done: false, trialOrder: null, evaluation: null, saveState: "idle" });
        try {
            const res = await fetch(`${baseUrl()}/api/calibration/participant/${encodeURIComponent(pid)}`);
            if (res.ok) {
                const data = await res.json();
                s.delta = Number(data.delta ?? DEFAULT_DELTA);
                s.excel = data.excel;
                s.simulate = Boolean(data.simulate);
                if (data.record) {
                    const byId = {};
                    (data.record.trials || []).forEach(t => { byId[t.TrID] = t; });
                    s.trials = s.trials.map(t => ({ ...t, ...(byId[t.TrID] || {}) }));
                    s.locks = (data.record.locks && typeof data.record.locks === "object") ? data.record.locks : {};
                    s.round1Done = Boolean(data.record.round1_done);
                    s.trialOrder = Array.isArray(data.record.trial_order) ? data.record.trial_order.map(Number) : null;
                    s.saveState = "saved";
                    if (doneCount() > 0) showToastSafe(`โหลดผล Stim Calibration เดิมของ ${pid} (${doneCount()} / 30 Trials)`);
                }
            }
        } catch (err) {
            // ใช้สำเนาสำรองในเครื่องหากติดต่อ backend ไม่ได้
            try {
                const bk = JSON.parse(localStorage.getItem(`ssvep_stimcal_t${teamKey()}_${pid}`) || "null");
                if (bk && bk.trials) { s.trials = bk.trials; s.saveState = "error"; }
            } catch (e) { }
        }
        evalLocal();
        syncPersonalizedFromResult(false);
        // โหมด Calibrate ก่อนการกระตุ้น: ถ้าเคย Calibrate ครบแล้ว ใช้ผลเดิมกับการกระตุ้นจริงทันที
        if (isCalibrateFirst() && !state.personalizedStim) applyPersonalized(true);
        renderPanel();
    }
    async function setDelta(value) {
        const s = S();
        const d = Number(value) / 100;
        if (!Number.isFinite(d) || d < 0 || d > 1) { showToastSafe("δ ต้องอยู่ระหว่าง 0–100%"); renderPanel(); return; }
        s.delta = d;
        evalLocal();
        syncPersonalizedFromResult(true);
        renderPanel();
        try {
            const res = await fetch(`${baseUrl()}/api/calibration/delta`, {
                method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ delta: d })
            });
            if (!res.ok) throw new Error(await res.text());
            const data = await res.json();
            s.excel = data.excel;
            pollExcelStatus();
            const others = (data.changes || []).filter(c => c.participant_id !== s.participantId);
            const pids = [...new Set(others.map(c => c.participant_id))];
            showToastSafe(pids.length
                ? `ปรับ δ = ${(d * 100).toFixed(1)}% แล้ว • Best Stim ของคนอื่นเปลี่ยน: ${pids.join(", ")}`
                : `ปรับ δ = ${(d * 100).toFixed(1)}% แล้ว (ใช้ทั้งไฟล์)`);
        } catch (err) {
            showToastSafe("บันทึกค่า δ ไปยัง backend ไม่สำเร็จ");
        }
        renderStatusChips();
    }
    function downloadExcel() {
        const a = document.createElement("a");
        a.href = `${baseUrl()}/api/calibration/xlsx?t=${Date.now()}`;
        a.download = "Calibrate_Stim.xlsx";
        document.body.appendChild(a);
        a.click();
        a.remove();
    }

    // --------------------------------------------------------- backend WS results
    const expectedResults = {}; // TrID -> true (รอผล PSD จาก backend แม้จะหยุด/พักระหว่างนั้น)
    function onBackendMessage(payload) {
        if (!payload) return;
        if (payload.type === "CALIB_RESULT") {
            const t = trialById(payload.tr_id);
            if (t && expectedResults[t.TrID]) {
                delete expectedResults[t.TrID];
                applyTrialResult(t, payload);
            }
        }
    }
    function applyTrialResult(t, p) {
        t.target_psd = p.target_psd ?? null;
        t.psd_threshold = p.psd_threshold ?? null;
        t.psd_0_2 = p.psd_0_2 ?? null;
        t.psd_2_4 = p.psd_2_4 ?? null;
        t.psd_4_6 = p.psd_4_6 ?? null;
        t.pred_label = p.pred_label ?? null;
        t.noise_psd = p.noise_psd ?? null;
        t.snr = p.snr ?? null;
        t.class_scores = p.class_scores || null;
        t.source = p.source || null;
        t.data_gap = Boolean(p.data_gap);          // สัญญาณขาดระหว่าง trial (ช่องว่าง > 0.2 s)
        t.max_gap_s = p.max_gap_s ?? null;
        // เก็บผลทุกรอบที่วัด (ใช้ค่าเฉลี่ยตอน Fallback หลัง Recalibrate ครบ)
        if (p.target_psd !== null && p.target_psd !== undefined) {
            t.history = (Array.isArray(t.history) ? t.history : []).concat([{
                attempt: Number(t.attempts) || null, seq: Number(t.last_seq) || null, recorded_at: new Date().toISOString(),
                target_psd: t.target_psd, class_scores: t.class_scores, snr: t.snr, noise_psd: t.noise_psd,
                data_gap: t.data_gap, source: t.source
            }]).slice(-10);
        }
        evalLocal();
        syncPersonalizedFromResult(true);
        scheduleSave();
    }

    // ------------------------------------------------------------------ runner
    let run = null; // {queue, pos, phase, phaseStart, timer, paused, ratingOpen, sentKey}

    function isRunning() { return Boolean(run && !run.paused); }
    function isActive() { return Boolean(run); }

    function eegLive() {
        const badge = document.getElementById("unicorn-conn-text");
        return badge ? /\(Connected\)/i.test(badge.textContent || "") : false;
    }

    function canStart() {
        if (typeof isSubjectRegistered === "function" && !isSubjectRegistered()) {
            showToastSafe("กรุณาลงทะเบียนอาสาสมัครในขั้นตอนที่ 1 ก่อน Calibrate");
            return false;
        }
        if (state.isRunning) {
            showToastSafe("กำลังทดลองโหมดตรวจจับความล้าอยู่ กรุณาพักก่อน");
            return false;
        }
        if (!eegLive() && !S().simulate) {
            return window.confirm("ยังไม่ได้เชื่อมต่อหมวก EEG\nระบบจะเก็บได้เฉพาะคะแนน Preference (ไม่มีค่า PSD) ต้องการดำเนินการต่อหรือไม่?");
        }
        return true;
    }

    function start(trIds = null, opts = {}) {
        if (run && run.paused) return resume();
        if (run || !canStart()) return;
        const s = S();
        if (s.participantId !== (state.subject?.id || "")) {
            showToastSafe("ข้อมูลอาสาสมัครเปลี่ยน กำลังโหลดใหม่ กรุณากดอีกครั้ง");
            loadParticipant(state.subject.id);
            return;
        }
        // รอบแรก: ตามลำดับสุ่มของคนนี้ (ทำต่อจากที่ค้างได้) / วัดซ้ำ: สุ่มลำดับของชุดที่วัดซ้ำใหม่
        const pending = new Set(s.trials.filter(t => !(t.attempts > 0 && pref(t.preference) !== null)).map(t => t.TrID));
        const queue = trIds
            ? randomOrder(trIds.map(Number))
            : ensureTrialOrder().filter(id => pending.has(id));
        if (queue.length === 0) {
            showToastSafe("Calibrate ครบ 30 Trials แล้ว (กด ↻ ที่แถวเพื่อทดสอบซ้ำรายตัว)");
            return;
        }
        run = {
            queue, pos: 0, phase: "NEXT",
            phaseStart: performance.now(), paused: false, ratingOpen: false, sentKey: ""
        };
        window.isStimCalibrating = true;
        if (typeof setCalibrationButtonsDisabled === "function") setCalibrationButtonsDisabled(true);
        // เริ่มบันทึกสัญญาณต่อเนื่องอัตโนมัติ -> data_exports/recordings/<รหัส>/calibration/
        if (typeof ensureRecording === "function") {
            ensureRecording("calibration", `calib_${Date.now()}`, { tr_ids: queue, stim_s: STIM_SEC, delta: s.delta ?? null });
        }
        run.timer = setInterval(tick, 16);
        renderPanel();
    }

    function pause() {
        if (!run || run.paused) return;
        // Trial ที่ยังกระตุ้นไม่ครบ 6s จะเริ่มใหม่ทั้ง Trial เมื่อทำต่อ
        if (run.phase === "STIM") run.phase = "NEXT";      // Trial ที่กระตุ้นไม่ครบ 6 s จะเริ่มใหม่
        if (run.ratingOpen) { closeRatingModal(); run.ratingOpen = false; run.phase = "NEXT"; }
        run.paused = true;
        clearInterval(run.timer);
        setIdleRender();
        sendStatus({ is_running: false, phase: "IDLE" });
        renderPanel();
    }
    function resume() {
        if (!run || !run.paused) return;
        if (state.isRunning) { showToastSafe("กำลังทดลองโหมดตรวจจับความล้าอยู่"); return; }
        run.paused = false;
        run.phaseStart = performance.now();
        run.timer = setInterval(tick, 16);
        renderPanel();
    }
    function stop(silent = false, reason = null) {
        if (!run) return;
        if (typeof stopRecording === "function") stopRecording(reason || (silent ? "completed" : "stopped"));
        clearInterval(run.timer);
        closeRatingModal();
        run = null;
        window.isStimCalibrating = false;
        if (typeof setCalibrationButtonsDisabled === "function") setCalibrationButtonsDisabled(false);
        setIdleRender();
        sendStatus({ is_running: false, phase: "IDLE" });
        if (!silent) showToastSafe("หยุด Stim Calibration แล้ว (ข้อมูลที่เก็บแล้วถูกบันทึกไว้)");
        renderPanel();
    }

    function setIdleRender() {
        if (typeof currentRenderState === "undefined") return;
        // ในแท็บ Stim Calibration จอผู้ทดสอบแสดงหน้าพร้อม Calibrate / แท็บอื่นแสดงหน้าพร้อมกระตุ้นจริง
        const onCalibTab = typeof Stage2Tabs !== "undefined" && Stage2Tabs.getCurrent && Stage2Tabs.getCurrent() === "stimcal";
        currentRenderState = onCalibTab
            ? { phase: "CALIB_IDLE", isRunning: false, calibMode: true }
            : { phase: "IDLE", isRunning: false, pattern: state.config?.pattern };
        if (typeof renderAllStimulusCanvases === "function") renderAllStimulusCanvases();
    }

    function sendStatus(obj) {
        if (typeof sendExperimentStatus === "function") {
            sendExperimentStatus({ condition: "StimCalibration", target_pos: "center", ...obj });
        }
    }

    function sendOnce(key, obj) {
        if (run.sentKey === key) return;
        run.sentKey = key;
        sendStatus(obj);
    }

    function tick() {
        if (!run || run.paused) return;
        const s = S();
        const now = performance.now();
        const elapsed = (now - run.phaseStart) / 1000;
        const phaseLabel = document.getElementById("stimcal-live");

        // ลำดับต่อ Trial: Stim 6 s -> ให้คะแนน 1–5 (ไม่มี + / ช่วงเตรียม)
        let el = elapsed;
        if (run.phase === "NEXT") {
            if (run.pos >= run.queue.length) { finishRun(); return; }
            run.phase = "STIM";
            run.phaseStart = now;
            el = 0;
        }
        if (run.phase === "STIM") {
            const elapsed = el;
            const t = trialById(run.queue[run.pos]);
            const cat = CalibStimulusEngine.STIM_CATALOG[t.StimID];
            sendOnce(`STIM_${t.TrID}_${run.phaseStart}`, {
                is_running: true, phase: "CALIB_STIM", tr_id: t.TrID, stim_id: t.StimID, freq_type: t.Freq_type,
                freq_base: t.Freq_base, freq_harmonic: t.Freq_harmonic, target_freq: `${t.Stim_Frequency} Hz`
            });
            currentRenderState = {
                phase: "STIM", isRunning: true, calibMode: true, calibStim: { stimId: t.StimID, freqBase: t.Freq_base },
                pattern: cat.pattern, freqMode: cat.freqMode, targetPos: "center", cueDur: 0,
                elapsed, phaseStartEpoch: Date.now() - elapsed * 1000, trialIndex: `calib_${t.TrID}_${run.phaseStart}`
            };
            if (phaseLabel) phaseLabel.textContent = `Trial ${t.TrID} • ${t.StimID} @ ${t.Stim_Frequency} Hz • กระตุ้น ${Math.min(elapsed, STIM_SEC).toFixed(1)} / 6.0 s`;
            setBadge(`Calib Tr${t.TrID} ${t.Stim_Frequency} Hz`);
            if (elapsed >= STIM_SEC) {
                expectedResults[t.TrID] = true;
                // ข้อ 12: ผลจังหวะเฟรมของจอผู้ทดสอบ (refresh จริง / เฟรมตก / ความถี่ที่แสดงจริง) -> แนบเข้า trial
                if (window.FrameTimingSink) FrameTimingSink.attach("calib", `calib_${t.TrID}_${run.phaseStart}`, t, () => scheduleSave());
                sendOnce(`STIME_${t.TrID}_${run.phaseStart}`, {
                    is_running: true, phase: "CALIB_STIM_END", tr_id: t.TrID, stim_id: t.StimID, freq_type: t.Freq_type,
                    freq_base: t.Freq_base, freq_harmonic: t.Freq_harmonic, participant_id: S().participantId
                });
                t.attempts = (Number(t.attempts) || 0) + 1;
                t.last_seq = nextMeasureSeq();   // ลำดับที่วัดจริงในการ Calibrate ของคนนี้ (นับรวมทุกรอบ)
                t.recorded_at = new Date().toISOString();
                run.phase = "RATING";
                run.phaseStart = now;
                currentRenderState = { phase: "CALIB_RATING", isRunning: true, calibMode: true };
                openRatingModal(t, (value, rtMs) => {
                    if (!run) return;
                    t.preference = value;
                    t.rating_rt_ms = Math.round(rtMs);
                    if (typeof markRecordingEvent === "function") {
                        // เหตุการณ์ "PREFERENCE" ในไฟล์บันทึก (note = คะแนน 1–5, rt = เวลาตอบ ms)
                        markRecordingEvent("PREFERENCE", { note: `${value}|rt_ms=${Math.round(rtMs)}`, tr_id: t.TrID });
                    }
                    run.ratingOpen = false;
                    evalLocal();
                    syncPersonalizedFromResult(true);
                    scheduleSave();
                    run.pos += 1;
                    run.phase = "NEXT";
                    run.phaseStart = performance.now();
                });
                run.ratingOpen = true;
                renderPanel();
            }
        } else if (run.phase === "RATING") {
            currentRenderState = { phase: "CALIB_RATING", isRunning: true, calibMode: true };
            const t = trialById(run.queue[run.pos]);
            if (phaseLabel) phaseLabel.textContent = `Trial ${t.TrID} • รอผู้ทดสอบให้คะแนนความชอบ (1–5)`;
            setBadge(`Calib Tr${t.TrID} ให้คะแนน`);
        }
        const cap = document.getElementById("stimcal-preview-caption");
        if (cap && phaseLabel) cap.textContent = phaseLabel.textContent;
        if (typeof renderAllStimulusCanvases === "function") renderAllStimulusCanvases();
    }

    function finishRun() {
        const n = run ? run.queue.length : 0;
        stop(true);
        evalLocal();
        const newlyLocked = lockFinals();
        if (newlyLocked.length) showToastSafe(`🔒 ล็อก Best Stim แล้ว: ${newlyLocked.map(fb => `${fb} Hz = ${S().locks[String(fb)].stim}`).join(", ")}`);
        syncPersonalizedFromResult(true);
        scheduleSave(50);
        const ev = S().evaluation;
        const finals = FREQ_BASES.filter(fb => isFinalStim(ev.final[fb])).length;
        if (finals === 5 && isCalibrateFirst() && applyPersonalized(true)) {
            showToastSafe("Stim Calibration ครบ 5 ความถี่ • ตั้งค่าตัวกระตุ้นเฉพาะบุคคลแล้ว ไปที่แท็บ Monitor เพื่อเริ่มการกระตุ้น");
        } else {
            showToastSafe(`Stim Calibration เสร็จ ${n} Trials • ได้ Best Stim ${finals} / 5 ความถี่`);
        }
        setBadge("Standby");
    }

    function setBadge(text) {
        const b = document.getElementById("stim-phase-badge");
        if (b) b.textContent = text;
    }

    // ------------------------------------------------------------- rating modal
    let ratingCleanup = null;
    function ratingTargetWindow() {
        return (typeof isDualScreenActive === "function" && isDualScreenActive() && externalSubjectWin && externalSubjectWin.document)
            ? externalSubjectWin : window;
    }
    function openRatingModal(t, onDone) {
        closeRatingModal();
        const win = ratingTargetWindow();
        const doc = win.document;
        const isDark = doc.documentElement.classList.contains("dark") || localStorage.getItem("ssvep_theme") === "dark";
        const c = isDark
            ? { back: "rgba(0,0,0,0.80)", card: "#253042", border: "#33404f", title: "#fff", sub: "#9fb0c4", btn: "#2c3849", btnB: "#3d4b60", btnT: "#e8edf4" }
            : { back: "rgba(15,23,42,0.55)", card: "#ffffff", border: "#e2e8f0", title: "#0f172a", sub: "#475569", btn: "#f8fafc", btnB: "#cbd5e1", btnT: "#0f172a" };
        const labels = ["ไม่ชอบมาก", "ไม่ชอบ", "เฉย ๆ", "ชอบ", "ชอบมาก"];
        const wrap = doc.createElement("div");
        wrap.id = "calib-rating-modal";
        wrap.setAttribute("style", `position:fixed;inset:0;z-index:2147483000;background:${c.back};display:flex;align-items:center;justify-content:center;font-family:'Noto Sans Thai',sans-serif;`);
        wrap.innerHTML = `
            <div style="background:${c.card};border:1.5px solid ${c.border};border-radius:22px;padding:30px 34px;max-width:760px;width:92%;box-shadow:0 24px 60px rgba(0,0,0,.35);text-align:center;">
                <div style="font-size:13px;font-weight:700;letter-spacing:.12em;color:#0d9488;">STIMULUS PREFERENCE</div>
                <div style="font-size:26px;font-weight:800;color:${c.title};margin-top:6px;">คุณชอบตัวกระตุ้นที่เพิ่งดูมากน้อยเพียงใด?</div>
                <div style="font-size:15px;color:${c.sub};margin-top:6px;">เลือกคะแนน 1–5 (คลิก หรือกดปุ่มตัวเลข 1–5 บนคีย์บอร์ด)</div>
                <div id="calib-rating-warn" style="display:none;margin-top:14px;padding:8px 12px;border-radius:12px;background:#fef2f2;border:1.5px solid #fca5a5;color:#b91c1c;font-size:15px;font-weight:700;"></div>
                <div style="display:grid;grid-template-columns:repeat(5,1fr);gap:12px;margin-top:22px;">
                    ${[1, 2, 3, 4, 5].map(v => `
                        <button type="button" data-v="${v}" style="cursor:pointer;padding:18px 6px;border-radius:16px;border:2px solid ${c.btnB};background:${c.btn};color:${c.btnT};">
                            <div style="font-size:34px;font-weight:800;font-family:'JetBrains Mono',monospace;">${v}</div>
                            <div style="font-size:13px;font-weight:600;margin-top:4px;color:${c.sub};">${labels[v - 1]}</div>
                        </button>`).join("")}
                </div>
            </div>`;
        // ถ้ามีองค์ประกอบเต็มจออยู่ (เช่น มุมมองผู้ทดสอบเต็มจอในหน้าหลัก) ต้องใส่กล่องไว้ข้างใน จึงจะมองเห็น
        const fsEl = doc.fullscreenElement;
        (fsEl && fsEl !== doc.documentElement ? fsEl : doc.body).appendChild(wrap);
        const t0 = performance.now();
        let done = false;
        const finish = (v) => {
            if (done) return;
            done = true;
            const rt = performance.now() - t0;
            closeRatingModal();
            onDone(v, rt);
        };
        wrap.querySelectorAll("button[data-v]").forEach(b => b.addEventListener("click", () => finish(Number(b.dataset.v))));
        const warnEl = wrap.querySelector("#calib-rating-warn");
        let warnTimer = null;
        const warn = (key) => {
            if (!warnEl) return;
            warnEl.textContent = `"${key}" ไม่ใช่คะแนนที่ใช้ได้ — กรุณากดตัวเลข 1–5 เท่านั้น`;
            warnEl.style.display = "block";
            clearTimeout(warnTimer);
            warnTimer = setTimeout(() => { warnEl.style.display = "none"; }, 2500);
        };
        const onKey = (e) => {
            if (/^[1-5]$/.test(e.key)) { e.preventDefault(); e.stopPropagation(); finish(Number(e.key)); return; }
            // ปุ่มตัวอักษร/ตัวเลขอื่นที่ไม่ใช่ 1–5 (เช่น 0, 6–9, a) -> แจ้งเตือนทันที
            if (e.key && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
                e.preventDefault(); e.stopPropagation(); warn(e.key === " " ? "Spacebar" : e.key);
            }
        };
        doc.addEventListener("keydown", onKey, true);
        if (win !== window) {
            try { win.focus(); } catch (e) { }
            document.addEventListener("keydown", onKey, true);
        }
        operatorRatingHandler = finish;
        ratingCleanup = () => {
            doc.removeEventListener("keydown", onKey, true);
            document.removeEventListener("keydown", onKey, true);
            wrap.remove();
            operatorRatingHandler = null;
        };
    }
    let operatorRatingHandler = null;
    // มุมมองผู้ทดสอบเต็มจอในหน้าหลัก (กรณีใช้จอเดียว) — กด Spacebar เพื่อเริ่ม Calibrate
    function openPOV() {
        if (!run) setIdleRender();
        if (typeof openUserPOVFullscreen === "function") openUserPOVFullscreen();
    }
    window.addEventListener("keydown", (e) => {
        if (!(e.code === "Space" || e.key === " ")) return;
        const pov = document.getElementById("user-pov-modal");
        const onCalibTab = typeof Stage2Tabs !== "undefined" && Stage2Tabs.getCurrent && Stage2Tabs.getCurrent() === "stimcal";
        if (!pov || pov.classList.contains("hidden") || !onCalibTab || document.getElementById("calib-rating-modal")) return;
        e.preventDefault();
        if (run && run.paused) resume();
        else if (!run) start();
    });

    function closeRatingModal() {
        if (ratingCleanup) { try { ratingCleanup(); } catch (e) { } ratingCleanup = null; }
    }
    function operatorRate(v) { if (operatorRatingHandler) operatorRatingHandler(Number(v)); }

    // ------------------------------------------------------ table edits by user
    function setPreference(trId, value) {
        const t = trialById(trId);
        if (!t) return;
        const v = value === "" ? null : Number(value);
        t.preference = v;
        relockAfterEdit(t);
        evalLocal();
        syncPersonalizedFromResult(true);
        scheduleSave();
    }
    function setExclude(trId, checked) {
        const t = trialById(trId);
        if (!t) return;
        t.exclude = Boolean(checked);
        relockAfterEdit(t);
        evalLocal();
        syncPersonalizedFromResult(true);
        scheduleSave();
    }
    // แก้ Preference / "ไม่พิจารณา" ของ Trial ในความถี่ที่ล็อก -> ปลดล็อก แล้วตัดสินใหม่ (ล็อกใหม่ถ้าได้ Best Stim)
    function relockAfterEdit(t) {
        const fb = Number(t.Freq_base);
        if (!unlock(fb)) return;
        const newly = lockFinals();
        const v = S().locks[String(fb)]?.stim;
        showToastSafe(newly.includes(fb) ? `ปลดล็อก ${fb} Hz แล้วตัดสินใหม่ • 🔒 ล็อกเป็น ${v}` : `ปลดล็อก ${fb} Hz แล้ว (ยังไม่ได้ Best Stim)`);
    }
    function rerunTrials(ids, label) {
        if (run) { showToastSafe("กำลัง Calibrate อยู่ กรุณาหยุดก่อน"); return; }
        const lockedFbs = [...new Set(ids.map(id => Number(trialById(id)?.Freq_base)).filter(fb => isLocked(fb)))];
        const warn = lockedFbs.map(fb => `⚠ ความถี่ ${fb} Hz ถูกล็อกเป็น ${S().locks[String(fb)].stim} แล้ว ถ้าวัดใหม่จะปลดล็อกและตัดสินใหม่`).join("\n");
        if (!window.confirm(`${warn ? warn + "\n\n" : ""}ทดสอบซ้ำ ${label} (${ids.length} Trials)? ค่าเดิมของ Trial เหล่านี้จะถูกแทนที่`)) return;
        lockedFbs.forEach(fb => unlock(fb));
        if (lockedFbs.length) { evalLocal(); scheduleSave(0); }
        start(ids);
    }
    function rerunFreq(fb) {
        rerunTrials(S().trials.filter(t => t.Freq_base === Number(fb)).map(t => t.TrID), `${fb} Hz ทั้ง 6 รูปแบบ`);
    }
    function retestTies(fb) {
        const val = S().evaluation?.final?.[fb] || "";
        const ids = val.replace(/^Retest:\s*/, "").split("/").map(x => x.trim());
        const trs = S().trials.filter(t => t.Freq_base === Number(fb) && ids.includes(t.StimID)).map(t => t.TrID);
        rerunTrials(trs, `${fb} Hz: ${ids.join(", ")}`);
    }
    function rerunOne(trId) { rerunTrials([Number(trId)], `Trial ${trId}`); }

    // --------------------------------------------- personalized hand-off
    function currentBestMap() {
        const ev = S().evaluation || evalLocal();
        const map = {};
        FREQ_BASES.forEach(fb => { map[fb] = ev.final[fb]; });   // เกณฑ์ 0–6 s (ตรงกับชีต Best Stim)
        return map;
    }
    function allFinal(map) { return FREQ_BASES.every(fb => isFinalStim(map[fb])); }

    // อาสาสมัครลงทะเบียนแบบ "Calibrate ก่อนการกระตุ้น" หรือไม่ (เลือกที่หน้าลงทะเบียน)
    function isCalibrateFirst() { return Boolean(state.subject && state.subject.calibrateFirst); }

    function applyPersonalized(silent = false) {
        if (!isCalibrateFirst()) {
            if (!silent) showToastSafe("อาสาสมัครคนนี้ลงทะเบียนแบบ 'ไม่มี Calibrate ก่อนการกระตุ้น' — การกระตุ้นใช้รูปแบบเดิม");
            return false;
        }
        const map = currentBestMap();
        if (!allFinal(map)) { if (!silent) showToastSafe("ยังได้ Best Stim ไม่ครบ 5 ความถี่"); return false; }
        state.personalizedStim = { participantId: S().participantId, map, appliedAt: new Date().toISOString() };
        if (typeof setPersonalizedMode === "function") setPersonalizedMode(true);
        if (!silent) showToastSafe(`ส่งชุดตัวกระตุ้นเฉพาะบุคคลไปยังโหมดตรวจจับความล้าแล้ว: ${FREQ_BASES.map(fb => `${fb}Hz=${map[fb]}`).join(", ")}`);
        renderPanel();
        return true;
    }
    // หลังแก้คะแนน/δ/Flag: ถ้าเคยส่งชุด Personalized แล้ว ให้ปรับตามผลล่าสุดอัตโนมัติ
    function syncPersonalizedFromResult(notify) {
        const ps = state.personalizedStim;
        if (!ps || ps.participantId !== S().participantId) return;
        const map = currentBestMap();
        const changed = FREQ_BASES.some(fb => ps.map[fb] !== map[fb]);
        if (!changed) return;
        if (allFinal(map)) {
            ps.map = map;
            ps.appliedAt = new Date().toISOString();
            if (notify) showToastSafe("อัปเดตชุดตัวกระตุ้น Personalized ตามผลล่าสุดแล้ว");
        } else {
            state.personalizedStim = null;
            if (typeof setPersonalizedMode === "function") setPersonalizedMode(false);
            if (notify) showToastSafe("ผล Best Stim ไม่ครบ 5 ความถี่แล้ว จึงปิดโหมด Personalized ชั่วคราว");
        }
        if (typeof renderProtocolMatrix === "function") renderProtocolMatrix();
    }

    function onSubjectChanged() {
        const pid = (state.subject?.id || "").trim();
        if (!pid) return;
        if (run) stop(true, "participant_changed");
        if (state.personalizedStim && (state.personalizedStim.participantId !== pid || !isCalibrateFirst())) {
            state.personalizedStim = null;
            if (typeof setPersonalizedMode === "function") setPersonalizedMode(false);
        }
        loadParticipant(pid);
    }

    // ------------------------------------------------------------------ UI
    function showToastSafe(msg) { if (typeof showToast === "function") showToast(msg); }
    const fmt = (v, d = 4) => (num(v) === null ? "—" : Number(v).toFixed(d));
    const fmtPct = (v) => (v === null || v === undefined ? "—" : `${(v * 100).toFixed(1)}%`);

    function statusPill(value) {
        if (!value) return `<span class="px-2 py-0.5 rounded-md text-[11px] font-bold bg-slate-100 text-slate-400 border border-slate-200">ยังไม่ครบ</span>`;
        if (isFinalStim(value)) return `<span class="px-2 py-0.5 rounded-md text-xs font-mono font-bold bg-emerald-50 text-emerald-700 border border-emerald-300">${esc(value)}</span>`;
        if (value === "รอ Preference") return `<span class="px-2 py-0.5 rounded-md text-[11px] font-bold bg-amber-50 text-amber-700 border border-amber-300">รอ Preference</span>`;
        if (value === "Recalibrate") return `<span class="px-2 py-0.5 rounded-md text-[11px] font-bold bg-rose-50 text-rose-700 border border-rose-300">Recalibrate</span>`;
        return `<span class="px-2 py-0.5 rounded-md text-[11px] font-bold bg-violet-50 text-violet-700 border border-violet-300">${esc(value)}</span>`;
    }
    function detPill(s) {
        const m = {
            Pass: "bg-emerald-50 text-emerald-700 border-emerald-200",
            "No Detection": "bg-rose-50 text-rose-700 border-rose-200",
            Excluded: "bg-slate-200 text-slate-600 border-slate-300"
        };
        if (!s) return `<span class="text-slate-300">—</span>`;
        return `<span class="px-1.5 py-0.5 rounded text-[10px] font-bold border ${m[s] || ""}">${s}</span>`;
    }

    function renderStatusChips() {
        const el = document.getElementById("stimcal-chips");
        if (!el) return;
        const s = S();
        const live = eegLive();
        const src = live ? ["EEG Live", "bg-emerald-50 text-emerald-700 border-emerald-200"]
            : s.simulate ? ["สัญญาณจำลอง (ทดสอบระบบ)", "bg-amber-50 text-amber-700 border-amber-300"]
                : ["ไม่มีสัญญาณ EEG", "bg-rose-50 text-rose-700 border-rose-200"];
        const saveMap = {
            idle: ["ยังไม่มีข้อมูล", "bg-slate-50 text-slate-500 border-slate-200"],
            dirty: ["รอบันทึก...", "bg-slate-50 text-slate-600 border-slate-200"],
            saving: ["กำลังบันทึก...", "bg-sky-50 text-sky-700 border-sky-200"],
            saved: ["บันทึกแล้ว", "bg-emerald-50 text-emerald-700 border-emerald-200"],
            error: ["บันทึกไม่สำเร็จ (ติดต่อ backend ไม่ได้)", "bg-rose-50 text-rose-700 border-rose-200"]
        };
        const sv = saveMap[s.saveState] || saveMap.idle;
        let excel = ["Excel: —", "bg-slate-50 text-slate-500 border-slate-200", ""];
        if (s.excel && s.excel.state === "writing") excel = ["Excel กำลังอัปเดต...", "bg-sky-50 text-sky-700 border-sky-200", s.excel.path || ""];
        else if (s.excel && s.excel.state === "saved") excel = [`Excel อัปเดต ${String(s.excel.saved_at || "").slice(11, 19)}`, "bg-emerald-50 text-emerald-700 border-emerald-200", s.excel.path || ""];
        else if (s.excel && (s.excel.state === "pending" || s.excel.state === "error")) excel = ["Excel รอเขียน (ไฟล์เปิดค้าง)", "bg-amber-50 text-amber-800 border-amber-300", s.excel.message || ""];
        const chip = ([t, cls, title = ""]) => `<span title="${esc(title)}" class="px-2.5 py-1 rounded-lg text-[11px] font-bold border ${cls}">${esc(t)}</span>`;
        el.innerHTML = [
            chip([`${doneCount()} / 30 Trials`, "bg-[#edf7f7] text-[#076875] border-[#d9eded]"]),
            chip(src), chip(sv), chip(excel)
        ].join("");
    }

    // ---------------------------------------------------- จอจำลองผู้ทดสอบ (ในแท็บ Stim Calibration)
    function renderPreview() {
        const cv = document.getElementById("stimcal-preview-canvas");
        if (!cv || typeof StimulusEngine === "undefined" || !cv.isConnected) return;
        const w = cv.clientWidth, h = cv.clientHeight;
        if (!w || !h) return;  
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const W = Math.round(w * dpr), H = Math.round(h * dpr);
        if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
        const rs = (typeof currentRenderState !== "undefined" && currentRenderState) ? currentRenderState : null;
        const view = (rs && rs.calibMode) ? rs : { phase: "CALIB_IDLE", calibMode: true };
        CalibStimulusEngine.renderFrame(cv.getContext("2d"), W, H, view);
    }

    function previewHtml() {
        return `
            <div class="rounded-xl border border-[#e2e8f0] dark:border-[#2f3336] bg-[#f8fafc] dark:bg-[#16181c] p-3 flex flex-col gap-2 h-full">
                <div class="flex items-center justify-between gap-2">
                    <span class="text-xs font-bold text-[#334155] dark:text-[#e7e9ea]">ภาพจำลองจอผู้ทดสอบ</span>
                    <button type="button" onclick="StimCalibration.openPOV()" title="แสดงจอผู้ทดสอบเต็มจอ แล้วกด Spacebar เพื่อเริ่ม Calibrate"
                        class="text-[11px] font-bold text-[#076875] dark:text-[#67d4c9] hover:underline cursor-pointer">เปิดจอที่ 2 ↗</button>
                </div>
                <div class="relative w-full rounded-lg overflow-hidden border border-slate-300 dark:border-[#2f3336]" style="aspect-ratio: 16 / 9; background:#808080;">
                    <canvas id="stimcal-preview-canvas" class="absolute inset-0 w-full h-full block"></canvas>
                </div>
            </div>`;
    }

    function renderPanel() {
        const host = document.getElementById("stim-calibration-panel");
        if (!host) return;
        const s = S();
        const ev = s.evaluation || evalLocal();
        const active = Boolean(run);
        const paused = Boolean(run && run.paused);
        const rating = Boolean(run && run.phase === "RATING" && !run.paused);
        const pid = s.participantId || state.subject?.id || "";
        const map = currentBestMap();
        const ps = state.personalizedStim && state.personalizedStim.participantId === s.participantId ? state.personalizedStim : null;
        const isOpen = host.dataset.open !== "false";

        const bestRows = FREQ_BASES.map(fb => {
            const v = ev.final[fb];
            const chosen = s.trials.find(t => t.Freq_base === fb && t.StimID === v);
            let action = "";
            const rc = (ev.recal || {})[fb] || { rounds: 0, max: MAX_RECAL_ROUNDS };
            const fk = (ev.fallback || {})[fb];
            if (v === "Recalibrate") action = `<button type="button" onclick="StimCalibration.rerunFreq(${fb})" class="px-2 py-0.5 rounded-md text-[11px] font-bold bg-rose-600 text-white hover:bg-rose-700 cursor-pointer" title="ครบ ${rc.max} รอบแล้วยังไม่ผ่าน ระบบจะเลือกรูปแบบที่ z เฉลี่ยทุกรอบสูงสุดให้ (Fallback)">Calibrate ${fb} Hz ใหม่ (รอบ ${rc.rounds + 1}/${rc.max})</button>`;
            else if (String(v).startsWith("Retest")) action = `<button type="button" onclick="StimCalibration.retestTies(${fb})" class="px-2 py-0.5 rounded-md text-[11px] font-bold bg-violet-600 text-white hover:bg-violet-700 cursor-pointer">Retest ตัวที่เสมอ</button>`;
            const detailText = chosen
                ? `Pref ${chosen.preference ?? "—"} • PSD ${fmt(chosen.target_psd, 3)} • z ${fmt(ev.rows[chosen.TrID]?.z, 2)}${fk ? ` • z เฉลี่ย ${fmt(fk.mean, 2)} (${fk.n_measure} ครั้ง)` : ""}`
                : (rc.rounds ? `Recalibrate แล้ว ${rc.rounds}/${rc.max} รอบ` : "");
            return `
                <tr class="border-b border-[#edf1f4] dark:border-[#2f3336] last:border-0">
                    <td class="py-2.5 pr-3 font-mono text-sm font-bold text-[#14283f] dark:text-[#e7e9ea] whitespace-nowrap w-[84px]">${fb} Hz</td>
                    <td class="py-2.5 pr-3 font-mono text-xs text-slate-500 dark:text-[#8b98a5]">
                        ${detailText || `<span class="opacity-50">—</span>`}
                    </td>
                    <td class="py-2.5 text-right whitespace-nowrap">
                        <div class="inline-flex items-center justify-end gap-2">
                            ${statusPill(v)}
                            ${fk ? `<span class="px-1.5 py-0.5 rounded text-[10px] font-bold border ${fk.weak ? "bg-rose-50 text-rose-700 border-rose-300" : "bg-amber-50 text-amber-800 border-amber-300"}" title="Recalibrate ครบ ${rc.max} รอบแล้วไม่มี Pass — เลือกจาก ${fk.metric === "snr" ? "SNR" : "z"} เฉลี่ยทุกรอบสูงสุด (${fmt(fk.mean, 2)}, วัด ${fk.n_measure} ครั้ง)${fk.weak ? " — ต่ำกว่า " + fk.weak_threshold + ": ไม่มี SSVEP ชัด ควรตรวจหมวก/อิเล็กโทรด" : ""}">Fallback${fk.weak ? " ⚠ ไม่มี SSVEP ชัด" : ""}</span>` : ""}
                            ${ev.locked && ev.locked[fb] !== undefined ? `<span class="text-[11px] font-mono text-slate-500 dark:text-[#8b98a5]" title="ล็อกผลแล้ว — ไม่เปลี่ยนเมื่อ Calibrate ความถี่อื่นใหม่หรือเปลี่ยน δ">🔒 ${esc(String(ev.locked[fb]).replace("T", " ").slice(0, 16))}</span>` : ""}
                            ${action}
                        </div>
                    </td>
                </tr>`;
        }).join("");

        const trialRows = s.trials.map(t => {
            const r = ev.rows[t.TrID] || {};
            const isBest = ev.final[t.Freq_base] === t.StimID;
            const isCurrent = run && !run.paused && run.queue[run.pos] === t.TrID && ["STIM", "RATING"].includes(run.phase);
            const rowCls = isCurrent ? "bg-amber-50" : isBest ? "bg-emerald-50/70" : t.exclude ? "opacity-50" : "";
            return `
                <tr class="border-b border-[#edf1f4] ${rowCls}">
                    <td class="py-1 px-1.5 font-mono text-xs text-slate-500">${t.TrID}</td>
                    <td class="py-1 px-1.5 font-mono text-xs font-bold ${isBest ? "text-emerald-700" : "text-[#14283f]"}">${t.StimID}${isBest ? " ★" : ""}${r.locked ? ` <span title="ผลของความถี่นี้ถูกล็อก">🔒</span>` : ""}${t.data_gap ? ` <span class="px-1 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-300 text-[10px]" title="สัญญาณขาดระหว่าง trial (ข้อมูลขาดรวม ${t.max_gap_s ?? "?"} s) — กด ↻ เพื่อวัดซ้ำ">⚠ สัญญาณขาด</span>` : ""}</td>
                    <td class="py-1 px-1.5 font-mono text-xs">${esc(t.Stim_Frequency)}</td>
                    <td class="py-1 px-1.5">
                        <select onchange="StimCalibration.setPreference(${t.TrID}, this.value)" class="font-mono text-xs border border-slate-300 rounded px-1 py-0.5 bg-white">
                            <option value="" ${pref(t.preference) === null ? "selected" : ""}>—</option>
                            ${[1, 2, 3, 4, 5].map(v => `<option value="${v}" ${Number(t.preference) === v ? "selected" : ""}>${v}</option>`).join("")}
                        </select>
                    </td>
                    <td class="py-1 px-1.5 font-mono text-xs text-slate-500">${t.rating_rt_ms ?? "—"}</td>
                    <td class="py-1 px-1.5 font-mono text-xs text-right font-bold text-[#14283f]">${fmt(t.target_psd)}</td>
                    <td class="py-1 px-1.5 font-mono text-xs text-right" title="อ้างอิงจาก ${r.n_null ?? 0} Trial อื่น">${fmt(r.z, 2)}</td>
                    <td class="py-1 px-1.5 font-mono text-xs text-right text-slate-500">${fmt(r.psd_threshold)}</td>
                    <td class="py-1 px-1.5">${detPill(r.detection_status)}</td>
                    <td class="py-1 px-1.5 font-mono text-xs text-right">${fmtPct(r.delta_psd)}</td>
                    <td class="py-1 px-1.5 font-mono text-[11px] text-right text-slate-500">${fmt(t.psd_0_2, 3)}</td>
                    <td class="py-1 px-1.5 font-mono text-[11px] text-right text-slate-500">${fmt(t.psd_2_4, 3)}</td>
                    <td class="py-1 px-1.5 font-mono text-[11px] text-right text-slate-500">${fmt(t.psd_4_6, 3)}</td>
                    <td class="py-1 px-1.5 font-mono text-[11px] text-right">${fmtPct(r.delta_psd_6s)}</td>
                    <td class="py-1 px-1.5 text-center"><input type="checkbox" ${t.exclude ? "checked" : ""} onchange="StimCalibration.setExclude(${t.TrID}, this.checked)" class="w-4 h-4 accent-[#087f8c] cursor-pointer"/></td>
                    <td class="py-1 px-1.5 text-center"><button type="button" title="ทดสอบ Trial นี้ซ้ำ" onclick="StimCalibration.rerunOne(${t.TrID})" ${active ? "disabled" : ""} class="text-slate-400 hover:text-[#087f8c] disabled:opacity-30 cursor-pointer">↻</button></td>
                </tr>`;
        }).join("");

        const startLabel = paused ? "ทำต่อ" : (doneCount() > 0 && doneCount() < 30 ? "Calibrate ต่อ" : "เริ่ม Calibrate");
        const canApply = allFinal(map);

        // เก็บ canvas จอจำลองไว้ ไม่สร้างใหม่ทุกครั้งที่วาดแผง
        const keepPreview = document.getElementById("stimcal-preview-wrap");
        if (keepPreview) keepPreview.remove();
        const keepEEG = document.getElementById("stimcal-eeg-wrap");
        if (keepEEG) keepEEG.remove();

        host.innerHTML = `
            <div class="flex flex-wrap items-start justify-between gap-3 border-b border-[#edf1f4] pb-3">
                <div class="flex items-center gap-2.5">
                    <div class="w-9 h-9 rounded-xl bg-[#edf7f7] border border-[#d9eded] text-[#087f8c] flex items-center justify-center shrink-0">
                        <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 6h16M4 12h10M4 18h6M17 14l3 3-3 3"/></svg>
                    </div>
                    <div>
                        <span class="text-[11px] font-bold uppercase tracking-widest text-[#087f8c]">STIM CALIBRATION • PERSONALIZED</span>
                        <h3 class="font-bold text-[#14283f] text-base leading-tight">Calibrate ตัวกระตุ้น <span class="font-mono text-sm text-[#076875]">${esc(pid || "ยังไม่ระบุอาสาสมัคร")}</span></h3>
                    </div>
                </div>
                <div id="stimcal-chips" class="flex flex-wrap items-center gap-1.5"></div>
            </div>

            <div class="flex flex-wrap items-center gap-2 pt-3">
                <button type="button" onclick="StimCalibration.start()" ${active && !paused ? "disabled" : ""}
                    class="teal-gradient-btn px-4 py-2 rounded-xl text-sm font-bold disabled:opacity-40">${startLabel}</button>
                <button type="button" onclick="StimCalibration.pause()" ${!active || paused ? "disabled" : ""}
                    class="px-3 py-2 rounded-xl bg-amber-50 text-amber-800 border border-amber-300 text-xs font-bold disabled:opacity-40 cursor-pointer">พักชั่วคราว</button>
                <button type="button" onclick="StimCalibration.stop()" ${!active ? "disabled" : ""}
                    class="px-3 py-2 rounded-xl bg-white text-rose-700 border border-rose-300 text-xs font-bold disabled:opacity-40 cursor-pointer">หยุด</button>
                <button type="button" onclick="StimCalibration.recalibrateAll()" ${active || doneCount() === 0 ? "disabled" : ""} title="ล้างผลทั้ง 30 Trials ของอาสาสมัครคนนี้ แล้วเริ่ม Calibrate ใหม่ด้วยลำดับสุ่มใหม่"
                    class="px-3 py-2 rounded-xl bg-white text-[#076875] border border-[#087f8c]/50 text-xs font-bold hover:bg-[#edf7f7] disabled:opacity-40 cursor-pointer">↻ Calibrate ใหม่ทั้งหมด</button>
                <label class="flex items-center gap-1.5 text-xs font-semibold text-slate-600" title="ค่าเดียวใช้ทั้งไฟล์ Excel (ทุกคน)">δ ความใกล้เคียง PSD
                    <input type="number" min="0" max="100" step="1" value="${+(s.delta * 100).toFixed(2)}" onchange="StimCalibration.setDelta(this.value)"
                        class="w-16 font-mono text-sm font-bold border border-slate-300 rounded-lg px-2 py-1"/> %</label>
                <!-- Calibrate_Stim.xlsx ดาวน์โหลดได้ที่แท็บ 04 ข้อมูลอาสาสมัคร (ไฟล์รวมทุกคน) -->
            </div>

            <div class="mt-2.5 flex flex-wrap items-center gap-2">
                ${active ? `<span id="stimcal-live" class="font-mono text-xs font-bold text-[#076875] bg-[#f4fafa] border border-[#d9eded] rounded-lg px-2.5 py-1">${paused ? "พักอยู่ — กด 'ทำต่อ' (Trial ที่ค้างจะเริ่มใหม่)" : "กำลังทำงาน..."}</span>` : ""}
                ${rating ? `<span class="text-xs font-semibold text-slate-600">ผู้วิจัยกรอกแทน:</span>${[1, 2, 3, 4, 5].map(v => `<button type="button" onclick="StimCalibration.operatorRate(${v})" class="w-8 h-8 rounded-lg border border-[#087f8c] text-[#076875] font-mono font-bold text-sm hover:bg-[#edf7f7] cursor-pointer">${v}</button>`).join("")}` : ""}
            </div>

            <div id="stimcal-eeg-slot" class="mt-3"></div>

            <div class="grid grid-cols-1 xl:grid-cols-12 gap-4 mt-3">
                <div id="stimcal-preview-slot" class="xl:col-span-4"></div>
                <div class="xl:col-span-8 rounded-xl border ${ps ? "border-emerald-300 bg-emerald-50/60" : "border-[#cbe6e7] bg-[#edf7f7]"} p-3 flex flex-col gap-2">
                    <div class="text-xs font-bold text-[#076875]">Best Stim รายความถี่</div>
                    <table class="w-full text-left"><tbody>${bestRows}</tbody></table>
                </div>
            </div>

            <div class="mt-3">
                <button type="button" onclick="StimCalibration.toggleTable()" class="text-xs font-bold text-[#076875] hover:underline cursor-pointer">${isOpen ? "▾ ซ่อน" : "▸ แสดง"}ข้อมูลดิบราย Trial (30 Trials)</button>
                <div class="${isOpen ? "" : "hidden"} mt-2 overflow-x-auto max-h-[420px] overflow-y-auto rounded-xl border border-[#e2e8f0]">
                    <table class="w-full text-left whitespace-nowrap">
                        <thead class="sticky top-0 bg-[#f1f5f9] text-[10px] font-bold tracking-wide text-slate-500">
                            <tr>
                                <th class="py-1.5 px-1.5">TrID</th><th class="py-1.5 px-1.5">StimID</th>
                                <th class="py-1.5 px-1.5">Freq (Hz)</th>
                                <th class="py-1.5 px-1.5">Pref</th>
                                <th class="py-1.5 px-1.5">RT (ms)</th>
                                <th class="py-1.5 px-1.5 text-right" title="หน้าต่าง 0–6 s (µV²/Hz)">PSD Peak</th><th class="py-1.5 px-1.5 text-right" title="z-score: ln(PSD Peak) เทียบ Trial อื่นของคนเดียวกันที่ไม่ได้กระตุ้นความถี่นี้">z</th><th class="py-1.5 px-1.5 text-right" title="ค่า PSD ที่ z = 2 (µV²/Hz) — Pass เมื่อ PSD Peak ≥ Threshold">Threshold</th>
                                <th class="py-1.5 px-1.5">Status</th><th class="py-1.5 px-1.5 text-right">Δ PSD</th>
                                <th class="py-1.5 px-1.5 text-right">PSD 0-2s</th><th class="py-1.5 px-1.5 text-right">PSD 2-4s</th><th class="py-1.5 px-1.5 text-right">PSD 4-6s</th>
                                <th class="py-1.5 px-1.5 text-right">Δ PSD 6s</th>
                                <th class="py-1.5 px-1.5 text-center">ไม่พิจารณา</th><th class="py-1.5 px-1.5"></th>
                            </tr>
                        </thead>
                        <tbody>${trialRows}</tbody>
                    </table>
                </div>
            </div>`;

        const slot = document.getElementById("stimcal-preview-slot");
        if (slot) {
            if (keepPreview) slot.appendChild(keepPreview);
            else {
                const wrap = document.createElement("div");
                wrap.id = "stimcal-preview-wrap";
                wrap.className = "h-full";
                wrap.innerHTML = previewHtml();
                slot.appendChild(wrap);
            }
        }
        const eegSlot = document.getElementById("stimcal-eeg-slot");
        if (eegSlot) {
            if (keepEEG) eegSlot.appendChild(keepEEG);
            else {
                const w = document.createElement("div");
                w.id = "stimcal-eeg-wrap";
                w.innerHTML = eegHtml();
                eegSlot.appendChild(w);
            }
        }
        renderStatusChips();
        renderPreview();
    }
    // ส่วนตรวจสอบคุณภาพสัญญาณ + กราฟ EEG — รูปแบบเดียวกับแท็บ Monitor
    //   ค่าความสมบูรณ์รายช่อง/ป้ายรวม อัปเดตจาก api-socket.js (updateChannelQualityCards / updateEEGQualityBadge)
    //   กราฟวาดจาก js/monitor_charts.js ลง #stimcal-eeg-canvas (บัฟเฟอร์เดียวกับ #eeg-canvas)
    function eegHtml() {
        const chCard = (n, name) => `
                <div id="stimcal-ch${n}-card" class="bg-[#f8fafb] border border-[#e3eaf0] rounded-xl px-3 py-2 transition-colors">
                    <div class="flex items-center justify-between text-xs font-mono">
                        <span class="font-bold text-slate-700">Ch${n} (${name})</span>
                        <span id="stimcal-ch${n}-pct" class="font-bold text-slate-400">—%</span>
                    </div>
                    <div class="w-full h-1 bg-slate-200/80 rounded-full mt-1.5 overflow-hidden">
                        <div id="stimcal-ch${n}-bar" class="h-full bg-slate-300 rounded-full transition-all" style="width: 0%"></div>
                    </div>
                </div>`;
        const tag = (cls, txt) => `<div class="${cls} px-2 py-0.5 rounded text-[11px] font-mono font-bold">${txt}</div>`;
        return `
            <div class="clinical-card p-4 flex flex-col gap-3">
                <div class="flex flex-wrap items-center justify-between gap-2.5 border-b border-[#edf1f4] pb-2.5 shrink-0">
                    <div class="flex items-center gap-2.5">
                        <div class="w-9 h-9 rounded-xl bg-[#edf7f7] border border-[#d9eded] flex items-center justify-center text-[#087f8c] shrink-0">
                            <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 10V3L4 14h7v7l9-11h-7z" />
                            </svg>
                        </div>
                        <div>
                            <h2 class="text-base font-bold text-[#14283f]">สัญญาณคลื่นไฟฟ้าสมอง (Unicorn Core 4)</h2>
                            <p class="text-xs font-medium text-slate-600 mt-0.5">ตรวจสอบเสถียรภาพอิเล็กโทรดและคลื่น SSVEP แบบเรียลไทม์ (Pz, O1, O2 • 4–45 Hz)</p>
                        </div>
                    </div>
                    <div id="stimcal-eeg-quality" class="px-3 py-1.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 font-mono text-xs font-bold transition-colors">
                        ความสมบูรณ์: 0% (ยังไม่เชื่อมต่อ)
                    </div>
                </div>
                <div class="grid grid-cols-3 gap-2.5 shrink-0">
                    ${chCard(1, "Pz")}${chCard(2, "O1")}${chCard(3, "O2")}
                </div>
                <div class="relative w-full bg-white rounded-xl border border-[#dfe7ed] overflow-hidden shadow-inner" style="height:235px">
                    <canvas id="stimcal-eeg-canvas" class="w-full h-full block"></canvas>
                    <div class="absolute top-0 left-0 bottom-0 flex flex-col justify-around py-2 px-2.5 pointer-events-none">
                        ${tag("bg-emerald-50/95 border border-emerald-200 text-emerald-700", "Ch1 (Pz) ±100µV")}
                        ${tag("bg-sky-50/95 border border-sky-200 text-sky-700", "Ch2 (O1) ±100µV")}
                        ${tag("bg-amber-50/95 border border-amber-200 text-amber-700", "Ch3 (O2) ±100µV")}
                    </div>
                </div>
            </div>`;
    }
    function recalibrateAll() {
        if (run) { showToastSafe("กำลัง Calibrate อยู่ กรุณาหยุดก่อน"); return; }
        const s = S();
        if (!s.participantId) return;
        if (!window.confirm(`Calibrate ใหม่ทั้งหมดสำหรับ ${s.participantId}?\nผลเดิมทั้ง 30 Trials (Preference, PSD, z-score, ไม่พิจารณา) จะถูกล้าง แล้วเริ่มใหม่ด้วยลำดับ Trial ที่สุ่มใหม่`)) return;
        s.trials.forEach(t => {
            Object.assign(t, {
                preference: null, rating_rt_ms: null, target_psd: null, psd_threshold: null,
                psd_0_2: null, psd_2_4: null, psd_4_6: null, pred_label: null, noise_psd: null, snr: null, class_scores: null,
                exclude: false, attempts: 0, recorded_at: null, source: null, data_gap: false, max_gap_s: null,
                history: [], last_seq: null
            });
        });
        s.trialOrder = null;   // สุ่มลำดับใหม่
        s.locks = {};          // Calibrate ใหม่ทั้งหมด -> ปลดล็อกทุกความถี่ และเริ่มนับรอบแรกใหม่
        s.round1Done = false;
        if (state.personalizedStim && state.personalizedStim.participantId === s.participantId) {
            state.personalizedStim = null;
            if (typeof setPersonalizedMode === "function") setPersonalizedMode(false);
            if (typeof renderProtocolMatrix === "function") renderProtocolMatrix();
        }
        evalLocal();
        scheduleSave(0);
        renderPanel();
        start();
    }
    function toggleTable() {
        const host = document.getElementById("stim-calibration-panel");
        if (!host) return;
        host.dataset.open = host.dataset.open === "false" ? "true" : "false";
        renderPanel();
    }

    function init() {
        S();
        evalLocal();
        renderPanel();
        fetch(`${baseUrl()}/api/calibration/config`).then(r => r.ok ? r.json() : null).then(cfg => {
            if (!cfg) return;
            S().delta = Number(cfg.delta ?? DEFAULT_DELTA);
            if (cfg.pass_method === "snr" || cfg.pass_method === "z") PASS_METHOD = cfg.pass_method;
            if (Number.isFinite(Number(cfg.max_recal_rounds))) MAX_RECAL_ROUNDS = Number(cfg.max_recal_rounds);
            if (Number.isFinite(Number(cfg.fallback_weak_z))) FALLBACK_WEAK_Z = Number(cfg.fallback_weak_z);
            if (Number.isFinite(Number(cfg.fallback_weak_snr))) FALLBACK_WEAK_SNR = Number(cfg.fallback_weak_snr);
            if (Number.isFinite(Number(cfg.snr_min))) SNR_MIN = Number(cfg.snr_min);
            S().simulate = Boolean(cfg.simulate);
            S().excel = cfg.excel;
            evalLocal();
            renderPanel();
        }).catch(() => { });
        setInterval(renderStatusChips, 3000);
    }

    return {
        FREQ_BASES, FREQ_POS, STIM_IDS, buildTrialPlan, evaluateParticipant,
        init, renderPanel, renderPreview, setIdleRender, openPOV, start, pause, resume, stop, isRunning, isActive,
        setPreference, setExclude, setDelta, rerunFreq, retestTies, rerunOne, recalibrateAll,
        operatorRate, applyPersonalized, downloadExcel, onSubjectChanged, onBackendMessage, toggleTable,
        isCalibrateFirst, _state: () => S()
    };
})();
window.StimCalibration = StimCalibration;
if (typeof module !== "undefined") module.exports = StimCalibration;
