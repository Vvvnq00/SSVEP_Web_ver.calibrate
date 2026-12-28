/**
 * js/stage2-tabs.js
 * แท็บย่อยของ Stage 2 — ทุกแท็บ (รวม Monitor) ลงทะเบียนผ่าน Stage2Tabs.register()
 * ป้ายแผง: data-s2-tab="<id>"  |  data-s2-tab="*" = แสดงทุกแท็บ
 */
const Stage2Tabs = (() => {
    const tabs = [];
    let current = null;
    const RUN_TAB = "monitor";   // แท็บที่ต้องอยู่ระหว่างทดลอง (มีปุ่มควบคุม + canvas)

    const CLS_ACTIVE = "px-4 py-1.5 rounded-lg text-xs font-bold bg-[#087f8c] text-white shadow-sm transition-all cursor-pointer";
    const CLS_IDLE = "px-4 py-1.5 rounded-lg text-xs font-bold text-slate-600 hover:text-slate-900 dark:text-zinc-400 dark:hover:text-zinc-200 transition-all cursor-pointer";

    const getSection = () => document.getElementById("stage-2");

    // tab = { id, label, order?, isDefault?, mount?(section), onShow?() }
    function register(tab) {
        if (!tab || tabs.some(t => t.id === tab.id)) return;
        tabs.push({ order: 99, ...tab });
        tabs.sort((a, b) => a.order - b.order);
        if (document.getElementById("stage2-tabs-bar")) mount();
    }

    function defaultTabId() {
        return (tabs.find(t => t.isDefault) || tabs[0])?.id;
    }

    function renderBar(section) {
        let bar = document.getElementById("stage2-tabs-bar");
        if (!bar) {
            bar = document.createElement("div");
            bar.id = "stage2-tabs-bar";
            bar.dataset.s2Tab = "*";
            bar.className = "inline-flex items-center gap-1.5 p-1 rounded-xl bg-slate-100/90 dark:bg-zinc-900 border border-slate-200/80 dark:border-zinc-800";
            section.insertBefore(bar, section.firstChild);
        }
        bar.innerHTML = tabs.map(t =>
            `<button type="button" data-tab="${t.id}" onclick="Stage2Tabs.switchTo('${t.id}')">${t.label}</button>`
        ).join("");
    }

    function mount() {
        const section = getSection();
        if (!section || !tabs.length) return;
        tabs.forEach(t => { try { t.mount?.(section); } catch (e) { console.error(`[Stage2Tabs] mount ${t.id}:`, e); } });
        renderBar(section);
        switchTo(current || defaultTabId(), true);
    }

    function switchTo(id, force = false) {
        const section = getSection();
        const tab = tabs.find(t => t.id === id);
        if (!section || !tab) return;

        if (!force && state?.isRunning && id !== RUN_TAB) {
            if (typeof showToast === "function") showToast("หยุดการทดลองก่อนสลับแท็บ");
            return;
        }
        // ระหว่าง Stim Calibration ต้องอยู่แท็บ Stim Calibration (มีปุ่มควบคุม + จอจำลอง)
        if (!force && typeof StimCalibration !== "undefined" && StimCalibration.isActive() && id !== "stimcal") {
            if (typeof showToast === "function") showToast("หยุด Stim Calibration ก่อนสลับแท็บ");
            return;
        }

        current = id;
        Array.from(section.children).forEach(child => {
            const owner = child.dataset.s2Tab;
            if (!owner || owner === "*") return;          // ไม่มีป้าย/ป้าย * = แสดงเสมอ
            child.classList.toggle("hidden", owner !== id);
        });
        section.querySelectorAll("#stage2-tabs-bar button[data-tab]").forEach(b => {
            b.className = b.dataset.tab === id ? CLS_ACTIVE : CLS_IDLE;
        });

        if (tab.onShow) requestAnimationFrame(() => tab.onShow());
    }

    return { register, mount, switchTo, getCurrent: () => current, RUN_TAB };
})();
window.Stage2Tabs = Stage2Tabs;