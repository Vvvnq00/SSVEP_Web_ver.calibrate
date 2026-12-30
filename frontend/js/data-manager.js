/**
 * js/data-manager.js
 * แท็บ 04 "ข้อมูลอาสาสมัคร" (components/stage4-data.js)
 *
 *   หน้ารายชื่อ   : ทุกคน (รหัส • ลงทะเบียน • วันที่ทดลอง • แก้ไขล่าสุด • ไฟล์ • ขนาด) + ไฟล์รวม + ดาวน์โหลดทุกคน
 *   หน้ารายละเอียด: คลิกแถว -> แก้ข้อมูลลงทะเบียน, Calibrate ตัวกระตุ้น/PERCLOS, ความแม่นยำ/ITR/PERCLOS,
 *                   คะแนนความล้า, รายการไฟล์ (เลือกได้) -> ดาวน์โหลด .zip / ทีละไฟล์ / ย้ายไปถังขยะ
 *   ถังขยะ        : กู้คืน / ลบถาวร / ล้างทั้งหมด — ลบถาวรอัตโนมัติเมื่อครบ 30 วัน
 *   ทุกการลบมีป็อปอัพยืนยัน (confirmDialog)
 *
 * Backend: routes/participants.py
 */
const DataManager = (() => {
    // ================================================================== state
    let list = [];
    let shared = [];
    let trashDays = 30;
    let trashCount = 0;
    let detail = null;            // {summary, files} ของคนที่เปิดอยู่
    const selected = new Set();   // file id ที่ติ๊กเลือกในหน้ารายละเอียด

    const CATEGORIES = {
        registration: "ข้อมูลลงทะเบียน",
        calibration_stim: "Calibrate ตัวกระตุ้น",
        calibration_raw_eeg: "สัญญาณสมองราย Trial (Calibration)",
        recording: "สัญญาณสมองต่อเนื่อง (.mat / CSV)",
        report: "รายงานการทดลอง (PERCLOS, ความแม่นยำ, ITR, คะแนนความล้า)",
        perclos_calibration: "Calibrate PERCLOS",
    };

    // ================================================================== helpers
    const base = () => (typeof getBackendBaseUrl === "function" ? getBackendBaseUrl() : "");
    const $ = (id) => document.getElementById(id);
    const esc = (s) => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    const toast = (m) => (typeof showToast === "function" ? showToast(m) : console.log(m));
    const fmt = (v, d = 2) => (v === null || v === undefined || v === "" || Number.isNaN(Number(v)) ? "—" : Number(v).toFixed(d));
    const fmtSize = (b) => b == null ? "—" : b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1048576).toFixed(1)} MB`;
    const fmtTime = (iso) => iso ? esc(String(iso).replace("T", " ").slice(0, 16)) : "—";
    const yesNo = (v, y, n) => v === true ? y : v === false ? n : "—";
    const shortCond = (c) => String(c || "-").replace("Checkerboard", "CB").replace("Dot 80", "D80").replace("Dot 160", "D160")
        .replace("_Fundamental", "·F").replace("_Harmonic", "·M").replace("_Mixed", "·M").replace("Personalized", "Pers");

    async function api(path, opts = {}) {
        const r = await fetch(`${base()}${path}`, opts);
        if (!r.ok) {
            let msg = `HTTP ${r.status}`;
            try { msg = (await r.json()).detail || msg; } catch (e) { }
            throw new Error(msg);
        }
        return r;
    }
    const json = (method, body) => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

    async function saveBlob(response, fallbackName) {
        const blob = await response.blob();
        const m = /filename\*=UTF-8''([^;]+)/.exec(response.headers.get("Content-Disposition") || "");
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = m ? decodeURIComponent(m[1]) : fallbackName;
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    }

    // ป็อปอัพยืนยัน (ใช้กับทุกการลบ) -> Promise<boolean>
    function confirmDialog({ title, message, items = [], confirmText = "ยืนยันการลบ", danger = true }) {
        return new Promise(resolve => {
            $("dm-confirm-modal")?.remove();
            const wrap = document.createElement("div");
            wrap.id = "dm-confirm-modal";
            wrap.className = "fixed inset-0 z-[100] bg-slate-900/45 flex items-center justify-center p-4";
            const list = items.length ? `
                <div class="mt-3 max-h-40 overflow-y-auto rounded-lg border border-[#edf1f4] bg-[#f8fafc] px-3 py-2 text-[13px] font-mono text-slate-600">
                    ${items.slice(0, 30).map(i => `<div class="truncate">${esc(i)}</div>`).join("")}
                    ${items.length > 30 ? `<div>… และอีก ${items.length - 30} รายการ</div>` : ""}
                </div>` : "";
            wrap.innerHTML = `
                <div class="bg-white rounded-2xl shadow-xl w-full max-w-md p-5" role="dialog" aria-modal="true">
                    <div class="flex items-start gap-3">
                        <div class="w-10 h-10 rounded-xl ${danger ? "bg-rose-50 text-rose-600 border border-rose-200" : "bg-[#edf7f7] text-[#087f8c] border border-[#d9eded]"} flex items-center justify-center shrink-0 text-lg">${danger ? "!" : "?"}</div>
                        <div class="min-w-0">
                            <h3 class="text-base font-bold text-[#14283f]">${esc(title)}</h3>
                            <p class="text-sm text-slate-600 mt-1 whitespace-pre-line">${esc(message)}</p>
                        </div>
                    </div>
                    ${list}
                    <div class="flex justify-end gap-2 mt-5">
                        <button type="button" data-act="cancel" class="px-4 py-2 rounded-xl bg-white border border-slate-300 text-sm font-bold text-slate-700 hover:bg-slate-50 cursor-pointer">ยกเลิก</button>
                        <button type="button" data-act="ok" class="px-4 py-2 rounded-xl text-sm font-bold text-white cursor-pointer ${danger ? "bg-rose-600 hover:bg-rose-700" : "bg-[#087f8c] hover:bg-[#076875]"}">${esc(confirmText)}</button>
                    </div>
                </div>`;
            const close = (v) => { wrap.remove(); document.removeEventListener("keydown", onKey, true); resolve(v); };
            const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); close(false); } };
            wrap.addEventListener("click", (e) => {
                if (e.target === wrap) return close(false);
                const act = e.target.closest("button")?.dataset.act;
                if (act) close(act === "ok");
            });
            document.addEventListener("keydown", onKey, true);
            document.body.appendChild(wrap);
            wrap.querySelector('[data-act="cancel"]').focus();
        });
    }

    // ================================================================== list page
    async function load() {
        const host = $("dm-list");
        if (host && !list.length) host.innerHTML = `<div class="p-6 text-sm text-slate-500">กำลังโหลด...</div>`;
        try {
            const d = await (await api("/api/participants")).json();
            list = d.participants || [];
            shared = d.shared_files || [];
            trashDays = d.trash_days || 30;
            trashCount = d.trash_count || 0;
        } catch (e) {
            if (host) host.innerHTML = `<div class="p-6 text-sm text-rose-700">โหลดข้อมูลไม่สำเร็จ: ${esc(e.message)}</div>`;
            return;
        }
        const btn = $("dm-trash-btn");
        if (btn) btn.textContent = `🗑 ถังขยะ (${trashCount})`;
        renderShared();
        renderList();
        if (detail) await openDetail(detail.summary.participant_id, true);
    }

    function renderShared() {
        const host = $("dm-shared");
        if (!host) return;
        if (!shared.length) { host.innerHTML = ""; return; }
        host.innerHTML = `
            <div class="flex flex-wrap items-center gap-2 text-xs">
                <span class="font-bold text-slate-500">ไฟล์รวมทุกคน:</span>
                ${shared.map(f => `
                    <a href="${base()}/api/shared-files/${encodeURIComponent(f.name)}" title="${esc(f.label)} • แก้ไขล่าสุด ${fmtTime(f.modified)}"
                        class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white border border-[#d9eded] text-[#076875] font-bold hover:bg-[#edf7f7]">
                        ↓ ${esc(f.name)} <span class="font-normal text-slate-500">${fmtSize(f.size)}</span></a>`).join("")}
            </div>`;
    }

    function renderList() {
        const host = $("dm-list");
        if (!host) return;
        const q = ($("dm-search")?.value || "").trim().toLowerCase();
        const rows = list.filter(p => !q || String(p.participant_id).toLowerCase().includes(q));
        if (!rows.length) {
            host.innerHTML = `<div class="p-6 text-sm text-slate-500">${list.length ? "ไม่พบรหัสที่ค้นหา" : "ยังไม่มีข้อมูลอาสาสมัคร"}</div>`;
            return;
        }
        host.innerHTML = `
            <div class="overflow-x-auto">
            <table class="w-full text-left text-sm">
                <thead class="bg-[#f1f5f9] text-[13px] font-bold text-slate-500">
                    <tr>
                        <th class="py-2.5 px-4">รหัส</th><th class="py-2.5 px-4">ข้อมูลลงทะเบียน</th>
                        <th class="py-2.5 px-4">วันที่ทดลอง</th><th class="py-2.5 px-4">แก้ไขล่าสุด</th>
                        <th class="py-2.5 px-4 text-right">ไฟล์</th><th class="py-2.5 px-4 text-right">ขนาด</th><th class="py-2.5 px-4"></th>
                    </tr>
                </thead>
                <tbody>${rows.map(rowHtml).join("")}</tbody>
            </table>
            </div>`;
    }

    function rowHtml(p) {
        const r = p.registration || {};
        const pid = esc(p.participant_id);
        return `
            <tr class="border-t border-[#edf1f4] hover:bg-[#f4fafa] cursor-pointer" onclick="DataManager.openDetail('${pid}')">
                <td class="py-2.5 px-4 font-mono font-bold text-[#076875]">${pid}${p.registered_file ? "" : ` <span class="text-[10px] font-normal text-amber-700" title="ยังไม่มีไฟล์ลงทะเบียน — ข้อมูลดึงจากไฟล์อื่น">*</span>`}</td>
                <td class="py-2.5 px-4 text-xs">${esc(r.age ?? "—")} ปี • ${esc(String(r.gender ?? "—").replace(/ \(.*\)$/, ""))}<br><span class="text-slate-500">${yesNo(r.receive_feedback, "รับฟีดแบ๊ก", "ไม่รับฟีดแบ๊ก")} • ${yesNo(r.calibrate_first, "ปรับเทียบ", "ไม่ปรับเทียบ")}</span></td>
                <td class="py-2.5 px-4 text-xs font-mono">${(p.dates || []).map(esc).join("<br>") || "—"}</td>
                <td class="py-2.5 px-4 text-xs font-mono">${fmtTime(p.last_modified)}</td>
                <td class="py-2.5 px-4 text-xs font-mono text-right">${p.file_count ?? 0}</td>
                <td class="py-2.5 px-4 text-xs font-mono text-right">${fmtSize(p.total_size)}</td>
                <td class="py-2.5 px-4 text-right whitespace-nowrap">
                    <button type="button" title="ดาวน์โหลดข้อมูลทั้งหมดของ ${pid} (.zip)" onclick="event.stopPropagation(); DataManager.downloadZip('${pid}', false)"
                        class="px-2.5 py-1.5 rounded-lg bg-white border border-[#d9eded] text-[#076875] text-xs font-bold hover:bg-[#edf7f7] cursor-pointer">↓ ดาวน์โหลด</button>
                    <span class="ml-1 text-slate-400">›</span>
                </td>
            </tr>`;
    }

    function showView(which) {
        $("dm-list-view")?.classList.toggle("hidden", which !== "list");
        $("dm-detail-view")?.classList.toggle("hidden", which !== "detail");
        window.scrollTo({ top: 0, behavior: "smooth" });
    }

    function backToList() {
        detail = null;
        selected.clear();
        showView("list");
        renderList();
    }

    // ================================================================== detail page
    async function openDetail(pid, refresh = false) {
        const host = $("dm-detail-view");
        if (!host) return;
        if (!refresh) selected.clear();
        if (!refresh) {
            host.innerHTML = `<div class="clinical-card p-5 text-sm text-slate-500">กำลังโหลด ${esc(pid)}...</div>`;
            showView("detail");
        }
        try {
            detail = await (await api(`/api/participants/${encodeURIComponent(pid)}`)).json();
        } catch (e) {
            host.innerHTML = `<div class="clinical-card p-5 text-sm text-rose-700">โหลดไม่สำเร็จ: ${esc(e.message)}
                <button type="button" onclick="DataManager.backToList()" class="ml-3 underline">กลับ</button></div>`;
            return;
        }
        const ids = new Set((detail.files || []).map(f => f.id));
        [...selected].forEach(id => { if (!ids.has(id)) selected.delete(id); });
        renderDetail();
    }

    const box = (title, body, extra = "") => `
        <div class="rounded-xl border border-[#e2e8f0] p-3">
            <div class="flex items-center justify-between gap-2 mb-2"><div class="text-xs font-bold text-[#334155]">${title}</div>${extra}</div>
            ${body}
        </div>`;
    const empty = `<div class="text-xs text-slate-400">ยังไม่มีข้อมูล</div>`;

    function registrationForm(r) {
        const opt = (v, label, cur) => `<option value="${esc(v)}" ${String(cur) === String(v) ? "selected" : ""}>${esc(label)}</option>`;
        const unknown = (cur) => `<option value="" ${cur == null || cur === "" ? "selected" : ""}>— ไม่ทราบ —</option>`;
        const sel = "mt-1 w-full px-2.5 py-1.5 rounded-lg border border-[#dfe7ed] text-sm";
        return `
            <div class="grid grid-cols-2 md:grid-cols-4 gap-2.5">
                <label class="text-[13px] font-bold text-slate-500">อายุ (ปี)
                    <input id="dm-age" type="number" min="1" max="120" value="${esc(r.age ?? "")}" class="${sel} font-mono"></label>
                <label class="text-[13px] font-bold text-slate-500">เพศ
                    <select id="dm-gender" class="${sel}">${r.gender ? "" : unknown(r.gender)}
                        ${["ชาย (Male)", "หญิง (Female)", "ไม่ระบุ (Unspecified)"].map(v => opt(v, v.replace(/ \(.*\)$/, ""), r.gender)).join("")}</select></label>
                <label class="text-[13px] font-bold text-slate-500">การรับฟีดแบ๊ก
                    <select id="dm-feedback" class="${sel}">${unknown(r.receive_feedback)}
                        ${opt("true", "รับฟีดแบ๊ก", r.receive_feedback)}${opt("false", "ไม่รับฟีดแบ๊ก", r.receive_feedback)}</select></label>
                <label class="text-[13px] font-bold text-slate-500">Stim Calibration
                    <select id="dm-calib" class="${sel}">${unknown(r.calibrate_first)}
                        ${opt("true", "Calibrate ก่อนการกระตุ้น", r.calibrate_first)}${opt("false", "ไม่มี Calibrate", r.calibrate_first)}</select></label>
            </div>
            <div class="flex flex-wrap items-center justify-between gap-2 mt-2.5">
                <button type="button" onclick="DataManager.saveRegistration()" class="px-3 py-1.5 rounded-lg teal-gradient-btn text-xs font-bold cursor-pointer">บันทึกการแก้ไข</button>
            </div>`;
    }

    function calibrationBox(c) {
        if (!c) return empty;
        const rows = Object.entries(c.best || {}).map(([fb, v]) =>
            `<tr class="border-t border-[#edf1f4]"><td class="py-1 pr-3 font-mono text-xs font-bold">${esc(fb)} Hz</td><td class="py-1 font-mono text-xs">${esc(v || "ยังไม่ครบ")}</td></tr>`).join("");
        return `<div class="text-xs text-slate-600 mb-1.5">ทำแล้ว ${c.trials_done ?? 0}/30 Trials • Pass ${c.passed ?? 0}</div><table class="w-full">${rows}</table>`;
    }

    function perclosCalibrationBox(pc) {
        if (!pc.length) return empty;
        return `<table class="w-full text-xs">
            <thead class="text-[10px] text-slate-500"><tr><th class="text-left py-1">เวลา</th><th class="text-right">Threshold L</th><th class="text-right">Threshold R</th><th class="text-right">ความแม่นยำ</th><th class="text-right">สถานะ</th></tr></thead>
            <tbody>${pc.map(x => `<tr class="border-t border-[#edf1f4] font-mono"><td class="py-1">${esc(x.timestamp)}</td><td class="text-right">${fmt(x.left_threshold, 3)}</td><td class="text-right">${fmt(x.right_threshold, 3)}</td><td class="text-right">${esc(x.accuracy ?? "—")}</td><td class="text-right">${esc(x.status ?? "—")}</td></tr>`).join("")}</tbody></table>`;
    }

    function conditionBox(s) {
        const conds = s.conditions || [];
        if (!conds.length) return `<div class="text-xs text-slate-400">ยังไม่มีรายงานการทดลอง</div>`;
        return `<table class="w-full text-xs">
            <thead class="text-[10px] text-slate-500"><tr><th class="text-left py-1">เงื่อนไข</th><th class="text-right">ถูก/ทั้งหมด</th><th class="text-right">ความแม่นยำ</th><th class="text-right">ITR (Stim)</th><th class="text-right">ITR (Trial)</th><th class="text-right">PERCLOS เฉลี่ย</th><th class="text-left pl-3">ช่วงเวลา</th></tr></thead>
            <tbody>${conds.map(x => `<tr class="border-t border-[#edf1f4] font-mono"><td class="py-1">${esc(x.condition)}</td><td class="text-right">${x.correct}/${x.trials}</td><td class="text-right font-bold">${fmt(x.accuracy_pct, 1)}%</td><td class="text-right">${fmt(x.stim_itr)}</td><td class="text-right">${fmt(x.trial_itr)}</td><td class="text-right">${fmt(x.perclos_mean, 3)}</td><td class="pl-3 text-[10px] text-slate-500">${fmtTime(x.first)} → ${esc(String(x.last || "").slice(11, 16))}</td></tr>`).join("")}</tbody></table>
            <div class="text-[10px] text-slate-500 mt-1">ITR หน่วย bits/min (Wolpaw, N = 5) • ${conds.some(x => x.itr_source === "computed") ? "บางเงื่อนไขคำนวณจาก Trial_Log (รายงานรุ่นก่อนไม่มีชีต ITR)" : "จากชีต ITR_Condition ในรายงาน"} • ไฟล์ ${esc(s.report_file || "")}</div>`;
    }

    function fatigueBox(s) {
        const cps = s.fatigue_checkpoints || [];
        const ff = s.final_fatigue || {};
        if (!cps.length && ff.mental == null) return empty;
        return `
            ${ff.mental != null ? `<div class="text-xs mb-1.5">ประเมินสุดท้าย: ความล้าทางจิตใจ <b>${esc(ff.mental)}</b>/5 • ความล้าทางตา <b>${esc(ff.eye)}</b>/5</div>` : ""}
            <table class="w-full text-xs"><thead class="text-[10px] text-slate-500"><tr><th class="text-left py-1">เงื่อนไข</th><th class="text-right">รอบ</th><th class="text-right">จิตใจ (1–5)</th><th class="text-right">ตา (1–5)</th><th class="text-right">ระดับ EEG (โมเดล)</th><th class="text-right">PERCLOS</th><th class="text-right">ทำต่อ</th></tr></thead>
            <tbody>${cps.map(x => `<tr class="border-t border-[#edf1f4] font-mono"><td class="py-1">${esc(shortCond(x.condition))}</td><td class="text-right">${esc(x.trial)}</td><td class="text-right">${esc(x.mental)}</td><td class="text-right">${esc(x.eye)}</td><td class="text-right">${esc(x.eeg_level ?? "—")}</td><td class="text-right">${fmt(x.perclos, 3)}</td><td class="text-right">${esc(x.will_continue)}</td></tr>`).join("")}</tbody></table>`;
    }

    function filesBox(pid, files) {
        const groups = {};
        files.forEach(f => { (groups[f.category] = groups[f.category] || []).push(f); });
        const body = Object.keys(CATEGORIES).filter(k => groups[k]).map(k => {
            const fs = groups[k];
            return `
                <div class="mb-3">
                    <label class="flex items-center gap-2 text-xs font-bold text-[#334155] mb-1 cursor-pointer">
                        <input type="checkbox" data-group="${k}" ${fs.every(f => selected.has(f.id)) ? "checked" : ""} onchange="DataManager.toggleGroup('${k}', this.checked)">
                        ${CATEGORIES[k]} <span class="font-normal text-slate-500">(${fs.length} • ${fmtSize(fs.reduce((a, f) => a + (f.size || 0), 0))})</span>
                    </label>
                    <div class="max-h-48 overflow-y-auto border border-[#edf1f4] rounded-lg">
                        ${fs.map(f => `
                            <label class="flex items-center gap-2 px-2 py-1 border-t border-[#f1f5f9] first:border-t-0 text-xs cursor-pointer hover:bg-[#f8fafc]">
                                <input type="checkbox" data-id="${esc(f.id)}" ${selected.has(f.id) ? "checked" : ""} onchange="DataManager.toggleFile(this.dataset.id, this.checked)">
                                <span class="font-mono flex-1 truncate" title="${esc(f.id)}">${esc(f.name)}</span>
                                <span class="font-mono text-slate-500 w-16 text-right">${fmtSize(f.size)}</span>
                                <span class="font-mono text-slate-400 w-32 text-right hidden md:inline">${fmtTime(f.modified)}</span>
                                <a href="${base()}/api/participants/${encodeURIComponent(pid)}/file?id=${encodeURIComponent(f.id)}" onclick="event.stopPropagation()" title="ดาวน์โหลดไฟล์นี้" class="text-[#076875] font-bold hover:underline px-1">↓</a>
                            </label>`).join("")}
                    </div>
                </div>`;
        }).join("") || `<div class="text-xs text-slate-400">ไม่มีไฟล์</div>`;
        const n = selected.size;
        const btn = "px-2.5 py-1 rounded-lg text-[13px] font-bold cursor-pointer disabled:opacity-40";
        const actions = `
            <div class="flex flex-wrap gap-2">
                <button type="button" onclick="DataManager.selectAll(true)" class="${btn} bg-white border border-slate-300">เลือกทั้งหมด</button>
                <button type="button" onclick="DataManager.selectAll(false)" class="${btn} bg-white border border-slate-300">ยกเลิกเลือก</button>
                <button type="button" id="dm-dl-sel" onclick="DataManager.downloadZip('${esc(pid)}', true)" ${n ? "" : "disabled"} class="${btn} teal-gradient-btn">↓ ไฟล์ที่เลือก (${n}) .zip</button>
                <button type="button" onclick="DataManager.downloadZip('${esc(pid)}', false)" class="${btn} bg-white border border-[#d9eded] text-[#076875]">↓ ทั้งหมด (.zip)</button>
                <button type="button" id="dm-trash-sel" onclick="DataManager.trashSelected()" ${n ? "" : "disabled"} class="${btn} bg-white border border-rose-300 text-rose-700">🗑 ลบข้อมูล</button>
            </div>`;
        return box(`ไฟล์ทั้งหมด (${files.length} • ${fmtSize(files.reduce((a, f) => a + (f.size || 0), 0))})`, body , actions);
    }
    function renderDetail() {
        const host = $("dm-detail-view");
        if (!host || !detail) return;
        const s = detail.summary || {};
        const pid = s.participant_id;
        host.innerHTML = `
            <div class="clinical-card p-4 sm:p-5 space-y-4">
                <div class="flex flex-wrap items-center justify-between gap-2 border-b border-[#edf1f4] pb-3">
                    <div class="flex items-center gap-3">
                        <button type="button" onclick="DataManager.backToList()" class="px-3 py-1.5 rounded-lg bg-white border border-slate-300 text-xs font-bold text-slate-700 hover:bg-slate-50 cursor-pointer">← รายชื่อทั้งหมด</button>
                        <h3 class="text-base font-bold text-[#14283f]">อาสาสมัคร <span class="font-mono text-[#076875]">${esc(pid)}</span></h3>
                        <span class="text-xs text-slate-500">วันที่ทดลอง: ${(s.dates || []).map(esc).join(", ") || "—"} • แก้ไขล่าสุด ${fmtTime(s.last_modified)}</span>
                    </div>
                    <button type="button" onclick="DataManager.trashAll()" class="px-3 py-1.5 rounded-lg bg-white border border-rose-300 text-rose-700 text-xs font-bold hover:bg-rose-50 cursor-pointer">🗑 ลบข้อมูลทั้งหมด</button>
                </div>
                ${box("ข้อมูลลงทะเบียน", registrationForm(s.registration || {}))}
                ${filesBox(pid, detail.files || [])}
            </div>`;
    }

    // ---------------------------------------------------------------- selection
    function updateSelectionButtons() {
        const n = selected.size;
        const dl = $("dm-dl-sel"), tr = $("dm-trash-sel");
        if (dl) { dl.disabled = !n; dl.textContent = `↓ ไฟล์ที่เลือก (${n}) .zip`; }
        if (tr) tr.disabled = !n;
        document.querySelectorAll("#dm-detail-view input[data-group]").forEach(cb => {
            const ids = (detail?.files || []).filter(f => f.category === cb.dataset.group).map(f => f.id);
            cb.checked = ids.length > 0 && ids.every(id => selected.has(id));
        });
    }
    function toggleFile(id, on) { on ? selected.add(id) : selected.delete(id); updateSelectionButtons(); }
    function toggleGroup(cat, on) {
        (detail?.files || []).filter(f => f.category === cat).forEach(f => on ? selected.add(f.id) : selected.delete(f.id));
        document.querySelectorAll("#dm-detail-view input[data-id]").forEach(cb => { cb.checked = selected.has(cb.dataset.id); });
        updateSelectionButtons();
    }
    function selectAll(on) {
        selected.clear();
        if (on) (detail?.files || []).forEach(f => selected.add(f.id));
        document.querySelectorAll("#dm-detail-view input[data-id]").forEach(cb => { cb.checked = selected.has(cb.dataset.id); });
        updateSelectionButtons();
    }

    // ================================================================== actions
    async function saveRegistration() {
        if (!detail) return;
        const pid = detail.summary.participant_id;
        const tri = (id) => ({ true: true, false: false })[$(id)?.value] ?? null;
        const age = parseInt($("dm-age")?.value, 10);
        try {
            await api(`/api/participants/${encodeURIComponent(pid)}`, json("PUT", {
                age: Number.isFinite(age) ? age : null, gender: $("dm-gender")?.value || null,
                receive_feedback: tri("dm-feedback"), calibrate_first: tri("dm-calib"),
            }));
            toast(`บันทึกข้อมูลลงทะเบียน ${pid} แล้ว`);
            await load();
        } catch (e) { toast(`บันทึกไม่สำเร็จ: ${e.message}`); }
    }

    async function downloadZip(pid, onlySelected) {
        const ids = onlySelected ? [...selected] : null;
        if (onlySelected && !ids.length) return;
        toast("กำลังเตรียมไฟล์ .zip ...");
        try {
            await saveBlob(await api(`/api/participants/${encodeURIComponent(pid)}/zip`, json("POST", { file_ids: ids })), `${pid}.zip`);
        } catch (e) { toast(`ดาวน์โหลดไม่สำเร็จ: ${e.message}`); }
    }

    async function downloadAll() {
        toast("กำลังรวมข้อมูลของอาสาสมัครทุกคน (.zip) ...");
        try {
            await saveBlob(await api("/api/participants/zip-all"), "SSVEP_all_participants.zip");
        } catch (e) { toast(`ดาวน์โหลดไม่สำเร็จ: ${e.message}`); }
    }

    async function moveToTrash(body) {
        const pid = detail.summary.participant_id;
        try {
            const m = await (await api(`/api/participants/${encodeURIComponent(pid)}/trash`, json("POST", body))).json();
            toast(`ย้ายไปถังขยะแล้ว ${m.items.length} รายการ • ลบถาวรอัตโนมัติวันที่ ${String(m.purge_at).slice(0, 10)}`);
            selected.clear();
            if (body.whole) backToList();
            await load();
        } catch (e) { toast(`ลบไม่สำเร็จ: ${e.message}`); }
    }

    async function trashSelected() {
        if (!detail || !selected.size) return;
        const pid = detail.summary.participant_id;
        const names = (detail.files || []).filter(f => selected.has(f.id)).map(f => f.name);
        const ok = await confirmDialog({
            title: `ย้ายไฟล์ ${names.length} รายการไปถังขยะ?`,
            message: `อาสาสมัคร ${pid}\nกู้คืนได้ภายใน ${trashDays} วัน หลังจากนั้นระบบจะลบถาวรอัตโนมัติ`,
            items: names, confirmText: "ย้ายไปถังขยะ",
        });
        if (ok) moveToTrash({ file_ids: [...selected], whole: false });
    }

    async function trashAll() {
        if (!detail) return;
        const pid = detail.summary.participant_id;
        const ok = await confirmDialog({
            title: `ลบข้อมูลทั้งหมดของ ${pid} ?`,
            message: `ไฟล์ทั้งหมด ${(detail.files || []).length} รายการ \nกู้คืนได้ภายใน ${trashDays} วัน หลังจากนั้นระบบจะลบถาวรอัตโนมัติ`,
            confirmText: "ย้ายไปถังขยะ",
        });
        if (ok) moveToTrash({ whole: true });
    }

    // ================================================================== trash
    async function openTrash() {
        let items = [];
        try { items = (await (await api("/api/trash")).json()).items || []; }
        catch (e) { toast(`โหลดถังขยะไม่สำเร็จ: ${e.message}`); return; }
        $("dm-trash-modal")?.remove();
        const daysLeft = (iso) => Math.max(0, Math.ceil((new Date(iso) - new Date()) / 86400000));
        const wrap = document.createElement("div");
        wrap.id = "dm-trash-modal";
        wrap.className = "fixed inset-0 z-[90] bg-slate-900/40 flex items-center justify-center p-4";
        const btn = "px-2.5 py-1 rounded-lg font-bold cursor-pointer";
        wrap.innerHTML = `
            <div class="bg-white rounded-2xl shadow-xl w-full max-w-3xl max-h-[85vh] flex flex-col">
                <div class="flex items-center justify-between gap-3 px-5 py-3 border-b border-[#edf1f4]">
                    <div><div class="text-base font-bold text-[#14283f]">ถังขยะ (${items.length})</div><div class="text-[13px] text-slate-500">ลบถาวรอัตโนมัติเมื่อครบ ${trashDays} วันนับจากวันที่ย้าย</div></div>
                    <div class="flex gap-2">
                        ${items.length ? `<button type="button" onclick="DataManager.emptyTrash()" class="${btn} text-xs bg-white border border-rose-300 text-rose-700">ลบถาวรทั้งหมด</button>` : ""}
                        <button type="button" class="${btn} text-xs border border-slate-300" onclick="document.getElementById('dm-trash-modal').remove()">ปิด</button>
                    </div>
                </div>
                <div class="overflow-y-auto p-4">
                    ${items.length ? `<table class="w-full text-xs"><thead class="text-[10px] text-slate-500"><tr><th class="text-left py-1">รหัส</th><th class="text-left">ประเภท</th><th class="text-right">รายการ</th><th class="text-left pl-3">ย้ายเมื่อ</th><th class="text-right">ลบถาวรใน</th><th></th></tr></thead><tbody>
                        ${items.map(m => `<tr class="border-t border-[#edf1f4]">
                            <td class="py-1.5 font-mono font-bold">${esc(m.participant_id)}</td>
                            <td>${m.scope === "participant" ? "ทั้งคน" : "บางไฟล์"}</td>
                            <td class="text-right font-mono" title="${esc(m.items.map(i => i.id).join("\n"))}">${m.items.length}</td>
                            <td class="pl-3 font-mono">${fmtTime(m.deleted_at)}</td>
                            <td class="text-right font-mono">${daysLeft(m.purge_at)} วัน</td>
                            <td class="text-right whitespace-nowrap">
                                <button type="button" onclick="DataManager.restore('${esc(m.trash_id)}')" class="${btn} bg-white border border-[#d9eded] text-[#076875]">กู้คืน</button>
                                <button type="button" onclick="DataManager.deleteForever('${esc(m.trash_id)}')" class="${btn} bg-white border border-rose-300 text-rose-700">ลบถาวร</button>
                            </td>
                        </tr>`).join("")}</tbody></table>` : `<div class="text-sm text-slate-500">ถังขยะว่าง</div>`}
                </div>
            </div>`;
        wrap.addEventListener("click", (e) => { if (e.target === wrap) wrap.remove(); });
        document.body.appendChild(wrap);
    }

    async function restore(tid) {
        try {
            const r = await (await api(`/api/trash/${encodeURIComponent(tid)}/restore`, { method: "POST" })).json();
            toast(r.conflicts && r.conflicts.length ? `กู้คืนแล้ว แต่มี ${r.conflicts.length} ไฟล์ชื่อซ้ำกับที่มีอยู่ (ยังอยู่ในถังขยะ)` : "กู้คืนเรียบร้อย");
            await openTrash();
            await load();
        } catch (e) { toast(`กู้คืนไม่สำเร็จ: ${e.message}`); }
    }

    async function deleteForever(tid) {
        const ok = await confirmDialog({
            title: "ลบถาวร?", message: "ไฟล์ในรายการนี้จะถูกลบออกจากเครื่องทันที และกู้คืนไม่ได้อีก",
            confirmText: "ลบถาวร",
        });
        if (!ok) return;
        try {
            await api(`/api/trash/${encodeURIComponent(tid)}`, { method: "DELETE" });
            toast("ลบถาวรแล้ว");
            await openTrash();
            await load();
        } catch (e) { toast(`ลบไม่สำเร็จ: ${e.message}`); }
    }

    async function emptyTrash() {
        const ok = await confirmDialog({
            title: "ลบถาวรทุกรายการในถังขยะ?", message: "ไฟล์ทั้งหมดในถังขยะจะถูกลบออกจากเครื่องทันที และกู้คืนไม่ได้อีก",
            confirmText: "ลบถาวรทั้งหมด",
        });
        if (!ok) return;
        try {
            const r = await (await api("/api/trash", { method: "DELETE" })).json();
            toast(`ลบถาวรแล้ว ${r.deleted} รายการ`);
            await openTrash();
            await load();
        } catch (e) { toast(`ลบไม่สำเร็จ: ${e.message}`); }
    }

    return {
        load, renderList, openDetail, backToList,
        toggleFile, toggleGroup, selectAll,
        saveRegistration, downloadZip, downloadAll, trashSelected, trashAll,
        openTrash, restore, deleteForever, emptyTrash,
    };
})();
