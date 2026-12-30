/**
 * js/auth-ui.js — บัญชีผู้ใช้ / ทีม / คำเชิญ
 *  - ตรวจการเข้าระบบเมื่อเปิดหน้า (ยังไม่เข้าระบบ -> /login.html) และเมื่อ API ตอบ 401
 *  - เมนูชื่อบัญชีที่หัวเว็บ (Profile Dropdown): บัญชี / ทีม / ตั้งค่า / ออกจากระบบ
 *  - หลายบัญชีในเครื่องเดียว (js/account-store.js): ทุก API ส่ง token ของบัญชีที่แท็บนี้ใช้อยู่
 *  - หน้าต่าง: แก้ไขข้อมูล, เปลี่ยนรหัสผ่าน, จัดการทีม, สร้างทีม/รอคำเชิญ (js/account-widgets.js)
 *  - แถบแจ้งคำเชิญเข้าทีม และ Empty State เมื่อยังไม่มีทีม
 */
const AuthUI = (() => {
    const W = AccountWidgets, esc = W.esc;
    let me = null;
    let loadedTeamId;           // ทีมที่แท็บนี้เปิดอยู่ (undefined = ยังไม่ทราบ, null = ยังไม่มีทีม)
    let tabAccount = AccountStore.active();   // บัญชีที่แท็บนี้ใช้ (คงเดิมแม้แท็บอื่นสลับบัญชี จนกว่าจะโหลดหน้าใหม่)
    let authDisabled = false;   // backend ตั้ง USE_DATABASE = False -> ไม่มีบัญชี/ทีม

    // ---------------------------------------------------------------- โหมดตัวอย่าง UI (แก้เลย์เอาต์ได้โดยไม่ต้องมี MySQL)
    // เปิด: http://127.0.0.1:8000/?ui_preview=1  (ใช้ได้เฉพาะตอน USE_DATABASE = False หรือเปิดจากไฟล์)
    // ใช้ข้อมูลสมมติทั้งหมด กดปุ่มได้ทุกปุ่ม (เปลี่ยนเฉพาะในหน้าจอ ไม่ได้บันทึกจริง) — โหลดหน้าใหม่ = กลับเป็นค่าเริ่มต้น
    const wantPreview = true;
    let PREVIEW = false;
    const PREVIEW_LOGIN_KEY = "ssvep_preview_logged_in";   // จำว่า "เข้าสู่ระบบ" ในโหมดตัวอย่างแล้ว (เฉพาะแท็บนี้)
    const PREVIEW_ADD_KEY = "ssvep_preview_added";         // บัญชีที่เพิ่มจากหน้าเข้าสู่ระบบ (ตัวอย่าง)
    const mock = {
        uid: 1, saved: [1, 2],
        users: {
            1: { id: 1, email: "lead@lab.ac.th", username: "Dr. Lead" },
            2: { id: 2, email: "ra1@lab.ac.th", username: "RA One" },
            3: { id: 3, email: "ra2@lab.ac.th", username: "RA Two" },
            4: { id: 4, email: "other@lab.ac.th", username: "Prof. Other" }
        },
        teams: [
            { id: 1, name: "SSVEP Lab", owner: 1, allow: false, members: [1, 2, 3], pending: [{ id: 11, email: "new.member@lab.ac.th", invited_by: "Dr. Lead" }] },
            { id: 2, name: "Fatigue Pilot", owner: 4, allow: false, members: [4, 1], pending: [] }
        ],
        invitations: [{ id: 21, to: 1, team_id: 3, team_name: "BCI Workshop 2027", invited_by: "Prof. Other", invited_by_email: "other@lab.ac.th", created_at: "2026-12-28T09:00:00Z" }],
        current: 1, nextId: 100
    };
    const mockManage = t => t.owner === mock.uid || t.allow;
    function mockMe() {
        const u = mock.users[mock.uid];
        const teams = mock.teams.filter(t => t.members.includes(mock.uid));
        if (!teams.some(t => t.id === mock.current)) mock.current = teams.length ? teams[0].id : null;
        return {
            preview: true, user: { ...u, created_at: "2026-12-01T00:00:00Z" },
            teams: teams.map(t => ({ id: t.id, name: t.name, is_owner: t.owner === mock.uid, members: t.members.length,
                allow_member_manage: t.allow, can_manage: mockManage(t) })),
            current_team_id: mock.current, invitations: mock.invitations.filter(i => i.to === mock.uid), smtp_configured: false
        };
    }
    function mockInvite(t, emails) {
        const invited = [], skipped = [];
        (emails || []).forEach(e => {
            e = String(e).trim().toLowerCase();
            if (t.members.some(id => mock.users[id].email === e)) return skipped.push({ email: e, reason: "เป็นสมาชิกทีมอยู่แล้ว" });
            if (t.pending.some(i => i.email === e)) return skipped.push({ email: e, reason: "เชิญไว้แล้ว รอตอบรับ" });
            t.pending.push({ id: mock.nextId++, email: e, invited_by: mock.users[mock.uid].username }); invited.push(e);
        });
        return { invited, skipped };
    }
    function mockApi(path, body, method) {
        const m = (method || (body === undefined ? "GET" : "POST")).toUpperCase();
        const fail = (msg) => { throw new Error(msg); };
        const team = (id) => mock.teams.find(t => t.id === Number(id)) || fail("ไม่พบทีม");
        const managed = (id) => { const t = team(id); return mockManage(t) ? t : fail("เฉพาะเจ้าของทีมเท่านั้นที่จัดการทีมได้ (เจ้าของยังไม่ได้อนุญาตให้สมาชิกจัดการทีม)"); };
        let r;
        if ((r = path.match(/^\/api\/teams\/(\d+)\/members$/)) && m === "GET") {
            const t = team(r[1]);
            return {
                team: { id: t.id, name: t.name, owner_id: t.owner, allow_member_manage: t.allow, can_manage: mockManage(t) },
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
        if (path === "/api/account" && m === "DELETE") {
            const busy = mock.teams.filter(t => t.owner === mock.uid && t.members.length > 1).map(t => t.name);
            if (busy.length) fail(`ยังลบบัญชีไม่ได้ เพราะคุณเป็นเจ้าของทีมที่มีสมาชิกอื่นอยู่: ${busy.join(", ")} — กรุณาโอนสิทธิ์ความเป็นเจ้าของให้สมาชิกอื่น หรือลบทีมก่อน`);
            mock.teams = mock.teams.filter(t => t.owner !== mock.uid);
            mock.teams.forEach(t => { t.members = t.members.filter(id => id !== mock.uid); });
            return { ok: true };
        }
        if ((r = path.match(/^\/api\/teams\/(\d+)$/)) && m === "PUT") { managed(r[1]).name = body.name; return mockMe(); }
        if ((r = path.match(/^\/api\/teams\/(\d+)$/)) && m === "DELETE") { const t = team(r[1]); mock.teams = mock.teams.filter(x => x !== t); return mockMe(); }
        if ((r = path.match(/^\/api\/teams\/(\d+)\/settings$/))) { team(r[1]).allow = Boolean(body.allow_member_manage); return mockMe(); }
        if ((r = path.match(/^\/api\/teams\/(\d+)\/transfer$/))) { team(r[1]).owner = Number(body.user_id); return mockMe(); }
        if ((r = path.match(/^\/api\/teams\/(\d+)\/invitations$/))) return mockInvite(managed(r[1]), body.emails);
        if ((r = path.match(/^\/api\/teams\/(\d+)\/invitations\/(\d+)$/))) {
            const t = managed(r[1]); t.pending = t.pending.filter(i => i.id !== Number(r[2])); return { ok: true };
        }
        if ((r = path.match(/^\/api\/teams\/(\d+)\/members\/(\d+)$/))) {
            const uid = Number(r[2]);
            const t = uid === mock.uid ? team(r[1]) : managed(r[1]);
            if (uid === t.owner) fail("ลบเจ้าของทีมออกจากทีมไม่ได้");
            t.members = t.members.filter(id => id !== uid);
            return { ok: true, left: uid === mock.uid };
        }
        if ((r = path.match(/^\/api\/teams\/(\d+)\/select$/))) { mock.current = Number(r[1]); return mockMe(); }
        if (path === "/api/teams" && m === "POST") {
            const t = { id: mock.nextId++, name: body.name, owner: mock.uid, allow: false, members: [mock.uid], pending: [] };
            mock.teams.push(t); mock.current = t.id;
            const inv = mockInvite(t, body.emails);
            return { ...mockMe(), ...inv };
        }
        if ((r = path.match(/^\/api\/invitations\/(\d+)\/(accept|decline)$/))) {
            const inv = mock.invitations.find(i => i.id === Number(r[1])) || fail("ไม่พบคำเชิญ");
            mock.invitations = mock.invitations.filter(i => i !== inv);
            if (r[2] === "accept") {
                mock.teams.push({ id: inv.team_id, name: inv.team_name, owner: 4, allow: false, members: [4, mock.uid], pending: [] });
                mock.current = inv.team_id;
            }
            return mockMe();
        }
        if (path === "/api/auth/logout") return { ok: true };
        fail("โหมดตัวอย่าง: ไม่มีข้อมูลสมมติสำหรับ " + path);
    }

    // ---------------------------------------------------------------- API: แนบ token + ทีมของแท็บนี้, 401 -> login
    const _fetch = window.fetch.bind(window);
    window.fetch = async function (input, init) {
        const url = typeof input === "string" ? input : (input && input.url) || "";
        const ours = (url.startsWith("/") || url.startsWith(location.origin + "/")) && url.includes("/api/");
        if (ours && typeof input === "string" && !PREVIEW) {
            const h = new Headers((init && init.headers) || {});
            if (tabAccount && !h.has("Authorization")) h.set("Authorization", `Bearer ${tabAccount.token}`);
            if (loadedTeamId && !url.includes("/api/auth/") && !h.has("X-Team-Id")) h.set("X-Team-Id", String(loadedTeamId));
            init = { ...init, headers: h };
        }
        const res = await _fetch(input, init);
        if (res.status === 401 && ours && !url.includes("/api/auth/")) sessionExpired();
        return res;
    };
    let leaving = false;
    function goLogin(query = "") {
        if (leaving) return;
        leaving = true;
        location.href = "/login.html" + query;
    }
    function goHome() { leaving = true; location.href = "/"; }
    /** token ของบัญชีนี้ใช้ไม่ได้แล้ว (หมดอายุ / เปลี่ยนรหัสผ่านจากเครื่องอื่น) -> เอาออกจากรายการแล้วให้เข้าระบบใหม่ */
    function sessionExpired() {
        const cur = tabAccount && AccountStore.get(tabAccount.userId);
        if (cur && cur.token !== tabAccount.token) { goHome(); return; }   // เข้าระบบใหม่จากแท็บอื่นแล้ว -> ใช้ token ใหม่
        if (tabAccount) AccountStore.remove(tabAccount.userId);
        goLogin();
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
    // showToast ใส่ข้อความเป็น HTML -> escape ชื่อผู้ใช้/ชื่อทีมก่อน
    const toast = m => { if (typeof showToast === "function") showToast(esc(m)); else console.log(m); };
    const curTeam = () => (me && me.teams || []).find(t => t.id === me.current_team_id) || null;
    const experimentBusy = () => Boolean(window.isExperimentRunning || (typeof state !== "undefined" && state.isRunning)
        || (typeof StimCalibration !== "undefined" && StimCalibration.isActive && StimCalibration.isActive()));
    const hasUnsaved = () => typeof state !== "undefined" && !state.hasExportedCSV && Object.keys(state.completedConditions || {}).length > 0;
    /** ข้อความเตือนก่อนโหลดหน้าใหม่ (ว่าง = ไม่มีอะไรค้าง) */
    const workWarning = () => experimentBusy() ? "กำลังทดลองหรือ Calibrate อยู่ การทำงานที่ค้างอยู่จะหยุดทันที"
        : hasUnsaved() ? "มีผลการทดลองที่ยังไม่ได้ส่งออก ข้อมูลบนหน้าจอจะถูกล้าง" : "";
    async function okToLeave(title, ok) {
        const w = workWarning();
        return !w || W.confirm({ title, lines: [w, "ต้องการดำเนินการต่อหรือไม่?"], ok, danger: true });
    }
    // ค่าที่ค้างในแท็บนี้ (ผล Eye Calibration, ผลที่บันทึกอัตโนมัติ) เป็นของทีม/บัญชีเดิม -> ล้างก่อนโหลดหน้าใหม่
    function clearTabState() {
        try { sessionStorage.clear(); } catch (e) { }
        if (typeof clearAutoSavedSession === "function") clearAutoSavedSession();
    }

    // ---------------------------------------------------------------- เมนูชื่อบัญชี (Profile Dropdown)
    const svg = (d, cls = "") => `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
    const I = {
        next: svg(`<path d="m9 6 6 6-6 6"/>`, "pm-end"), tick: svg(`<path stroke-width="2.4" d="m5 13 4 4L19 7"/>`, "pm-tick"),
        plus: svg(`<path d="M12 5v14M5 12h14"/>`),
        team: svg(`<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 4.8a3.5 3.5 0 0 1 0 6.4M18 14.2a6.5 6.5 0 0 1 3.5 5.8"/>`),
        edit: svg(`<path d="M4 20h4L19 9l-4-4L4 16v4ZM13.5 6.5l4 4"/>`),
        lock: svg(`<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>`),
        gear: svg(`<path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/>`),
        lang: svg(`<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.300 6.400-3.800 9c-2.500-2.600-3.800-5.600-3.800-9S9.500 5.600 12 3Z"/>`),
        out: svg(`<path d="M14 4H6a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h8M10 12h10m-3.500-3.500L20 12l-3.500 3.500"/>`)
    };
    const ava = name => `<span class="pm-ava" data-no-i18n aria-hidden="true">${esc(String(name || "U").trim().charAt(0).toUpperCase())}</span>`;
    const savedAccounts = () => PREVIEW ? mock.saved.map(id => ({ userId: id, ...mock.users[id] })) : AccountStore.list();

    function renderHeader() {
        const inner = document.querySelector(".header-inner") || document.querySelector("header");
        if (!inner || !me) return;
        let box = document.getElementById("auth-header-slot");
        if (!box) {
            box = document.createElement("div");
            box.id = "auth-header-slot";
            box.className = "flex items-center gap-2 shrink-0";
            inner.appendChild(box);
        }
        const inv = (me.invitations || []).length;
        const wasOpen = Boolean(document.querySelector(".pm"));
        box.innerHTML = `
            <button type="button" id="auth-user-btn" aria-haspopup="true" aria-expanded="${wasOpen}" title="บัญชี ทีม และการตั้งค่า"
                class="auth-pill h-10 inline-flex items-center gap-2 px-2.5 pr-3.5 rounded-full border border-slate-200 bg-white text-sm font-bold text-slate-700 hover:bg-slate-50 cursor-pointer whitespace-nowrap max-w-[210px] transition-colors">
                <span class="w-6 h-6 rounded-full bg-[#087f8c] text-white inline-flex items-center justify-center text-xs font-bold shrink-0" data-no-i18n>${esc(String(me.user.username || "U").trim().charAt(0).toUpperCase())}</span>
                <span class="truncate" ${authDisabled ? "" : "data-no-i18n"}>${esc(me.user.username)}</span>
                ${inv ? `<span class="px-1.5 py-0.5 leading-none rounded-full bg-amber-500 text-white text-[11px] font-extrabold shrink-0">${inv}</span>` : ""}
            </button>`;
        box.querySelector("#auth-user-btn").onclick = () => (document.querySelector(".pm") ? closeMenu() : openMenu());
    }

    function menuHTML() {
        const team = curTeam();
        const lang = I18N.lang;
        const item = (act, icon, text, cls = "") => `<button type="button" class="pm-item ${cls}" data-act="${act}">${icon}<span class="pm-txt">${text}</span></button>`;
        const group = (head, sub, narrow) => `<div class="pm-group"><button type="button" class="pm-item" aria-haspopup="true" aria-expanded="false">${head}${I.next}</button>
            <div class="pm-sub ${narrow ? "is-narrow" : ""}"><div class="pm-sub-in">${sub}</div></div></div>`;
        const langGroup = group(`${I.lang}<span class="pm-txt">เปลี่ยนภาษา</span>`,
            [["th", "ไทย"], ["en", "อังกฤษ"]].map(([k, name]) =>
                `<button type="button" class="pm-item" data-lang="${k}" ${k === lang ? `aria-current="true"` : ""}><span class="pm-txt">${name}</span>${k === lang ? I.tick : ""}</button>`).join(""), true);
        if (authDisabled) return `<p class="pm-empty">ระบบบัญชีและทีมปิดใช้งานชั่วคราว</p><div class="pm-div"></div>${langGroup}`;

        const accounts = savedAccounts().map(a => {
            const cur = a.userId === me.user.id;
            return `<button type="button" class="pm-item" data-account="${a.userId}" ${cur ? `aria-current="true"` : ""}>${ava(a.username)}
                <span class="pm-txt" data-no-i18n><b>${esc(a.username)}</b><small>${esc(a.email)}</small></span>${cur ? I.tick : ""}</button>`;
        }).join("");
        const teams = (me.teams || []).map(t => `<button type="button" class="pm-item" data-team="${t.id}" ${t === team ? `aria-current="true"` : ""}>
                <span class="pm-txt" data-no-i18n><b>${esc(t.name)}</b></span>${t === team ? I.tick : ""}</button>`).join("");
        return `
            ${group(`${ava(me.user.username)}<span class="pm-txt" data-no-i18n><b>${esc(me.user.username)}</b><small>${esc(me.user.email)}</small></span>`,
                `${accounts}<div class="pm-div"></div>${item("add-account", I.plus, "เพิ่มบัญชีอื่น")}`)}
            <div class="pm-div"></div>
            ${group(`${I.team}<span class="pm-txt">${team ? `<b data-no-i18n>${esc(team.name)}</b>` : "ยังไม่มีทีม"}</span>`,
                `${teams || `<div class="pm-empty">ยังไม่มีทีม</div>`}<div class="pm-div"></div>${item("new-team", I.plus, "สร้างทีมใหม่")}`)}
            <div class="pm-div"></div>
            ${item("profile", I.edit, "แก้ไขข้อมูล")}
            ${item("password", I.lock, "เปลี่ยนรหัสผ่าน")}
            ${item("team", I.gear, "จัดการทีม")}
            ${langGroup}
            <div class="pm-div"></div>
            ${item("logout", I.out, "ออกจากระบบ", "is-red")}`;
    }

    function closeMenu(refocus) {
        const pm = document.querySelector(".pm");
        if (!pm) return;
        pm.remove();
        const b = document.getElementById("auth-user-btn");
        if (b) { b.setAttribute("aria-expanded", "false"); if (refocus) b.focus(); }
    }
    function openMenu() {
        const btn = document.getElementById("auth-user-btn");
        const pm = document.createElement("div");
        pm.className = "pm";
        pm.innerHTML = menuHTML();
        document.body.appendChild(pm);
        const r = btn.getBoundingClientRect();
        pm.style.top = `${Math.round(r.bottom + 8)}px`;
        pm.style.left = `${Math.round(Math.max(8, Math.min(r.right, innerWidth - 8) - pm.offsetWidth))}px`;
        btn.setAttribute("aria-expanded", "true");

        // เมนูย่อย: ชี้ (เมาส์) หรือกด (จอสัมผัส / คีย์บอร์ด)
        const groups = [...pm.querySelectorAll(".pm-group")];
        const setOpen = g => groups.forEach(x => {
            x.classList.toggle("is-open", x === g);
            x.firstElementChild.setAttribute("aria-expanded", String(x === g));
        });
        const wide = () => innerWidth > 640;
        groups.forEach(g => {
            let byHover = false;
            g.addEventListener("pointerenter", e => { if (e.pointerType === "mouse" && wide()) { byHover = !g.classList.contains("is-open"); setOpen(g); } });
            g.firstElementChild.onclick = () => {
                const isOpen = g.classList.contains("is-open");
                setOpen(isOpen && !byHover ? null : g);   // กดครั้งแรกหลังชี้ = ค้างไว้ ไม่ใช่ปิด
                byHover = false;
            };
        });
        pm.querySelectorAll(":scope > .pm-item").forEach(x => x.addEventListener("pointerenter", e => { if (e.pointerType === "mouse" && wide()) setOpen(null); }));

        const acts = { "add-account": addAccount, "new-team": openCreateTeam, profile: openProfile, password: openPassword, team: openTeam, logout };
        pm.addEventListener("click", e => {
            const b = e.target.closest("button");
            if (!b) return;
            const d = b.dataset;
            if (!d.act && !d.account && !d.team && !d.lang) return;
            closeMenu(true);
            if (d.act) acts[d.act]();
            else if (d.account) switchAccount(Number(d.account));
            else if (d.team) switchTeam(Number(d.team));
            else I18N.setLang(d.lang);
        });
    }
    document.addEventListener("pointerdown", e => {
        if (!e.target.closest(".pm") && !e.target.closest("#auth-user-btn")) closeMenu();
    });
    window.addEventListener("keydown", e => {
        const pm = document.querySelector(".pm");
        if (!pm || W.isOpen()) return;
        if (e.key === "Escape") { e.stopImmediatePropagation(); closeMenu(true); }
        else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault(); e.stopImmediatePropagation();
            const f = [...pm.querySelectorAll("button")].filter(x => x.offsetParent);
            const i = f.indexOf(document.activeElement);
            f[(i + (e.key === "ArrowDown" ? 1 : i < 0 ? 0 : -1) + f.length) % f.length].focus();
        }
        else if (pm.contains(document.activeElement)) e.stopImmediatePropagation();   // Enter/Spacebar = กดเมนู ไม่ใช่ปุ่มลัดของการทดลอง
    }, true);
    window.addEventListener("resize", () => closeMenu());

    // ---------------------------------------------------------------- สลับ / เพิ่ม / ออกจากบัญชี
    async function switchAccount(id) {
        if (id === me.user.id) return;
        if (!await okToLeave("สลับบัญชี", "สลับบัญชี")) return;
        if (PREVIEW) { mock.uid = id; me = mockMe(); refreshAll(); toast("โหมดตัวอย่าง: สลับบัญชีแล้ว"); return; }
        const acc = AccountStore.get(id);
        try {
            if (await AccountStore.switchTo(id)) { clearTabState(); goHome(); return; }   // โหลดหน้าใหม่ = ล้าง State ทั้งหมดแล้วดึงข้อมูลของบัญชีใหม่
            const again = await W.confirm({ title: "บัญชีนี้หมดเวลาเข้าสู่ระบบแล้ว", lines: [acc ? acc.email : "", "กรุณาเข้าสู่ระบบบัญชีนี้อีกครั้ง"], ok: "เข้าสู่ระบบ" });
            if (again) goLogin(`?add=1`);
        } catch (e) { toast(e.message); }
    }
    async function addAccount() {
        if (!await okToLeave("เพิ่มบัญชี", "ไปหน้าเข้าสู่ระบบ")) return;
        goLogin(PREVIEW ? "?add=1&ui_preview=1" : "?add=1");   // ไม่ล้าง Session เดิม
    }
    /** หลังออกจากระบบ / ลบบัญชี: ไปบัญชีถัดไปที่ยังเข้าสู่ระบบค้างอยู่ — ไม่เหลือเลยค่อยกลับหน้าเข้าสู่ระบบ */
    async function leaveAccount() {
        if (PREVIEW) {
            mock.saved = mock.saved.filter(id => id !== mock.uid);
            if (mock.saved.length) { mock.uid = mock.saved[0]; me = mockMe(); refreshAll(); toast("โหมดตัวอย่าง: สลับไปบัญชีถัดไปแล้ว"); return; }
            try { sessionStorage.removeItem(PREVIEW_LOGIN_KEY); sessionStorage.removeItem(PREVIEW_ADD_KEY); } catch (e) { }
            goLogin("?ui_preview=1");
            return;
        }
        AccountStore.remove(me.user.id);
        clearTabState();
        let next = null;
        try { next = await AccountStore.switchToNext(); } catch (e) { }
        if (next) goHome(); else goLogin();
    }
    async function logout() {
        const others = savedAccounts().filter(a => a.userId !== me.user.id);
        const yes = await W.confirm({
            title: "ออกจากระบบ?", ok: "ออกจากระบบ", danger: true,
            lines: [workWarning(), others.length ? "ออกจากระบบเฉพาะบัญชีนี้ แล้วสลับไปบัญชีถัดไปที่ยังเข้าสู่ระบบอยู่ในเครื่องนี้" : "คุณต้องเข้าสู่ระบบอีกครั้งเพื่อใช้งาน"]
        });
        if (!yes) return;
        try { await api("/api/auth/logout", {}); } catch (e) { }
        await leaveAccount();
    }

    // ---------------------------------------------------------------- หน้าต่างแก้ไขข้อมูล / เปลี่ยนรหัสผ่าน
    /** ผูกฟอร์มในหน้าต่าง: ปิดปุ่มระหว่างส่ง + แสดงข้อผิดพลาดในหน้าต่าง */
    function onSubmit(m, sel, fn) {
        const f = m.el.querySelector(sel);
        f.addEventListener("submit", async e => {
            e.preventDefault();
            const b = f.querySelector("[type=submit]"), msg = f.querySelector(".acc-msg");
            msg.textContent = ""; b.disabled = true;
            try { await fn(f); } catch (err) { msg.textContent = err.message; } finally { b.disabled = false; }
        });
    }
    function openProfile() {
        const m = W.modal({
            title: "แก้ไขข้อมูล", body: `
            <form id="pf-form"><label class="acc-label" for="pf-name">ชื่อผู้ใช้</label>
                <div class="acc-row"><input id="pf-name" class="acc-input" maxlength="100" required value="${esc(me.user.username)}" autocomplete="off" />
                    <button type="submit" class="acc-btn">บันทึก</button></div>
                <label class="acc-label">อีเมล</label><div data-no-i18n>${esc(me.user.email)}</div>
                <div class="acc-msg" role="alert"></div></form>
            <div class="acc-sec"><div class="acc-row" style="justify-content:space-between"><span class="acc-hint">หากลบบัญชีแล้ว จะไม่สามารถเข้าสู่ระบบได้อีก</span>
                <button type="button" class="acc-btn is-danger-plain" id="pf-delete">ลบบัญชีนี้</button></div>
                <div class="acc-msg" id="pf-del-msg" role="alert"></div></div>`
        });
        onSubmit(m, "#pf-form", async f => {
            me = await api("/api/account/username", { username: f.querySelector("#pf-name").value }, "PUT");
            syncStore(); refreshAll(); m.close(); toast("บันทึกชื่อผู้ใช้แล้ว");
        });
        m.el.querySelector("#pf-delete").onclick = async () => {
            const solo = me.teams.filter(t => t.is_owner && t.members <= 1).map(t => t.name);
            const yes = await W.confirm({
                title: "ลบบัญชีนี้?", ok: "ลบบัญชี", danger: true,
                lines: [workWarning(), me.user.email, "คุณจะไม่สามารถเข้าสู่ระบบด้วยบัญชีนี้ได้อีก แต่ข้อมูลการทดลองในทีมจะยังอยู่ครบ",
                    solo.length ? `ทีมที่มีคุณอยู่คนเดียวจะถูกปิดไปด้วย: ${solo.join(", ")}` : ""]
            });
            if (!yes) return;
            try { await api("/api/account", undefined, "DELETE"); m.close(); await leaveAccount(); }
            catch (e) { m.el.querySelector("#pf-del-msg").textContent = e.message; }
        };
    }
    function openPassword() {
        const pw = (id, label, ac) => `<label class="acc-label" for="${id}">${label}</label><input id="${id}" type="password" class="acc-input" autocomplete="${ac}" required />`;
        const m = W.modal({
            title: "เปลี่ยนรหัสผ่าน", body: `<form id="pw-form">
                <input type="text" autocomplete="username" value="${esc(me.user.email)}" hidden />
                ${pw("pw-cur", "รหัสผ่านปัจจุบัน", "current-password")}${pw("pw-new", "รหัสผ่านใหม่ (อย่างน้อย 8 ตัวอักษร)", "new-password")}${pw("pw-new2", "ยืนยันรหัสผ่านใหม่", "new-password")}
                <div class="acc-msg" role="alert"></div>
                <div class="acc-actions"><button type="submit" class="acc-btn">เปลี่ยนรหัสผ่าน</button></div></form>`
        });
        onSubmit(m, "#pw-form", async f => {
            const v = id => f.querySelector(id).value;
            if (v("#pw-new") !== v("#pw-new2")) throw new Error("รหัสผ่านใหม่ทั้งสองช่องไม่ตรงกัน");
            await api("/api/account/password", { current_password: v("#pw-cur"), new_password: v("#pw-new") }, "PUT");
            m.close(); toast("เปลี่ยนรหัสผ่านแล้ว");
        });
    }

    // ---------------------------------------------------------------- หน้าต่างจัดการทีม
    async function openTeam() {
        const team = curTeam();
        if (!team) return openCreateTeam();
        const m = W.modal({ title: "จัดการทีม", size: "is-wide", body: `<p class="acc-hint">กำลังโหลด...</p>` });
        await renderTeam(m, team.id);
    }
    async function renderTeam(m, teamId) {
        let d;
        try { d = await api(`/api/teams/${teamId}/members`); }
        catch (e) { m.el.innerHTML = `<div class="acc-msg">${esc(e.message)}</div>`; return; }
        const t = d.team, can = t.can_manage, owner = t.owner_id === me.user.id;
        const pend = d.pending_invitations || [];
        m.el.innerHTML = `
            ${can ? `<form id="tm-name-form"><label class="acc-label" for="tm-name">ชื่อทีม</label>
                <div class="acc-row"><input id="tm-name" class="acc-input" maxlength="150" required value="${esc(t.name)}" autocomplete="off" /><button type="submit" class="acc-btn">บันทึก</button></div>
                <div class="acc-msg" role="alert"></div></form>`
                : `<label class="acc-label">ชื่อทีม</label><div data-no-i18n>${esc(t.name)}</div>
                   <p class="acc-hint" style="margin-top:8px">เฉพาะเจ้าของทีมเท่านั้นที่เพิ่มหรือลบสมาชิกได้</p>`}
            <div class="acc-sec"><h4>สมาชิก ${d.members.length} คน</h4>
                ${d.members.map(x => `<div class="acc-person">${ava(x.username)}
                    <span class="pm-txt"><b><span data-no-i18n>${esc(x.username)}</span>${x.is_me ? ` <span class="acc-hint">(คุณ)</span>` : ""}${x.is_owner ? ` <span class="acc-tag">เจ้าของทีม</span>` : ""}</b><small data-no-i18n>${esc(x.email)}</small></span>
                    <span class="acc-btns">
                        ${owner && !x.is_owner ? `<button type="button" class="acc-btn is-plain is-sm" data-give="${x.user_id}">โอนสิทธิ์เจ้าของ</button>` : ""}
                        ${can && !x.is_owner && !x.is_me ? `<button type="button" class="acc-btn is-danger-plain is-sm" data-rm="${x.user_id}">ลบออก</button>` : ""}
                        ${x.is_me && !x.is_owner ? `<button type="button" class="acc-btn is-danger-plain is-sm" data-leave="${x.user_id}">ออกจากทีม</button>` : ""}
                    </span></div>`).join("")}</div>
            ${can ? `<form class="acc-sec" id="tm-invite-form"><h4>เพิ่มสมาชิก</h4><div id="tm-emails"></div>
                <div class="acc-msg" role="alert"></div>
                <div class="acc-actions" style="margin-top:8px"><button type="submit" class="acc-btn">ส่งคำเชิญ</button></div></form>` : ""}
            ${pend.length ? `<div class="acc-sec"><h4>คำเชิญที่รอตอบรับ ${pend.length} รายการ</h4>
                ${pend.map(i => `<div class="acc-person"><span class="pm-txt"><b data-no-i18n>${esc(i.email)}</b><small>เชิญโดย <span data-no-i18n>${esc(i.invited_by)}</span></small></span>
                    ${can ? `<button type="button" class="acc-btn is-plain is-sm" data-cancel="${i.id}">ยกเลิกคำเชิญ</button>` : ""}</div>`).join("")}</div>` : ""}
            ${owner ? `<div class="acc-sec"><label class="acc-toggle"><span><b>อนุญาตให้สมาชิกจัดการทีมได้</b><span class="acc-hint">สมาชิกทุกคนจะเพิ่ม ลบ และเชิญสมาชิกได้ แต่ลบเจ้าของทีมไม่ได้</span></span>
                <input type="checkbox" id="tm-allow" ${t.allow_member_manage ? "checked" : ""} /><i></i></label></div>
            <div class="acc-sec"><div class="acc-row" style="justify-content:space-between"><span class="acc-hint">หากลบทีมนี้แล้ว สมาชิกทุกคนจะไม่สามารถเข้าถึงทีมนี้ได้อีก</span>
                <button type="button" class="acc-btn is-danger-plain" id="tm-delete">ลบทีม</button></div></div>` : ""}
            <div class="acc-msg" id="tm-msg" role="alert"></div>`;

        const again = () => renderTeam(m, teamId);
        const run = async fn => { try { await fn(); } catch (e) { const x = m.el.querySelector("#tm-msg"); if (x) { x.textContent = e.message; x.scrollIntoView({ block: "nearest" }); } } };
        const who = id => { const x = d.members.find(y => y.user_id === Number(id)); return `${x.username} (${x.email})`; };
        const each = (sel, fn) => m.el.querySelectorAll(sel).forEach(b => { b.onclick = () => run(() => fn(b)); });

        if (can) {
            onSubmit(m, "#tm-name-form", async f => {
                me = await api(`/api/teams/${teamId}`, { name: f.querySelector("#tm-name").value }, "PUT");
                refreshAll(); toast("บันทึกชื่อทีมแล้ว");
            });
            const rows = W.emailRows(m.el.querySelector("#tm-emails"));
            onSubmit(m, "#tm-invite-form", async () => {
                const emails = rows.values();
                if (!emails.length) throw new Error("กรุณาใส่อีเมลอย่างน้อย 1 อีเมล");
                const r = await api(`/api/teams/${teamId}/invitations`, { emails });
                await W.notice({ title: r.invited.length ? "เชิญสำเร็จแล้ว" : "ไม่มีคำเชิญใหม่", html: W.inviteSummary(r) });
                await again();
            });
        }
        each("[data-rm]", async b => {
            if (!await W.confirm({ title: "ลบสมาชิกออกจากทีม?", lines: [who(b.dataset.rm)], ok: "ลบออก", danger: true })) return;
            await api(`/api/teams/${teamId}/members/${b.dataset.rm}`, undefined, "DELETE");
            await again(); reload();
        });
        each("[data-give]", async b => {
            if (!await W.confirm({ title: "โอนสิทธิ์ความเป็นเจ้าของทีม?", lines: [who(b.dataset.give), "คุณจะเป็นสมาชิกทั่วไป และขอสิทธิ์คืนเองไม่ได้"], ok: "โอนสิทธิ์", danger: true })) return;
            me = await api(`/api/teams/${teamId}/transfer`, { user_id: Number(b.dataset.give) });
            refreshAll(); await again(); toast("โอนสิทธิ์เจ้าของทีมแล้ว");
        });
        each("[data-cancel]", async b => { await api(`/api/teams/${teamId}/invitations/${b.dataset.cancel}`, undefined, "DELETE"); await again(); });
        each("[data-leave]", async b => {
            if (!await W.confirm({ title: "ออกจากทีมนี้?", lines: [workWarning(), "คุณจะใช้ข้อมูลของทีมนี้ไม่ได้อีกจนกว่าจะมีคนเชิญใหม่"], ok: "ออกจากทีม", danger: true })) return;
            await api(`/api/teams/${teamId}/members/${b.dataset.leave}`, undefined, "DELETE");
            m.close(); teamChanged("โหมดตัวอย่าง: ออกจากทีมแล้ว");
        });
        each("#tm-delete", async () => {
            if (!await W.confirm({ title: "ลบทีมนี้?", lines: [workWarning(), t.name, `สมาชิก ${d.members.length} คนจะเปิดทีมนี้ไม่ได้อีก และไม่สามารถกู้คืนได้`], ok: "ลบทีม", danger: true })) return;
            await api(`/api/teams/${teamId}`, undefined, "DELETE");
            m.close(); teamChanged("โหมดตัวอย่าง: ลบทีมแล้ว");
        });
        const allow = m.el.querySelector("#tm-allow");
        if (allow) allow.onchange = () => run(async () => {
            const v = allow.checked;
            try { me = await api(`/api/teams/${teamId}/settings`, { allow_member_manage: v }, "PUT"); toast(v ? "อนุญาตให้สมาชิกจัดการทีมแล้ว" : "ปิดสิทธิ์จัดการทีมของสมาชิกแล้ว"); }
            catch (e) { allow.checked = !v; throw e; }
        });
    }

    // ---------------------------------------------------------------- สร้างทีม / รอคำเชิญ
    function openCreateTeam() {
        const m = W.modal({ title: curTeam() ? "สร้างทีมใหม่" : "สร้างทีมหรือรอคำเชิญ", body: "" });
        const draw = () => {
            const invs = me.invitations || [];
            m.el.innerHTML = `
                <form id="ct-form"><label class="acc-label" for="ct-name">ชื่อทีม</label>
                    <input id="ct-name" class="acc-input" maxlength="150" required placeholder="เช่น ทีมวิจัย SSVEP" autocomplete="off" />
                    <label class="acc-label">อีเมลของสมาชิก</label><div id="ct-emails"></div>
                    <div class="acc-msg" role="alert"></div>
                    <div class="acc-actions" style="margin-top:8px"><button type="submit" class="acc-btn">สร้างทีม</button></div></form>
                <div class="acc-sec"><h4>คำเชิญจากทีมอื่น</h4>
                    ${invs.map(inviteRow).join("") || `<p class="acc-hint">ยังไม่มีคำเชิญ ให้เจ้าของทีมเชิญอีเมลนี้: <span data-no-i18n>${esc(me.user.email)}</span></p>`}
                    <button type="button" class="acc-btn is-plain is-sm" id="ct-check" style="margin-top:6px">ตรวจสอบคำเชิญอีกครั้ง</button></div>`;
            const rows = W.emailRows(m.el.querySelector("#ct-emails"));
            onSubmit(m, "#ct-form", async f => {
                const emails = rows.values();
                if (!await okToLeave("สร้างทีมใหม่", "สร้างทีม")) return;
                const r = await api("/api/teams", { name: f.querySelector("#ct-name").value, emails });
                me = r;
                m.close();
                await W.notice({ title: r.invited.length ? "เชิญสำเร็จแล้ว" : "สร้างทีมแล้ว", html: W.inviteSummary(r) });
                teamChanged("โหมดตัวอย่าง: สร้างทีมแล้ว");
            });
            bindInvites(m.el, () => m.close());
            m.el.querySelector("#ct-check").onclick = async () => { await reload(); draw(); };
        };
        draw();
        const i = m.el.querySelector("#ct-name");
        if (i) i.focus();
    }
    /** ทีมที่ใช้งานเปลี่ยน -> โหลดหน้าใหม่ให้ข้อมูลเป็นของทีมนั้น */
    function teamChanged(previewMsg) {
        if (PREVIEW) { me = mockMe(); refreshAll(); toast(previewMsg); return; }
        syncStore(); clearTabState(); goHome();
    }
    const inviteRow = i => `<div class="acc-person"><span class="pm-txt"><b data-no-i18n>${esc(i.team_name)}</b><small>เชิญโดย <span data-no-i18n>${esc(i.invited_by)} (${esc(i.invited_by_email)})</span></small></span>
        <span class="acc-btns"><button type="button" class="acc-btn is-sm" data-acc="${i.id}">ตอบรับ</button><button type="button" class="acc-btn is-plain is-sm" data-dec="${i.id}">ปฏิเสธ</button></span></div>`;
    function bindInvites(root, done) {
        const go = (b, accept) => { b.onclick = async () => { if (await respondInvite(accept ? b.dataset.acc : b.dataset.dec, accept) && done) done(); }; };
        root.querySelectorAll("[data-acc]").forEach(b => go(b, true));
        root.querySelectorAll("[data-dec]").forEach(b => go(b, false));
    }

    function renderInviteBanner() {
        let bar = document.getElementById("auth-invite-banner");
        const invs = (!authDisabled && me && me.invitations) || [];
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
                <div><b data-no-i18n>${esc(i.invited_by)}</b> <span data-no-i18n>(${esc(i.invited_by_email)})</span> เชิญคุณเข้าทีม <b data-no-i18n>${esc(i.team_name)}</b></div>
                <div class="flex gap-2">
                    <button type="button" data-acc="${i.id}" class="px-3 py-1.5 rounded-xl bg-[#087f8c] text-white font-bold cursor-pointer">ตอบรับ</button>
                    <button type="button" data-dec="${i.id}" class="px-3 py-1.5 rounded-xl bg-white border border-amber-300 font-bold cursor-pointer">ปฏิเสธ</button>
                </div>
            </div>`).join("");
        bindInvites(bar);
    }
    async function respondInvite(id, accept) {
        try {
            if (accept && !await okToLeave("ตอบรับคำเชิญและสลับไปทีมใหม่", "ตอบรับ")) return false;
            me = await api(`/api/invitations/${id}/${accept ? "accept" : "decline"}`, {});
            if (accept) teamChanged("โหมดตัวอย่าง: ตอบรับแล้ว"); else refreshAll();
            return true;
        } catch (e) { toast(e.message); return false; }
    }
    async function switchTeam(teamId) {
        if (teamId === me.current_team_id) return;
        if (!await okToLeave("สลับทีม", "สลับทีม")) return;
        try { me = await api(`/api/teams/${teamId}/select`, {}); teamChanged("โหมดตัวอย่าง: สลับทีมแล้ว"); }
        catch (e) { toast(e.message); }
    }

    // ---------------------------------------------------------------- ยังไม่มีทีม (Empty State)
    const noTeam = () => Boolean(me && !authDisabled && !me.current_team_id);
    function renderNoTeam() {
        document.body.classList.toggle("no-team", noTeam());
        let el = document.getElementById("no-team-state");
        if (!noTeam()) { if (el) el.remove(); return; }
        if (el) return;
        el = document.createElement("section");
        el.id = "no-team-state";
        el.innerHTML = `<div class="nt-card">
            <svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="18" cy="17" r="7"/><path d="M5 40a13 13 0 0 1 26 0"/><path d="M37 17v12M31 23h12"/></svg>
            <h2>ยังไม่มีทีม</h2>
            <p>ข้อมูลจะถูกจัดเก็บแยกตามทีม สร้างทีมใหม่หรือรอรับคำเชิญเพื่อเริ่มใช้งาน</p>
            <button type="button" class="acc-btn">สร้างทีมหรือรอคำเชิญ</button></div>`;
        el.querySelector("button").onclick = openCreateTeam;
        const main = document.getElementById("app-main-container");
        main.parentNode.insertBefore(el, main.nextSibling);
    }

    // ---------------------------------------------------------------- โหลดข้อมูลบัญชี
    function refreshAll() {
        renderHeader();
        renderInviteBanner();
        renderNoTeam();
    }
    /** อัปเดต savedAccounts / activeUserId / activeTeamId ให้ตรงกับข้อมูลล่าสุด (เฉพาะเมื่อแท็บนี้ยังเป็นบัญชีที่ใช้งานอยู่) */
    function syncStore() {
        if (PREVIEW || !tabAccount || AccountStore.activeUserId() !== tabAccount.userId) return;
        AccountStore.activate(me, tabAccount.token);
    }
    /** ตั้ง cookie ให้เป็นบัญชี/ทีมของแท็บนี้ แล้วต่อ WebSocket ใหม่ (สัญญาณ EEG ต้องบันทึกลงทีมเดียวกับที่แสดง) */
    async function syncCookie() {
        const r = await _fetch("/api/auth/switch", {
            method: "POST", credentials: "same-origin",
            headers: { "Content-Type": "application/json", "Authorization": `Bearer ${tabAccount.token}` },
            body: JSON.stringify({ team_id: loadedTeamId || null })
        });
        if (r.ok && typeof eegSocket !== "undefined" && eegSocket) eegSocket.close();
    }
    async function reload() {
        if (PREVIEW) { me = mockMe(); refreshAll(); return me; }
        if (leaving) return me;
        try {
            // แท็บอื่นสลับ/ออกจากบัญชีไปแล้ว -> ตามไปด้วย (ไม่ทำระหว่างทดลอง: แท็บนี้ยังส่งข้อมูลด้วยบัญชีเดิมของตัวเอง)
            if (tabAccount && AccountStore.activeUserId() !== tabAccount.userId && !experimentBusy()) { clearTabState(); goHome(); return me; }
            const wantTeam = loadedTeamId === undefined ? (tabAccount && tabAccount.lastTeamId) : loadedTeamId;
            const res = await fetch("/api/auth/me", { credentials: "same-origin", headers: wantTeam ? { "X-Team-Id": String(wantTeam) } : {} });
            if (res.status === 401) { sessionExpired(); return; }
            if (!res.ok) return me;
            const fresh = await res.json();
            if (fresh.auth_disabled) {
                if (wantPreview) return startPreview();
                me = fresh; authDisabled = true; refreshAll(); return me;
            }
            me = fresh;
            if (!tabAccount) {   // เข้าระบบไว้ก่อนมีระบบหลายบัญชี (มีแต่ cookie) -> เก็บเข้า savedAccounts
                const r = await _fetch("/api/auth/session-token", { method: "POST", credentials: "same-origin" });
                if (r.ok) { AccountStore.activate(me, (await r.json()).token); tabAccount = AccountStore.active(); }
            }
            // ถูกลบออกจากทีมที่เปิดอยู่ -> server ใช้ทีมอื่นแทน: โหลดหน้าใหม่เพื่อไม่ให้ข้อมูลสองทีมปนกัน
            if (loadedTeamId === undefined) loadedTeamId = me.current_team_id;
            else if (me.current_team_id !== loadedTeamId) {
                if (loadedTeamId) alert("คุณไม่ได้อยู่ในทีมที่เปิดอยู่แล้ว ระบบจะโหลดหน้าใหม่ด้วยทีมอื่นของคุณ");
                syncStore(); clearTabState(); goHome(); return;
            }
            syncStore();
            if (me.cookie_synced === false && tabAccount && (experimentBusy() || AccountStore.activeUserId() === tabAccount.userId)) await syncCookie();
            refreshAll();
        } catch (e) { console.warn("[AuthUI]", e); }
        return me;
    }

    function startPreview() {
        // เหมือนของจริง: ยังไม่ได้เข้าสู่ระบบ -> ไปหน้าเข้าสู่ระบบ (ตัวอย่าง) ก่อน
        let loggedIn = false, added = [];
        try {
            loggedIn = sessionStorage.getItem(PREVIEW_LOGIN_KEY) === "1";
            added = JSON.parse(sessionStorage.getItem(PREVIEW_ADD_KEY) || "[]");
        } catch (e) { }
        if (!loggedIn && location.protocol !== "file:") { goLogin("?ui_preview=1"); return null; }
        PREVIEW = true; authDisabled = false;
        added.forEach((u, i) => {   // บัญชีที่เพิ่ม / สมัครใหม่ในโหมดตัวอย่าง
            const id = 50 + i;
            mock.users[id] = { id, email: u.email, username: u.username };
            mock.saved.push(id); mock.uid = id;
            if (u.team) mock.teams.push({ id: 60 + i, name: u.team, owner: id, allow: false, members: [id], pending: (u.invited || []).map((e, k) => ({ id: 500 + i * 50 + k, email: e, invited_by: u.username })) });
        });
        me = mockMe();
        refreshAll();
        console.info("[AuthUI] โหมดตัวอย่าง UI — ข้อมูลบัญชี/ทีมเป็นข้อมูลสมมติ");
        return me;
    }

    function init() {
        // ข้อความที่วาดบน canvas ต้องวาดใหม่เมื่อเปลี่ยนภาษา
        I18N.onChange(() => {
            if (experimentBusy()) return;
            try { if (typeof renderAllStimulusCanvases === "function") renderAllStimulusCanvases(); } catch (e) { }
            try { if (typeof ITRDashboard !== "undefined") ITRDashboard.updateAll(); } catch (e) { }
        });
        if (location.protocol === "file:") {   // เปิดจากไฟล์โดยตรง: ไม่มีระบบบัญชี (ยกเว้นโหมดตัวอย่าง)
            if (wantPreview) startPreview();
            else { authDisabled = true; me = { user: { username: "เครื่องนี้" }, teams: [], invitations: [] }; refreshAll(); }
            return;
        }
        reload();
        setInterval(() => { if (!experimentBusy()) reload(); }, 60000);   // คำเชิญใหม่ / ถูกลบออกจากทีม
        window.addEventListener("storage", e => {   // แท็บอื่นสลับบัญชี / ออกจากระบบ
            if (e.key === AccountStore.KEYS.user && !PREVIEW && !experimentBusy()) setTimeout(reload, 300);
        });
    }

    return { init, reload, noTeam, get me() { return me; }, goLogin };
})();
window.AuthUI = AuthUI;
