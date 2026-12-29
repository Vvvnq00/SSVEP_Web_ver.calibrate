/**
 * js/auth-ui.js — บัญชีผู้ใช้ / ทีม / คำเชิญ / ขั้นตอน 05 "ตั้งค่า"
 *  - ตรวจการเข้าระบบเมื่อเปิดหน้า (ยังไม่เข้าระบบ -> /login.html)
 *  - API ตอบ 401 เมื่อไหร่ -> กลับไปหน้าเข้าสู่ระบบ
 *  - แถบหัวเว็บ: เลือกทีม + ชื่อผู้ใช้ + ออกจากระบบ
 *  - แถบแจ้งคำเชิญเข้าทีม (ตอบรับ / ปฏิเสธ)
 *  - หน้า "ตั้งค่า": ชื่อผู้ใช้, เปลี่ยนรหัสผ่าน, ชื่อทีม, สมาชิก (เพิ่ม/ลบ — ลบเจ้าของทีมไม่ได้),
 *    คำเชิญที่รอตอบรับ, ทีมของฉัน (สลับ / สร้างใหม่ / ออกจากทีม)
 */
const AuthUI = (() => {
    let me = null;
    let members = null;
    let loadedTeamId = null;
    let authDisabled = false;   // backend ตั้ง USE_DATABASE = False -> ไม่มีบัญชี/ทีม

    // ---------------------------------------------------------------- โหมดตัวอย่าง UI (แก้เลย์เอาต์ได้โดยไม่ต้องมี MySQL)
    // เปิด: http://127.0.0.1:8000/?ui_preview=1  (ใช้ได้เฉพาะตอน USE_DATABASE = False หรือเปิดจากไฟล์)
    // ใช้ข้อมูลสมมติทั้งหมด กดปุ่มได้ทุกปุ่ม (เปลี่ยนเฉพาะในหน้าจอ ไม่ได้บันทึกจริง) — โหลดหน้าใหม่ = กลับเป็นค่าเริ่มต้น
    const wantPreview = true;
    let PREVIEW = false;
    const mock = {
        uid: 1,
        users: {
            1: { id: 1, email: "lead@lab.ac.th", username: "Dr. Lead" },
            2: { id: 2, email: "ra1@lab.ac.th", username: "RA One" },
            3: { id: 3, email: "ra2@lab.ac.th", username: "RA Two" },
            4: { id: 4, email: "other@lab.ac.th", username: "Prof. Other" }
        },
        teams: [
            { id: 1, name: "SSVEP Lab", owner: 1, members: [1, 2, 3], pending: [{ id: 11, email: "new.member@lab.ac.th", invited_by: "Dr. Lead" }] },
            { id: 2, name: "Fatigue Pilot", owner: 4, members: [4, 1], pending: [] }
        ],
        invitations: [{ id: 21, team_id: 3, team_name: "BCI Workshop 2027", invited_by: "Prof. Other", invited_by_email: "other@lab.ac.th", created_at: "2026-12-28T09:00:00Z" }],
        current: 1, nextId: 100
    };
    function mockMe() {
        const u = mock.users[mock.uid];
        return {
            preview: true, user: { ...u, created_at: "2026-12-01T00:00:00Z" },
            teams: mock.teams.filter(t => t.members.includes(mock.uid))
                .map(t => ({ id: t.id, name: t.name, is_owner: t.owner === mock.uid, members: t.members.length })),
            current_team_id: mock.current, invitations: mock.invitations.slice(), smtp_configured: false
        };
    }
    function mockApi(path, body, method) {
        const m = (method || (body === undefined ? "GET" : "POST")).toUpperCase();
        const fail = (msg) => { throw new Error(msg); };
        const team = (id) => mock.teams.find(t => t.id === Number(id)) || fail("ไม่พบทีม");
        let r;
        if ((r = path.match(/^\/api\/teams\/(\d+)\/members$/)) && m === "GET") {
            const t = team(r[1]);
            return {
                team: { id: t.id, name: t.name, owner_id: t.owner },
                members: t.members.map(id => ({ user_id: id, email: mock.users[id].email, username: mock.users[id].username,
                    is_owner: id === t.owner, is_me: id === mock.uid, joined_at: "2026-12-01T00:00:00Z" })),
                pending_invitations: t.pending.map(i => ({ ...i, created_at: "2026-12-28T00:00:00Z" }))
            };
        }
        if (path === "/api/account/username") { mock.users[mock.uid].username = body.username || "—"; return mockMe(); }
        if (path === "/api/account/password") {
            if (!body.current_password) fail("รหัสผ่านปัจจุบันไม่ถูกต้อง");
            if ((body.new_password || "").length < 8) fail("รหัสผ่านต้องยาวอย่างน้อย 8 ตัวอักษร");
            return { ok: true };
        }
        if ((r = path.match(/^\/api\/teams\/(\d+)$/)) && m === "PUT") { team(r[1]).name = body.name; return mockMe(); }
        if ((r = path.match(/^\/api\/teams\/(\d+)\/invitations$/))) {
            const t = team(r[1]); const invited = [], skipped = [];
            (body.emails || []).forEach(e => {
                e = String(e).trim().toLowerCase();
                if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) return skipped.push({ email: e, reason: "อีเมลไม่ถูกต้อง" });
                if (t.members.some(id => mock.users[id].email === e)) return skipped.push({ email: e, reason: "เป็นสมาชิกทีมอยู่แล้ว" });
                if (t.pending.some(i => i.email === e)) return skipped.push({ email: e, reason: "เชิญไว้แล้ว รอตอบรับ" });
                t.pending.push({ id: mock.nextId++, email: e, invited_by: mock.users[mock.uid].username }); invited.push(e);
            });
            return { invited, skipped };
        }
        if ((r = path.match(/^\/api\/teams\/(\d+)\/invitations\/(\d+)$/))) {
            const t = team(r[1]); t.pending = t.pending.filter(i => i.id !== Number(r[2])); return { ok: true };
        }
        if ((r = path.match(/^\/api\/teams\/(\d+)\/members\/(\d+)$/))) {
            const t = team(r[1]); const uid = Number(r[2]);
            if (uid === t.owner) fail("ลบเจ้าของทีมออกจากทีมไม่ได้");
            t.members = t.members.filter(id => id !== uid);
            if (uid === mock.uid) mock.current = (mockMe().teams[0] || {}).id ?? null;
            return { ok: true, left: uid === mock.uid };
        }
        if ((r = path.match(/^\/api\/teams\/(\d+)\/select$/))) { mock.current = Number(r[1]); return mockMe(); }
        if (path === "/api/teams" && m === "POST") {
            const id = mock.nextId++; mock.teams.push({ id, name: body.name, owner: mock.uid, members: [mock.uid], pending: [] });
            mock.current = id; return mockMe();
        }
        if ((r = path.match(/^\/api\/invitations\/(\d+)\/(accept|decline)$/))) {
            const inv = mock.invitations.find(i => i.id === Number(r[1])) || fail("ไม่พบคำเชิญ");
            mock.invitations = mock.invitations.filter(i => i !== inv);
            if (r[2] === "accept") {
                mock.teams.push({ id: inv.team_id, name: inv.team_name, owner: 4, members: [4, mock.uid], pending: [] });
                mock.current = inv.team_id;
            }
            return mockMe();
        }
        if (path === "/api/auth/logout") return { ok: true };
        fail("โหมดตัวอย่าง: ไม่มีข้อมูลสมมติสำหรับ " + path);
    }

    // ---------------------------------------------------------------- 401 -> login
    const _fetch = window.fetch.bind(window);
    window.fetch = async function (input, init) {
        const res = await _fetch(input, init);
        try {
            const url = typeof input === "string" ? input : (input && input.url) || "";
            const sameOrigin = url.startsWith("/") || url.startsWith(location.origin);
            if (res.status === 401 && sameOrigin && url.includes("/api/") && !url.includes("/api/auth/")) {
                goLogin();
            }
        } catch (e) { }
        return res;
    };
    let leaving = false;
    function goLogin() {
        if (leaving) return;
        leaving = true;
        location.href = "/login.html";
    }

    async function api(path, body, method) {
        if (PREVIEW) { await new Promise(r => setTimeout(r, 150)); return mockApi(path, body, method); }
        const res = await fetch(path, {
            method: method || (body === undefined ? "GET" : "POST"), credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        let data = {};
        try { data = await res.json(); } catch (e) { }
        if (!res.ok) {
            const d = data.detail;
            throw new Error(Array.isArray(d) ? "ข้อมูลไม่ครบหรือรูปแบบไม่ถูกต้อง" : (d || `เกิดข้อผิดพลาด (${res.status})`));
        }
        return data;
    }
    const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    const toast = (m, type) => { if (typeof showToast === "function") showToast(m, type || "success"); else console.log(m); };
    const curTeam = () => (me && me.teams || []).find(t => t.id === me.current_team_id) || null;
    const experimentBusy = () => Boolean(window.isExperimentRunning || (typeof state !== "undefined" && state.isRunning)
        || (typeof StimCalibration !== "undefined" && StimCalibration.isActive && StimCalibration.isActive()));

    // ---------------------------------------------------------------- header
    function renderHeader() {
        if (authDisabled) return;
        const header = document.querySelector("header.site-header") || document.querySelector("header");
        if (!header || !me) return;

        let box = document.getElementById("auth-header-slot");
        if (!box) {
            const inner = header.querySelector(".header-inner") || header;
            box = document.createElement("div");
            box.id = "auth-header-slot";
            box.className = "flex items-center gap-2 shrink-0";
            inner.appendChild(box);
        }

        const oldTopbar = header.querySelector(".auth-topbar");
        if (oldTopbar) oldTopbar.remove();

        const teams = me.teams || [];
        const activeTeam = teams.find(t => t.id === me.current_team_id) || teams[0];
        const invCount = (me.invitations || []).length;
        const initial = String(me.user.username || "U").trim().charAt(0).toUpperCase();

        box.innerHTML = `
            <!-- Custom Team Dropdown -->
            <div class="team-dropdown-wrap" id="team-dropdown-wrap">
                <button type="button" id="auth-team-btn"
                    class="auth-pill h-10 inline-flex items-center gap-2 px-3.5 rounded-full border border-slate-200 bg-white text-sm font-bold text-slate-700 hover:bg-slate-50 cursor-pointer whitespace-nowrap transition-colors">
                    <span class="truncate max-w-[150px]">${esc(activeTeam ? activeTeam.name : "เลือกทีม")}</span>
                    <svg class="w-3.5 h-3.5 opacity-70 transition-transform duration-150 shrink-0" id="auth-team-chevron" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="m6 9 6 6 6-6"/>
                    </svg>
                </button>
                <div id="auth-team-menu" class="team-dropdown-menu hidden">
                    <div class="team-dropdown-header">เลือกทีมที่ใช้งาน</div>
                    ${teams.map(t => {
                        const isCur = t.id === me.current_team_id;
                        return `
                        <button type="button" data-team-id="${t.id}" class="team-dropdown-item ${isCur ? "is-active" : ""}">
                            <span class="truncate">${esc(t.name)}</span>
                            ${isCur ? `<svg class="w-4 h-4 shrink-0 text-[#087f8c] dark:text-[#67d4c9]" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M5 13l4 4L19 7"/></svg>` : ""}
                        </button>`;
                    }).join("")}
                </div>
            </div>

            <!-- ปุ่มชื่อผู้ใช้ -->
            <button type="button" onclick="navigateToStage(5)" title="${esc(me.user.email)}"
                class="auth-pill h-10 inline-flex items-center gap-2 px-2.5 pr-3.5 rounded-full border border-slate-200 bg-white text-sm font-bold text-slate-700 hover:bg-slate-50 cursor-pointer whitespace-nowrap max-w-[190px] transition-colors">
                <span class="w-6 h-6 rounded-full bg-[#087f8c] text-white inline-flex items-center justify-center text-xs font-bold shrink-0">${esc(initial)}</span>
                <span class="truncate">${esc(me.user.username)}</span>
                ${invCount ? `<span class="px-1.5 py-0.5 leading-none rounded-full bg-amber-500 text-white text-[11px] font-extrabold shrink-0">${invCount}</span>` : ""}
            </button>

            <!-- ปุ่มออกจากระบบ -->
            <button type="button" id="auth-logout-btn" title="ออกจากระบบ"
                class="auth-logout-btn h-10 px-3.5 rounded-full border border-rose-200 bg-white text-sm font-bold text-rose-600 hover:bg-rose-50 cursor-pointer whitespace-nowrap transition-colors">
                ออกจากระบบ
            </button>`;

        const btn = box.querySelector("#auth-team-btn");
        const menu = box.querySelector("#auth-team-menu");
        const chev = box.querySelector("#auth-team-chevron");

        const closeMenu = () => {
            menu.classList.add("hidden");
            chev.style.transform = "";
        };

        btn.onclick = (e) => {
            e.stopPropagation();
            const isHidden = menu.classList.contains("hidden");
            menu.classList.toggle("hidden", !isHidden);
            chev.style.transform = isHidden ? "rotate(180deg)" : "";
        };

        menu.querySelectorAll("[data-team-id]").forEach(item => {
            item.onclick = () => {
                closeMenu();
                switchTeam(Number(item.dataset.teamId));
            };
        });

        if (!box.dataset.docClickBound) {
            box.dataset.docClickBound = "1";
            document.addEventListener("click", (e) => {
                const curBox = document.getElementById("auth-header-slot");
                const curMenu = curBox && curBox.querySelector("#auth-team-menu");
                const curBtn = curBox && curBox.querySelector("#auth-team-btn");
                const curChev = curBox && curBox.querySelector("#auth-team-chevron");
                if (!curMenu || curMenu.classList.contains("hidden")) return;
                if (!curMenu.contains(e.target) && !(curBtn && curBtn.contains(e.target))) {
                    curMenu.classList.add("hidden");
                    if (curChev) curChev.style.transform = "";
                }
            });
        }
        box.querySelector("#auth-logout-btn").onclick = logout;
    }
    function renderInviteBanner() {
        let bar = document.getElementById("auth-invite-banner");
        if (authDisabled) { if (bar) bar.remove(); return; }
        const invs = (me && me.invitations) || [];
        if (!invs.length) { if (bar) bar.remove(); return; }
        if (!bar) {
            bar = document.createElement("div");
            bar.id = "auth-invite-banner";
            bar.className = "max-w-7xl w-full mx-auto px-5 sm:px-7 pt-4";
            const main = document.getElementById("app-main-container");
            main.parentNode.insertBefore(bar, main);
        }
        bar.innerHTML = invs.map(i => `
            <div class="flex flex-wrap items-center justify-between gap-3 px-4 py-3 mb-2 rounded-2xl border border-amber-300 bg-amber-50 text-amber-900 text-sm">
                <div>📩 <b>${esc(i.invited_by)}</b> (${esc(i.invited_by_email)}) เชิญคุณเข้าทีม <b>${esc(i.team_name)}</b></div>
                <div class="flex gap-2">
                    <button type="button" data-acc="${i.id}" class="px-3 py-1.5 rounded-xl bg-[#087f8c] text-white font-bold cursor-pointer">ตอบรับ</button>
                    <button type="button" data-dec="${i.id}" class="px-3 py-1.5 rounded-xl bg-white border border-amber-300 font-bold cursor-pointer">ปฏิเสธ</button>
                </div>
            </div>`).join("");
        bar.querySelectorAll("[data-acc]").forEach(b => b.onclick = () => respondInvite(b.dataset.acc, true));
        bar.querySelectorAll("[data-dec]").forEach(b => b.onclick = () => respondInvite(b.dataset.dec, false));
    }

    async function respondInvite(id, accept) {
        try {
            if (accept && experimentBusy() && !confirm("กำลังทดลองอยู่ — ตอบรับแล้วระบบจะสลับไปทีมใหม่และโหลดหน้าใหม่ ดำเนินการต่อ?")) return;
            me = await api(`/api/invitations/${id}/${accept ? "accept" : "decline"}`, {});
            if (accept && PREVIEW) { toast("โหมดตัวอย่าง: ตอบรับแล้ว (ของจริงจะโหลดหน้าใหม่ด้วยทีมนั้น)"); refreshAll(); return; }
            if (accept) { clearTabState(); location.reload(); return; }
            refreshAll();
        } catch (e) { toast(e.message, "error"); }
    }

    // ค่าที่ค้างในแท็บนี้ (ผล Eye Calibration ฯลฯ) เป็นของทีมเดิม -> ล้างเมื่อสลับทีม / ออกจากระบบ
    function clearTabState() { try { sessionStorage.clear(); } catch (e) { } }

    async function switchTeam(teamId, selectEl) {
        if (teamId === me.current_team_id) return;
        if (experimentBusy() && !confirm("กำลังทดลอง / Calibrate อยู่ — สลับทีมจะโหลดหน้าใหม่และหยุดการทำงานที่ค้างอยู่ ดำเนินการต่อ?")) {
            if (selectEl) selectEl.value = me.current_team_id;
            return;
        }
        try {
            const r = await api(`/api/teams/${teamId}/select`, {});
            if (PREVIEW) { me = r; toast("โหมดตัวอย่าง: สลับทีมแล้ว (ของจริงจะโหลดหน้าใหม่)"); refreshAll(); return; }
            clearTabState(); location.reload();
        }
        catch (e) { toast(e.message, "error"); if (selectEl) selectEl.value = me.current_team_id; }
    }

    async function logout() {
        if (experimentBusy() && !confirm("กำลังทดลองอยู่ — ออกจากระบบตอนนี้?")) return;
        if (PREVIEW) {   // ออกจากระบบ (ตัวอย่าง) -> กลับหน้าเข้าสู่ระบบ
            try { sessionStorage.removeItem(PREVIEW_LOGIN_KEY); } catch (e) { }
            location.href = "/login.html?ui_preview=1";
            return;
        }
        try { await api("/api/auth/logout", {}); } catch (e) { }
        clearTabState();
        goLogin();
    }

    // ---------------------------------------------------------------- settings (stage 5)
    function sectionHTML() {
        return `
        <section id="stage-5" class="stage-section hidden space-y-4">
            <div class="clinical-card p-4 sm:p-5 flex items-center gap-3">
                <div class="w-10 h-10 rounded-xl bg-[#edf7f7] border border-[#d9eded] text-[#087f8c] flex items-center justify-center shrink-0">⚙</div>
                <div>
                    <div class="text-[11px] font-bold tracking-wider text-[#087f8c]">SETTINGS</div>
                    <h2 class="text-lg font-bold text-[#14283f] leading-tight">ตั้งค่าบัญชีและทีม</h2>
                </div>
            </div>
            <div id="auth-settings-body" class="grid lg:grid-cols-2 gap-4"></div>
        </section>`;
    }

    const card = (title, sub, inner) => `
        <div class="clinical-card p-5">
            <h3 class="text-base font-bold text-[#14283f]">${title}</h3>
            ${sub ? `<p class="text-xs text-slate-500 mt-1 leading-relaxed">${sub}</p>` : ""}
            <div class="mt-3 space-y-2">${inner}</div>
        </div>`;
    const inputCls = "w-full px-3 py-2 rounded-xl border border-[#dfe7ed] bg-white text-sm";
    const btnCls = "px-4 py-2 rounded-xl bg-[#087f8c] hover:bg-[#076875] text-white text-sm font-bold cursor-pointer";
    const btn2Cls = "px-3 py-1.5 rounded-xl bg-white border border-[#dfe7ed] text-xs font-bold cursor-pointer";

    async function renderSettings() {
        const body = document.getElementById("auth-settings-body");
        if (!body || !me) return;
        if (authDisabled) {
            body.innerHTML = card("ระบบบัญชีและฐานข้อมูลปิดอยู่",
                "ตอนนี้ server ทำงานแบบเดิม: ไม่ต้องเข้าสู่ระบบ ไม่ใช้ MySQL และเก็บข้อมูลที่ backend/data_exports/",
                `<p class="text-sm text-slate-600 leading-relaxed">เปิดใช้: ตั้ง <code>USE_DATABASE=1</code> ใน <code>backend/.env</code>
                (หรือ <code>USE_DATABASE = True</code> ใน backend/config.py) แล้วเปิด server ใหม่ — ดูขั้นตอนใน DEPLOY_MYSQL_AUTH.md</p>`);
            return;
        }
        const team = curTeam();
        members = null;
        if (team) {
            try { members = await api(`/api/teams/${team.id}/members`); } catch (e) { toast(e.message, "error"); }
        }
        const mem = members ? members.members : [];
        const pend = members ? members.pending_invitations : [];
        const myInvs = me.invitations || [];

        // คอลัมน์ซ้าย: รวม "บัญชีของฉัน" + "ทีมของฉัน" ไว้ด้วยกัน
        const leftCol = [
            card("บัญชีของฉัน", `อีเมลที่ใช้เข้าสู่ระบบ: <b>${esc(me.user.email)}</b>`, `
                <label class="block text-sm font-bold text-slate-600">ชื่อผู้ใช้</label>
                <div class="flex gap-2">
                    <input id="st-username" class="${inputCls}" maxlength="100" value="${esc(me.user.username)}" />
                    <button type="button" id="st-username-save" class="${btnCls} shrink-0">บันทึก</button>
                </div>
                <div class="pt-3 border-t border-[#edf1f4] mt-3"></div>
                <label class="block text-sm font-bold text-slate-600">เปลี่ยนรหัสผ่าน</label>
                <input id="st-pw-cur" type="password" autocomplete="current-password" class="${inputCls}" placeholder="รหัสผ่านปัจจุบัน" />
                <input id="st-pw-new" type="password" autocomplete="new-password" class="${inputCls}" placeholder="รหัสผ่านใหม่ (อย่างน้อย 8 ตัวอักษร)" />
                <input id="st-pw-new2" type="password" autocomplete="new-password" class="${inputCls}" placeholder="ยืนยันรหัสผ่านใหม่" />
                <button type="button" id="st-pw-save" class="${btnCls}">เปลี่ยนรหัสผ่าน</button>
                <p class="text-xs text-slate-500">เปลี่ยนแล้วเครื่องอื่นที่เข้าระบบด้วยบัญชีนี้จะถูกออกจากระบบ</p>`),

            card("ทีมของฉัน", "ข้อมูลอาสาสมัคร ผล Calibration และไฟล์บันทึกแยกตามทีม — เลือกทีมที่จะใช้งานได้ที่นี่หรือที่หัวเว็บ", `
                ${(me.teams || []).map(t => `
                    <div class="flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl border ${t.id === me.current_team_id ? "border-[#087f8c] bg-[#edf7f7]" : "border-[#edf1f4]"} text-sm">
                        <div><b>${esc(t.name)}</b> <span class="text-xs text-slate-500">• สมาชิก ${t.members} คน${t.is_owner ? " • คุณเป็นเจ้าของ" : ""}</span></div>
                        ${t.id === me.current_team_id ? `<span class="text-xs font-bold text-[#076875]">ใช้งานอยู่</span>` : `<button type="button" data-sel="${t.id}" class="${btn2Cls}">ใช้ทีมนี้</button>`}
                    </div>`).join("")}
                ${myInvs.length ? `<div class="text-xs font-bold text-amber-700 pt-2">คำเชิญถึงคุณ</div>` + myInvs.map(i => `
                    <div class="flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl bg-amber-50 border border-amber-200 text-sm">
                        <div><b>${esc(i.team_name)}</b><div class="text-xs text-slate-500">เชิญโดย ${esc(i.invited_by)}</div></div>
                        <div class="flex gap-1.5">
                            <button type="button" data-acc="${i.id}" class="${btn2Cls} text-[#076875]">ตอบรับ</button>
                            <button type="button" data-dec="${i.id}" class="${btn2Cls}">ปฏิเสธ</button>
                        </div>
                    </div>`).join("") : ""}
                <div class="pt-3 border-t border-[#edf1f4] mt-3"></div>
                <label class="block text-sm font-bold text-slate-600">สร้างทีมใหม่</label>
                <div class="flex gap-2">
                    <input id="st-new-team" class="${inputCls}" maxlength="150" placeholder="ชื่อทีม" />
                    <button type="button" id="st-new-team-save" class="${btnCls} shrink-0">สร้าง</button>
                </div>`)
        ].join("");

        // คอลัมน์ขวา: "ทีมปัจจุบัน" (สมาชิก + เพิ่มสมาชิก + คำเชิญที่รอตอบรับ)
        const rightCol = team ? card(`ทีม: ${esc(team.name)}`, "สมาชิกทุกคนใช้งานและจัดการทีมได้เหมือนกัน ยกเว้นลบเจ้าของทีมออกไม่ได้", `
            <label class="block text-sm font-bold text-slate-600">ชื่อทีม</label>
            <div class="flex gap-2">
                <input id="st-team-name" class="${inputCls}" maxlength="150" value="${esc(team.name)}" />
                <button type="button" id="st-team-save" class="${btnCls} shrink-0">บันทึก</button>
            </div>
            <div class="pt-3 border-t border-[#edf1f4] mt-3"></div>
            <div class="text-sm font-bold text-slate-600">สมาชิก (${mem.length})</div>
            ${mem.map(m => `
                <div class="flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl border border-[#edf1f4] text-sm">
                    <div class="min-w-0">
                        <b>${esc(m.username)}</b>${m.is_owner ? ` <span class="text-[11px] px-1.5 py-0.5 rounded bg-[#edf7f7] text-[#076875] font-bold">เจ้าของทีม</span>` : ""}${m.is_me ? ` <span class="text-[11px] text-slate-500">(คุณ)</span>` : ""}
                        <div class="text-xs text-slate-500 truncate">${esc(m.email)}</div>
                    </div>
                    ${m.is_owner ? "" : `<button type="button" data-rm="${m.user_id}" data-name="${esc(m.username)}" data-me="${m.is_me ? 1 : 0}" class="${btn2Cls} text-rose-700">${m.is_me ? "ออกจากทีม" : "ลบออก"}</button>`}
                </div>`).join("")}
            <div class="pt-3 border-t border-[#edf1f4] mt-3"></div>
            <label class="block text-sm font-bold text-slate-600">เพิ่มสมาชิก (อีเมล บรรทัดละ 1 หรือคั่นด้วย ,)</label>
            <textarea id="st-invite-emails" rows="3" class="${inputCls} font-mono" placeholder="member@example.com"></textarea>
            <button type="button" id="st-invite-send" class="${btnCls}">ส่งคำเชิญ</button>
            <p class="text-xs text-slate-500">ผู้ถูกเชิญจะเห็นคำเชิญเมื่อเข้าสู่ระบบด้วยอีเมลนั้น (ยังไม่มีบัญชีให้สมัครด้วยอีเมลนี้) — ไม่มีการส่งอีเมลเชิญ แจ้งให้เขาทราบเองด้วย</p>
            ${pend.length ? `<div class="text-sm font-bold text-slate-600 pt-2">คำเชิญที่รอตอบรับ (${pend.length})</div>` + pend.map(i => `
                <div class="flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl bg-amber-50 border border-amber-200 text-sm">
                    <div class="min-w-0"><span class="font-mono">${esc(i.email)}</span><div class="text-xs text-slate-500">เชิญโดย ${esc(i.invited_by)}</div></div>
                    <button type="button" data-cancel="${i.id}" class="${btn2Cls}">ยกเลิกคำเชิญ</button>
                </div>`).join("") : ""}`) : "";

        body.innerHTML = `
            <div class="space-y-4">${leftCol}</div>
            <div class="space-y-4">${rightCol}</div>
        `;

        const $ = id => document.getElementById(id);
        $("st-username-save").onclick = async () => {
            try { me = await api("/api/account/username", { username: $("st-username").value }, "PUT"); toast("บันทึกชื่อผู้ใช้แล้ว"); refreshAll(); }
            catch (e) { toast(e.message, "error"); }
        };
        $("st-pw-save").onclick = async () => {
            if ($("st-pw-new").value !== $("st-pw-new2").value) return toast("รหัสผ่านใหม่ทั้งสองช่องไม่ตรงกัน", "error");
            try {
                await api("/api/account/password", { current_password: $("st-pw-cur").value, new_password: $("st-pw-new").value }, "PUT");
                ["st-pw-cur", "st-pw-new", "st-pw-new2"].forEach(id => { $(id).value = ""; });
                toast("เปลี่ยนรหัสผ่านแล้ว");
            } catch (e) { toast(e.message, "error"); }
        };
        if (team) {
            $("st-team-save").onclick = async () => {
                try { me = await api(`/api/teams/${team.id}`, { name: $("st-team-name").value }, "PUT"); toast("บันทึกชื่อทีมแล้ว"); refreshAll(); }
                catch (e) { toast(e.message, "error"); }
            };
            $("st-invite-send").onclick = async () => {
                const emails = $("st-invite-emails").value.split(/[\s,;]+/).map(x => x.trim()).filter(Boolean);
                if (!emails.length) return toast("กรุณาใส่อีเมลอย่างน้อย 1 อีเมล", "error");
                try {
                    const r = await api(`/api/teams/${team.id}/invitations`, { emails });
                    const sk = (r.skipped || []).map(x => `${x.email}: ${x.reason}`).join(" • ");
                    toast(`เชิญแล้ว ${r.invited.length} คน${sk ? " — ข้าม " + sk : ""}`, r.invited.length ? "success" : "error");
                    renderSettings();
                } catch (e) { toast(e.message, "error"); }
            };
        }
        body.querySelectorAll("[data-rm]").forEach(b => b.onclick = async () => {
            if (!team) return;
            const self = b.dataset.me === "1";
            if (!confirm(self ? `ออกจากทีม "${team.name}"? (จะใช้ข้อมูลของทีมนี้ไม่ได้อีกจนกว่าจะมีคนเชิญใหม่)` : `ลบ ${b.dataset.name} ออกจากทีม "${team.name}"?`)) return;
            try {
                await api(`/api/teams/${team.id}/members/${b.dataset.rm}`, undefined, "DELETE");
                if (self && PREVIEW) { me = mockMe(); toast("โหมดตัวอย่าง: ออกจากทีมแล้ว"); refreshAll(); renderSettings(); return; }
                if (self) { location.reload(); return; }
                toast("ลบสมาชิกออกจากทีมแล้ว"); await reload(); renderSettings();
            } catch (e) { toast(e.message, "error"); }
        });

        body.querySelectorAll("[data-cancel]").forEach(b => b.onclick = async () => {
            try { await api(`/api/teams/${team.id}/invitations/${b.dataset.cancel}`, undefined, "DELETE"); renderSettings(); }
            catch (e) { toast(e.message, "error"); }
        });
        body.querySelectorAll("[data-sel]").forEach(b => b.onclick = () => switchTeam(Number(b.dataset.sel)));
        body.querySelectorAll("[data-acc]").forEach(b => b.onclick = () => respondInvite(b.dataset.acc, true));
        body.querySelectorAll("[data-dec]").forEach(b => b.onclick = () => respondInvite(b.dataset.dec, false));
        $("st-new-team-save").onclick = async () => {
            const name = $("st-new-team").value.trim();
            if (!name) return toast("กรุณากรอกชื่อทีม", "error");
            if (experimentBusy() && !confirm("กำลังทดลองอยู่ — สร้างทีมแล้วระบบจะสลับไปทีมใหม่และโหลดหน้าใหม่ ดำเนินการต่อ?")) return;
            try {
                const r = await api("/api/teams", { name });
                if (PREVIEW) { me = r; toast("โหมดตัวอย่าง: สร้างทีมแล้ว"); refreshAll(); return; }
                location.reload();
            } catch (e) { toast(e.message, "error"); }
        };
    }

    function refreshAll() {
        renderHeader();
        renderInviteBanner();
        if (typeof state !== "undefined" && state.currentStage === 5) renderSettings();
    }

    async function reload() {
        if (PREVIEW) { me = mockMe(); refreshAll(); return me; }
        try {
            const res = await fetch("/api/auth/me", { credentials: "same-origin" });
            if (res.status === 401) return goLogin();
            me = await res.json();
            if (me.auth_disabled) {
                if (wantPreview) return startPreview();
                authDisabled = true; refreshAll(); return me;
            }
            if (!me.teams || !me.teams.length) { location.href = "/login.html?noteam=1"; return; }
            // ถูกลบออกจากทีมที่เปิดอยู่ -> server ใช้ทีมอื่นแทน: โหลดหน้าใหม่เพื่อไม่ให้ข้อมูลสองทีมปนกัน
            if (loadedTeamId === null) loadedTeamId = me.current_team_id;
            else if (me.current_team_id !== loadedTeamId) {
                alert("คุณไม่ได้อยู่ในทีมที่เปิดอยู่แล้ว ระบบจะโหลดหน้าใหม่ด้วยทีมอื่นของคุณ");
                location.reload(); return;
            }
            refreshAll();
        } catch (e) { }
        return me;
    }

    const PREVIEW_LOGIN_KEY = "ssvep_preview_logged_in";   // จำว่า "เข้าสู่ระบบ" ในโหมดตัวอย่างแล้ว (เฉพาะแท็บนี้)
    function startPreview() {
        // เหมือนของจริง: ยังไม่ได้เข้าสู่ระบบ -> ไปหน้าเข้าสู่ระบบ (ตัวอย่าง) ก่อน
        let loggedIn = false;
        try { loggedIn = sessionStorage.getItem(PREVIEW_LOGIN_KEY) === "1"; } catch (e) { }
        if (!loggedIn && location.protocol !== "file:") { location.href = "/login.html?ui_preview=1"; return null; }
        PREVIEW = true; authDisabled = false;
        me = mockMe();
        refreshAll();
        console.info("[AuthUI] โหมดตัวอย่าง UI — ข้อมูลบัญชี/ทีมเป็นข้อมูลสมมติ");
        return me;
    }

    function init() {
        if (location.protocol === "file:") {   // เปิดจากไฟล์โดยตรง: ไม่มีระบบบัญชี (ยกเว้นโหมดตัวอย่าง)
            if (wantPreview) startPreview(); else authDisabled = true;
            return;
        }
        reload();
        setInterval(() => { if (!experimentBusy()) reload(); }, 60000);   // คำเชิญใหม่ / ถูกลบออกจากทีม
    }

    return { init, reload, renderSettings, sectionHTML, get me() { return me; }, goLogin };
})();
window.AuthUI = AuthUI;
