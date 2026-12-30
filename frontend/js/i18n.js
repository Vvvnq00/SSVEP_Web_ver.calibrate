/**
 * js/i18n.js — สลับภาษา ไทย / อังกฤษ (ต้นฉบับในโค้ดเป็นภาษาไทย, คำแปลอยู่ใน js/i18n-en.js)
 *  - โหมดไทย: ไม่ทำงานอะไรเลย (ไม่มี observer) หน้าเว็บเหมือนเดิมทุกอย่าง
 *  - โหมดอังกฤษ: แปลเฉพาะ "ข้อความที่แสดง" (text node, placeholder, title, aria-label, alert/confirm, ข้อความบน canvas)
 *    ไม่แตะ value ของช่องกรอก / ตัวแปรในโปรแกรม / ข้อมูลที่บันทึกหรือส่งออก
 *  - สลับได้ทันทีโดยไม่โหลดหน้าใหม่ (ข้อมูลการทดลองที่ค้างอยู่ไม่หาย) และจอที่ 2 เปลี่ยนตาม
 *  - ข้อความของผู้ใช้ (ชื่อบัญชี / ชื่อทีม) ใส่ data-no-i18n ไว้ จะไม่ถูกแปล
 */
const I18N = (() => {
    const KEY = "ssvep_lang";
    const TH = /[\u0E00-\u0E7F]/;
    const ATTRS = ["placeholder", "title", "aria-label"];
    const SKIP = "script,style,textarea,[data-no-i18n]";
    let lang = "th";
    try { if (localStorage.getItem(KEY) === "en") lang = "en"; } catch (e) { }
    document.documentElement.lang = lang;

    // ---------------------------------------------------------------- แปลข้อความ
    const exact = new Map(), templates = [];
    (window.I18N_EN || []).forEach(([th, en]) => {
        if (!th.includes("{}")) { exact.set(th, en); return; }
        const parts = th.split("{}");
        templates.push({
            re: new RegExp("^" + parts.map(p => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("(.*?)") + "$"),
            en, first: parts[0], w: parts.join("").length
        });
    });
    templates.sort((a, b) => b.w - a.w);   // ตรงตัวมากกว่าก่อน
    const cache = new Map();

    function core(s, depth) {
        if (!TH.test(s)) return s;
        const hit = exact.get(s);
        if (hit !== undefined) return hit;
        if (depth > 4) return s;
        for (const t of templates) {
            if (t.first && !s.startsWith(t.first)) continue;
            const m = t.re.exec(s);
            if (!m) continue;
            let i = 0;
            return t.en.replace(/\{(\d*)\}/g, (_, n) => part(m[n === "" ? ++i : Number(n) + 1] ?? "", depth + 1));
        }
        for (const sep of [" • ", " — ", ": ", ", "]) {   // ข้อความที่ต่อกันหลายส่วน
            if (s.includes(sep)) {
                const out = s.split(sep).map(x => part(x, depth + 1)).join(sep);
                if (out !== s) return out;
            }
        }
        return s;
    }
    function part(s, depth) {
        const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(s);
        return m[2] ? m[1] + core(m[2], depth) + m[3] : s;
    }
    /** ไทย -> อังกฤษ (ไม่มีคำแปล = คืนข้อความเดิม) */
    function translate(raw) {
        const s = String(raw ?? "");
        if (!TH.test(s)) return s;
        let out = cache.get(s);
        if (out === undefined) {
            const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(s);
            out = m[1] + core(m[2].replace(/\s+/g, " "), 0) + m[3];
            if (cache.size > 3000) cache.clear();
            cache.set(s, out);
        }
        return out;
    }
    const t = s => (lang === "en" ? translate(s) : s);

    // ---------------------------------------------------------------- แปล DOM
    const textSrc = new WeakMap(), attrSrc = new WeakMap();   // node -> { th, en }
    function doText(n) {
        if (!TH.test(n.data)) return;
        const p = n.parentElement;
        if (!p || p.closest(SKIP)) return;
        if (p.tagName === "OPTION" && !p.hasAttribute("value")) p.setAttribute("value", p.value);   // ค่าที่เลือกต้องไม่เปลี่ยนตามภาษา
        const en = translate(n.data);
        if (en !== n.data) { textSrc.set(n, { th: n.data, en }); n.data = en; }
    }
    function doAttr(el, a) {
        const v = el.getAttribute(a);
        if (!v || !TH.test(v) || el.closest("[data-no-i18n]")) return;
        const en = translate(v);
        if (en === v) return;
        const rec = attrSrc.get(el) || {};
        rec[a] = { th: v, en };
        attrSrc.set(el, rec);
        el.setAttribute(a, en);
    }
    function each(root, onText, onEl) {
        if (root.nodeType === 3) return onText(root);
        if (root.nodeType !== 1) return;
        onEl(root);
        const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
        const nodes = [];
        while (w.nextNode()) nodes.push(w.currentNode);
        nodes.forEach(n => (n.nodeType === 3 ? onText(n) : onEl(n)));
    }
    const translateTree = root => each(root, doText, el => ATTRS.forEach(a => el.hasAttribute(a) && doAttr(el, a)));
    const restoreTree = root => each(root, n => {
        const r = textSrc.get(n);
        if (r && n.data === r.en) n.data = r.th;
    }, el => {
        const rec = attrSrc.get(el);
        if (rec) for (const a in rec) if (el.getAttribute(a) === rec[a].en) el.setAttribute(a, rec[a].th);
    });

    let observer = null;
    const thTitle = document.title;
    function start() {
        document.title = translate(thTitle);
        translateTree(document.body);
        observer = new MutationObserver(list => {
            for (const m of list) {
                if (m.type === "characterData") doText(m.target);
                else if (m.type === "attributes") doAttr(m.target, m.attributeName);
                else m.addedNodes.forEach(translateTree);
            }
        });
        observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ATTRS });
    }
    function stop() {
        if (observer) { observer.disconnect(); observer = null; }
        document.title = thTitle;
        restoreTree(document.body);
    }

    // ---------------------------------------------------------------- alert / confirm / canvas
    for (const fn of ["alert", "confirm"]) {
        const orig = window[fn].bind(window);
        window[fn] = m => orig(lang === "en" ? String(m ?? "").split("\n").map(translate).join("\n") : m);
    }
    const proto = window.CanvasRenderingContext2D && CanvasRenderingContext2D.prototype;
    if (proto) {
        const orig = proto.fillText;
        proto.fillText = function (s, ...rest) { return orig.call(this, lang === "en" ? translate(s) : s, ...rest); };
    }

    // ---------------------------------------------------------------- เปลี่ยนภาษา
    const listeners = [];
    function apply(next) {
        next = next === "en" ? "en" : "th";
        if (next === lang) return;
        lang = next;
        document.documentElement.lang = lang;
        if (document.body) lang === "en" ? start() : stop();
        listeners.forEach(f => { try { f(lang); } catch (e) { console.error(e); } });
    }
    function setLang(next) {
        try { localStorage.setItem(KEY, next); } catch (e) { }
        apply(next);
    }
    window.addEventListener("storage", e => { if (e.key === KEY) apply(e.newValue); });   // แท็บอื่น / จออาสาสมัคร
    if (lang === "en") {
        if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
    }
    return { t, translate, setLang, get lang() { return lang; }, onChange: f => listeners.push(f) };
})();
window.I18N = I18N;
