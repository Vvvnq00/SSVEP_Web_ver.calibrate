/**
 * js/account-widgets.js — ชิ้นส่วน UI ที่ใช้ร่วมกันใน index.html และ login.html
 *   modal()   หน้าต่างกลางจอ        confirm() Popup ยืนยัน (คืน Promise true/false)
 *   notice()  Popup แจ้งผล           emailRows() ช่องอีเมลหลายช่อง + ปุ่ม "+ เพิ่ม"
 */
const AccountWidgets = (() => {
    const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    const EMAIL = /^[^@\s,;]+@[^@\s,;]+\.[^@\s,;]+$/;
    const stack = [];

    /** เปิดหน้าต่าง — คืน { el (เนื้อหา), close } ; Esc / คลิกนอกกรอบ = ปิด */
    function modal({ title, body = "", size = "", onClose, role = "dialog" }) {
        const wrap = document.createElement("div");
        wrap.className = "acc-overlay";
        wrap.innerHTML = `
            <div class="acc-modal ${size}" role="${role}" aria-modal="true" aria-labelledby="acc-title-${stack.length}" tabindex="-1">
                <div class="acc-modal-head"><h3 id="acc-title-${stack.length}">${title}</h3>
                    <button type="button" class="acc-x" aria-label="ปิด"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg></button></div>
                <div class="acc-modal-body">${body}</div>
            </div>`;
        const back = document.activeElement;
        let open = true;
        const api = {
            el: wrap.querySelector(".acc-modal-body"),
            close() {
                if (!open) return;
                open = false;
                stack.splice(stack.indexOf(api), 1);
                wrap.remove();
                if (back && back.isConnected) back.focus();
                if (onClose) onClose();
            }
        };
        wrap.addEventListener("mousedown", e => { if (e.target === wrap) api.close(); });
        wrap.querySelector(".acc-x").onclick = api.close;
        wrap.addEventListener("keydown", e => {   // วน Tab อยู่ในหน้าต่าง
            e.stopPropagation();                  // ปุ่มลัดของหน้าทดลอง (Spacebar / Enter) ไม่ทำงานขณะพิมพ์ในหน้าต่างนี้
            if (e.key !== "Tab") return;
            const f = [...wrap.querySelectorAll("button,input,select,textarea")].filter(x => !x.disabled && x.offsetParent);
            if (!f.length) return;
            if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f[f.length - 1].focus(); }
            else if (!e.shiftKey && document.activeElement === f[f.length - 1]) { e.preventDefault(); f[0].focus(); }
        });
        document.body.appendChild(wrap);
        stack.push(api);
        (wrap.querySelector("[data-autofocus]") || wrap.querySelector(".acc-modal-body input") || wrap.querySelector(".acc-modal")).focus();
        return api;
    }
    // Esc ปิดหน้าต่างบนสุดก่อน แล้วไม่ส่งต่อให้ปุ่มลัดของหน้าทดลอง
    window.addEventListener("keydown", e => {
        if (!stack.length) return;
        if (e.key === "Escape") { e.preventDefault(); e.stopImmediatePropagation(); stack[stack.length - 1].close(); }
    }, true);

    /** Popup ยืนยัน — lines = ข้อความ (ระบบ escape ให้) */
    function confirm({ title, lines = [], ok = "ยืนยัน", danger = false }) {
        return new Promise(resolve => {
            let ans = false;
            const m = modal({
                title: esc(title), size: "is-small", role: "alertdialog", onClose: () => resolve(ans),
                body: `${lines.filter(Boolean).map(x => `<p>${esc(x)}</p>`).join("")}
                    <div class="acc-actions"><button type="button" class="acc-btn is-plain" data-no ${danger ? "data-autofocus" : ""}>ยกเลิก</button>
                    <button type="button" class="acc-btn ${danger ? "is-danger" : ""}" data-yes ${danger ? "" : "data-autofocus"}>${esc(ok)}</button></div>`
            });
            m.el.querySelector("[data-no]").onclick = m.close;
            m.el.querySelector("[data-yes]").onclick = () => { ans = true; m.close(); };
        });
    }
    /** Popup แจ้งผล (ปุ่มเดียว) — html ต้อง escape มาแล้ว */
    function notice({ title, html = "", ok = "ตกลง" }) {
        return new Promise(resolve => {
            const m = modal({
                title: esc(title), size: "is-small", onClose: resolve,
                body: `${html}<div class="acc-actions"><button type="button" class="acc-btn" data-yes data-autofocus>${esc(ok)}</button></div>`
            });
            m.el.querySelector("[data-yes]").onclick = m.close;
        });
    }

    /** ช่องอีเมลหลายช่อง: เริ่ม 1 ช่อง + ปุ่ม "+ เพิ่ม" — values() โยน Error ถ้ามีอีเมลผิดรูปแบบ */
    function emailRows(host) {
        host.innerHTML = `<div class="acc-emails"></div><button type="button" class="acc-add">+ เพิ่ม</button>`;
        const box = host.querySelector(".acc-emails");
        function add(focus) {
            const row = document.createElement("div");
            row.className = "acc-email-row";
            row.innerHTML = `<input type="email" class="acc-input" maxlength="190" placeholder="member@example.com" aria-label="อีเมลของสมาชิก" autocomplete="off" />
                ${box.children.length ? `<button type="button" class="acc-x" aria-label="ลบช่องนี้"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg></button>` : ""}`;
            const input = row.querySelector("input");
            input.oninput = () => input.classList.remove("is-bad");
            const x = row.querySelector("button");
            if (x) x.onclick = () => row.remove();
            box.appendChild(row);
            if (focus) input.focus();
        }
        add(false);
        host.querySelector(".acc-add").onclick = () => add(true);
        return {
            values() {
                const out = [];
                let bad = null;
                box.querySelectorAll("input").forEach(i => {
                    const v = i.value.trim();
                    if (!v) return;
                    const good = EMAIL.test(v);
                    i.classList.toggle("is-bad", !good);
                    if (!good) bad = bad || i; else out.push(v);
                });
                if (bad) { bad.focus(); throw new Error("รูปแบบอีเมลไม่ถูกต้อง กรุณาตรวจสอบอีกครั้ง"); }
                return out;
            },
            reset() { box.innerHTML = ""; add(false); }
        };
    }
    /** สรุปผลการเชิญ (HTML ที่ escape แล้ว) */
    function inviteSummary(r) {
        const inv = r.invited || [], sk = r.skipped || [];
        return (inv.length ? `<p>ส่งคำเชิญถึงอีเมลเหล่านี้แล้ว</p><ul class="acc-list" data-no-i18n>${inv.map(e => `<li>${esc(e)}</li>`).join("")}</ul>
                <p class="acc-hint">สมาชิกจะเห็นคำเชิญเมื่อเข้าสู่ระบบด้วยอีเมลนั้น (ระบบไม่ได้ส่งอีเมลแจ้งเตือน กรุณาแจ้งสมาชิกด้วยตนเอง)</p>` : "")
            + (sk.length ? `<p>อีเมลที่ข้ามไป</p><ul class="acc-list">${sk.map(x => `<li><span data-no-i18n>${esc(x.email)}</span> <span>(${esc(x.reason)})</span></li>`).join("")}</ul>` : "");
    }
    return { esc, modal, confirm, notice, emailRows, inviteSummary, isOpen: () => stack.length > 0 };
})();
window.AccountWidgets = AccountWidgets;
