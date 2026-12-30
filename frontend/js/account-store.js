/**
 * js/account-store.js — บัญชีที่เข้าสู่ระบบค้างไว้ในเครื่องนี้ (ใช้ร่วมกันทั้ง index.html และ login.html)
 *   localStorage.savedAccounts = [{ userId, username, email, token, lastTeamId }]
 *   localStorage.activeUserId  = บัญชีที่ใช้งานอยู่
 *   localStorage.activeTeamId  = ทีมที่ใช้งานอยู่ (ว่าง = ยังไม่มีทีม)
 */
const AccountStore = (() => {
    const K = { list: "savedAccounts", user: "activeUserId", team: "activeTeamId" };
    const read = k => { try { return localStorage.getItem(k); } catch (e) { return null; } };
    const write = (k, v) => { try { v == null || v === "" ? localStorage.removeItem(k) : localStorage.setItem(k, String(v)); } catch (e) { } };

    function list() {
        try {
            const a = JSON.parse(read(K.list) || "[]");
            return Array.isArray(a) ? a.filter(x => x && x.userId && x.token) : [];
        } catch (e) { return []; }
    }
    const saveList = a => write(K.list, a.length ? JSON.stringify(a) : null);
    const get = id => list().find(a => a.userId === Number(id)) || null;
    const activeUserId = () => Number(read(K.user)) || null;
    const active = () => get(activeUserId());

    /** เพิ่ม/อัปเดตบัญชี แล้วตั้งเป็นบัญชีที่ใช้งานอยู่ — me = ข้อมูลจาก /api/auth/me, login, signup */
    function activate(me, token) {
        const a = list();
        const old = a.find(x => x.userId === me.user.id);
        const rec = {
            userId: me.user.id, username: me.user.username, email: me.user.email,
            token: token || (old && old.token), lastTeamId: me.current_team_id || null
        };
        if (!rec.token) return;
        if (old) Object.assign(old, rec); else a.push(rec);
        saveList(a);
        write(K.team, me.current_team_id);
        write(K.user, me.user.id);
    }
    function remove(id) {
        saveList(list().filter(a => a.userId !== Number(id)));
        if (activeUserId() === Number(id)) { write(K.user, null); write(K.team, null); }
    }

    /** ขอสลับไปบัญชี id: server ตรวจ token แล้วตั้ง cookie ให้ตรงกัน — คืนข้อมูลบัญชี, null = token หมดอายุ (ลบออกจากรายการแล้ว) */
    async function switchTo(id) {
        const acc = get(id);
        if (!acc) return null;
        const res = await fetch("/api/auth/switch", {
            method: "POST", credentials: "same-origin",
            headers: { "Content-Type": "application/json", "Authorization": `Bearer ${acc.token}` },
            body: JSON.stringify({ team_id: acc.lastTeamId || null })
        });
        if (res.status === 401) { remove(id); return null; }
        if (!res.ok) throw new Error(`เกิดข้อผิดพลาด (${res.status})`);
        const me = await res.json();
        activate(me, acc.token);
        return me;
    }
    /** สลับไปบัญชีถัดไปที่ยังใช้ได้ — คืน null ถ้าไม่เหลือเลย */
    async function switchToNext() {
        for (const a of list()) {
            const me = await switchTo(a.userId);
            if (me) return me;
        }
        return null;
    }
    return { KEYS: K, list, get, active, activeUserId, activate, remove, switchTo, switchToNext };
})();
window.AccountStore = AccountStore;
