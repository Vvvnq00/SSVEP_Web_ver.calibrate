"""
routes/auth_routes.py — สมัคร / เข้าระบบ / ลืมรหัสผ่าน / บัญชี / ทีม / คำเชิญ

สิทธิ์: เจ้าของทีมเท่านั้นที่จัดการทีมได้ (เพิ่ม/ลบสมาชิก, เชิญ/ยกเลิกคำเชิญ, เปลี่ยนชื่อทีม)
ถ้าเจ้าของเปิด allow_member_manage สมาชิกทั่วไปทำได้ด้วย — แต่ไม่มีใครลบ "เจ้าของทีม" ออกได้ (เจ้าของลบตัวเองก็ไม่ได้)
เฉพาะเจ้าของ: ตั้งค่า allow_member_manage, โอนสิทธิ์เจ้าของ, ลบทีม
ลบบัญชี/ลบทีม = Soft Delete (users.is_active = 0, teams.deleted_at) ข้อมูลเดิมในตารางอื่นและไฟล์ยังอยู่ครบ
คำเชิญ: แจ้งในระบบ (ผู้ถูกเชิญเห็นแถบคำเชิญหลังเข้าระบบด้วยอีเมลนั้น — ยังไม่มีบัญชีก็สมัครด้วยอีเมลนั้นได้)
"""
from __future__ import annotations

import os
import secrets
import threading
import time
from collections import defaultdict, deque
from datetime import timedelta
from typing import List, Optional

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel
from sqlalchemy import delete, func, select

from services import auth, db
from services.auth import current_team, current_user
from services.db import AuthSession, Invitation, Membership, PasswordReset, Team, User, now

router = APIRouter()
RESET_MINUTES = 60
MAX_INVITES = 50


# ---------------------------------------------------------------- กันเดารหัสผ่าน (ต่อ IP+อีเมล)
_fails = defaultdict(deque)
_fails_lock = threading.Lock()
FAIL_LIMIT, FAIL_WINDOW = 8, 15 * 60


def _too_many(key: str) -> bool:
    with _fails_lock:
        q = _fails[key]
        t = time.time()
        while q and t - q[0] > FAIL_WINDOW:
            q.popleft()
        return len(q) >= FAIL_LIMIT


def _fail(key: str):
    with _fails_lock:
        _fails[key].append(time.time())


def _ip(req: Request) -> str:
    fwd = req.headers.get("x-forwarded-for") if os.environ.get("TRUST_PROXY", "0") == "1" else None
    return (fwd.split(",")[0].strip() if fwd else (req.client.host if req.client else "")) or ""


def _bad(msg: str, code: int = 400):
    raise HTTPException(status_code=code, detail=msg)


def _me():
    u = current_user.get()
    if not u:
        _bad("กรุณาเข้าสู่ระบบ", 401)
    return u


def _require_member(s, team_id: int, uid: int) -> Team:
    team = s.get(Team, team_id)
    if not team or not auth.is_member(s, team_id, uid):
        _bad("ไม่พบทีม หรือคุณไม่ได้เป็นสมาชิกทีมนี้", 404)
    return team


def _can_manage(team: Team, uid: int) -> bool:
    return team.owner_id == uid or bool(team.allow_member_manage)


def _require_manager(s, team_id: int, uid: int) -> Team:
    team = _require_member(s, team_id, uid)
    if not _can_manage(team, uid):
        _bad("เฉพาะเจ้าของทีมเท่านั้นที่จัดการทีมได้ (เจ้าของยังไม่ได้อนุญาตให้สมาชิกจัดการทีม)", 403)
    return team


def _require_owner(s, team_id: int, uid: int) -> Team:
    team = _require_member(s, team_id, uid)
    if team.owner_id != uid:
        _bad("เฉพาะเจ้าของทีมเท่านั้นที่ทำรายการนี้ได้", 403)
    return team


def _active_members(s, team_id: int):
    """สมาชิกที่บัญชียังใช้งานอยู่ (is_active = 1)"""
    return list(s.execute(select(Membership).join(User, User.id == Membership.user_id).where(
        Membership.team_id == team_id, User.is_active.is_(True)).order_by(Membership.id)).scalars())


def _soft_delete_team(s, team: Team):
    team.deleted_at = now()
    for inv in s.execute(select(Invitation).where(Invitation.team_id == team.id,
                                                  Invitation.status == "pending")).scalars():
        inv.status, inv.responded_at = "cancelled", now()


def _new_team(s, name: str, uid: int) -> Team:
    t = Team(name=name, owner_id=uid)
    s.add(t)
    s.flush()
    s.add(Membership(team_id=t.id, user_id=uid, role="owner", added_by=uid))
    s.flush()
    return t


def _invite_emails(s, team: Team, emails: List[str], inviter_id: int):
    """คืน (เชิญแล้ว, ข้าม[(อีเมล, เหตุผล)])"""
    done, skipped = [], []
    seen = set()
    for raw in emails[:MAX_INVITES]:
        raw = (raw or "").strip()
        if not raw:
            continue
        try:
            e = auth.norm_email(raw)
        except ValueError as ex:
            skipped.append((raw, str(ex)))
            continue
        if e in seen:
            continue
        seen.add(e)
        u = s.execute(select(User).where(User.email == e)).scalar_one_or_none()
        if u and auth.is_member(s, team.id, u.id):
            skipped.append((e, "เป็นสมาชิกทีมอยู่แล้ว"))
            continue
        pend = s.execute(select(Invitation).where(Invitation.team_id == team.id, Invitation.email == e,
                                                  Invitation.status == "pending")).scalar_one_or_none()
        if pend:
            skipped.append((e, "เชิญไว้แล้ว รอตอบรับ"))
            continue
        s.add(Invitation(team_id=team.id, email=e, invited_by=inviter_id))
        done.append(e)
    return done, [{"email": e, "reason": r} for e, r in skipped]


def _me_payload(s, uid: int, team_id: Optional[int]):
    user = s.get(User, uid)
    teams = []
    for tid in auth.active_team_ids(s, uid):
        t = s.get(Team, tid)
        n = s.execute(select(func.count(Membership.id)).join(User, User.id == Membership.user_id).where(
            Membership.team_id == t.id, User.is_active.is_(True))).scalar()
        teams.append({"id": t.id, "name": t.name, "is_owner": t.owner_id == uid, "members": n,
                      "allow_member_manage": bool(t.allow_member_manage), "can_manage": _can_manage(t, uid)})
    ids = [t["id"] for t in teams]
    cur = team_id if team_id in ids else (ids[0] if ids else None)
    invs = []
    for inv in s.execute(select(Invitation).where(Invitation.email == user.email,
                                                  Invitation.status == "pending").order_by(Invitation.id)).scalars():
        t = s.get(Team, inv.team_id)
        by = s.get(User, inv.invited_by)
        if t and not t.deleted_at:
            invs.append({"id": inv.id, "team_id": t.id, "team_name": t.name,
                         "invited_by": (by.username if by else ""), "invited_by_email": (by.email if by else ""),
                         "created_at": inv.created_at.isoformat() + "Z"})
    return {"user": {"id": user.id, "email": user.email, "username": user.username,
                     "created_at": user.created_at.isoformat() + "Z"},
            "teams": teams, "current_team_id": cur, "invitations": invs,
            "smtp_configured": auth.smtp_configured()}


# ---------------------------------------------------------------- payloads
class SignupPayload(BaseModel):
    email: str
    username: str
    password: str
    team_name: Optional[str] = None


class LoginPayload(BaseModel):
    email: str
    password: str


class ForgotPayload(BaseModel):
    email: str


class ResetPayload(BaseModel):
    token: str
    password: str


class UsernamePayload(BaseModel):
    username: str


class PasswordPayload(BaseModel):
    current_password: str
    new_password: str


class TeamPayload(BaseModel):
    name: str


class TeamCreatePayload(BaseModel):
    name: str
    emails: Optional[List[str]] = None   # เชิญสมาชิกพร้อมสร้างทีม (หน้าสมัครขั้นที่ 2)


class TeamSettingsPayload(BaseModel):
    allow_member_manage: bool


class TransferPayload(BaseModel):
    user_id: int


class SwitchPayload(BaseModel):
    team_id: Optional[int] = None


class InvitePayload(BaseModel):
    emails: List[str]


# ---------------------------------------------------------------- สมัคร / เข้า / ออก
@router.post("/api/auth/signup")
def signup(payload: SignupPayload, request: Request, response: Response):
    try:
        email = auth.norm_email(payload.email)
        auth.validate_password(payload.password)
    except ValueError as e:
        _bad(str(e))
    username = (payload.username or "").strip()[:100]
    if not username:
        _bad("กรุณากรอกชื่อผู้ใช้")
    with db.session_scope() as s:
        if s.execute(select(User).where(User.email == email)).scalar_one_or_none():
            _bad("อีเมลนี้มีบัญชีอยู่แล้ว — เข้าสู่ระบบ หรือใช้ 'ลืมรหัสผ่าน'", 409)
        user = User(email=email, username=username, password_hash=auth.hash_password(payload.password))
        s.add(user)
        s.flush()
        # หน้าสมัครไม่ถามชื่อทีมแล้ว: สร้างทีม / ตอบรับคำเชิญในขั้นที่ 2 (หรือข้ามไปก่อน = ยังไม่มีทีม)
        name = (payload.team_name or "").strip()[:150]
        team_id = _new_team(s, name, user.id).id if name else None
        token = auth.create_session(s, user.id, request.headers.get("user-agent", ""), _ip(request))
        s.flush()
        auth.set_login_cookies(response, token, team_id)
        out = _me_payload(s, user.id, team_id)
    return {"ok": True, "token": token, **out}


@router.post("/api/auth/login")
def login(payload: LoginPayload, request: Request, response: Response):
    email = (payload.email or "").strip().lower()
    key = f"{_ip(request)}|{email}"
    if _too_many(key):
        _bad("เข้าสู่ระบบผิดหลายครั้ง กรุณารอ 15 นาที", 429)
    with db.session_scope() as s:
        user = s.execute(select(User).where(User.email == email)).scalar_one_or_none()
        if not user or not user.is_active or not auth.check_password(payload.password or "", user.password_hash):
            _fail(key)
            _bad("อีเมลหรือรหัสผ่านไม่ถูกต้อง", 401)
        token = auth.create_session(s, user.id, request.headers.get("user-agent", ""), _ip(request))
        try:
            want = int(request.cookies.get(auth.TEAM_COOKIE) or 0)
        except ValueError:
            want = 0
        out = _me_payload(s, user.id, want or None)
        auth.set_login_cookies(response, token, out["current_team_id"])
        # ลบ session ที่หมดอายุแล้วของผู้ใช้นี้
        s.execute(delete(AuthSession).where(AuthSession.user_id == user.id, AuthSession.expires_at < now()))
    return {"ok": True, "token": token, **out}


@router.post("/api/auth/switch")
def switch_account(payload: SwitchPayload, request: Request, response: Response):
    """สลับบัญชี: ส่ง token ของบัญชีปลายทางมาใน Authorization -> ตั้ง cookie ให้ตรงกับบัญชีนั้น
    team_id = ทีมล่าสุดของบัญชีนั้น (ถ้าไม่มีสิทธิ์แล้วจะใช้ทีมแรกที่มีสิทธิ์ / ไม่มีทีม = null)"""
    tok = auth.bearer(request.headers.get("authorization"))
    info = auth.resolve(tok, str(payload.team_id) if payload.team_id else None)
    if not info:
        _bad("บัญชีนี้หมดเวลาเข้าสู่ระบบแล้ว กรุณาเข้าสู่ระบบอีกครั้ง", 401)
    auth.set_login_cookies(response, tok, info["team_id"])
    with db.session_scope() as s:
        return {"ok": True, **_me_payload(s, info["id"], info["team_id"])}


@router.post("/api/auth/session-token")
def session_token(request: Request):
    """ผู้ที่เข้าระบบไว้ก่อนอัปเดต (มีแต่ cookie): คืน token ของ session นี้ให้หน้าเว็บเก็บใน savedAccounts"""
    tok = request.cookies.get(auth.SESSION_COOKIE)
    info = auth.resolve(tok, None)
    if not info:
        _bad("ยังไม่ได้เข้าสู่ระบบ", 401)
    return {"token": tok, "user_id": info["id"]}


@router.post("/api/auth/logout")
def logout(request: Request, response: Response):
    """ออกจากระบบเฉพาะบัญชีของ token นี้ (บัญชีอื่นที่เข้าสู่ระบบค้างไว้ในเครื่องยังใช้ได้)"""
    tok = auth.request_token(request)
    if tok:
        with db.session_scope() as s:
            s.execute(delete(AuthSession).where(AuthSession.token_hash == auth.sha(tok)))
    if tok == request.cookies.get(auth.SESSION_COOKIE):
        auth.clear_login_cookies(response)
    return {"ok": True}


@router.get("/api/auth/me")
def me(request: Request):
    ck_tok, ck_team = request.cookies.get(auth.SESSION_COOKIE), request.cookies.get(auth.TEAM_COOKIE)
    tok = auth.request_token(request)
    info = auth.resolve(tok, request.headers.get("x-team-id") or ck_team)
    if not info:
        _bad("ยังไม่ได้เข้าสู่ระบบ", 401)
    with db.session_scope() as s:
        out = _me_payload(s, info["id"], info["team_id"])
    # cookie (ใช้กับ WebSocket / การเปิดหน้า) เป็นบัญชีและทีมเดียวกับที่หน้านี้ใช้อยู่หรือไม่
    out["cookie_synced"] = ck_tok == tok and (ck_team or "") == str(info["team_id"] or "")
    return out


@router.post("/api/auth/forgot")
def forgot(payload: ForgotPayload, request: Request):
    """ตอบเหมือนกันเสมอ (ไม่บอกว่าอีเมลมีบัญชีหรือไม่)"""
    email = (payload.email or "").strip().lower()
    key = f"forgot|{_ip(request)}"
    if _too_many(key):
        _bad("ขอรีเซ็ตรหัสผ่านบ่อยเกินไป กรุณารอสักครู่", 429)
    _fail(key)
    with db.session_scope() as s:
        user = s.execute(select(User).where(User.email == email)).scalar_one_or_none()
        if user and user.is_active:
            token = secrets.token_urlsafe(32)
            s.add(PasswordReset(token_hash=auth.sha(token), user_id=user.id,
                                expires_at=now() + timedelta(minutes=RESET_MINUTES)))
            base = os.environ.get("APP_BASE_URL", "").rstrip("/") or str(request.base_url).rstrip("/")
            link = f"{base}/login.html?reset={token}"
            auth.send_email(user.email, "รีเซ็ตรหัสผ่าน — SSVEP-BCI Studio",
                            f"สวัสดี {user.username}\n\nมีการขอรีเซ็ตรหัสผ่านสำหรับบัญชีนี้ "
                            f"เปิดลิงก์ด้านล่างภายใน {RESET_MINUTES} นาทีเพื่อตั้งรหัสผ่านใหม่:\n\n{link}\n\n"
                            "ถ้าคุณไม่ได้ขอ ไม่ต้องทำอะไร รหัสผ่านเดิมยังใช้ได้ตามปกติ")
    return {"ok": True, "smtp_configured": auth.smtp_configured(),
            "message": "ถ้าอีเมลนี้มีบัญชีอยู่ ระบบได้ส่งลิงก์รีเซ็ตรหัสผ่านไปแล้ว"}


@router.post("/api/auth/reset")
def reset(payload: ResetPayload):
    try:
        auth.validate_password(payload.password)
    except ValueError as e:
        _bad(str(e))
    with db.session_scope() as s:
        pr = s.execute(select(PasswordReset).where(PasswordReset.token_hash == auth.sha(payload.token or ""))
                       ).scalar_one_or_none()
        if not pr or pr.used_at or pr.expires_at < now():
            _bad("ลิงก์รีเซ็ตรหัสผ่านไม่ถูกต้องหรือหมดอายุแล้ว — ขอใหม่ได้ที่หน้าเข้าสู่ระบบ")
        user = s.get(User, pr.user_id)
        user.password_hash = auth.hash_password(payload.password)
        pr.used_at = now()
        s.execute(delete(AuthSession).where(AuthSession.user_id == user.id))   # ออกจากระบบทุกเครื่อง
    return {"ok": True}


# ---------------------------------------------------------------- บัญชีของฉัน
@router.put("/api/account/username")
def set_username(payload: UsernamePayload):
    u = _me()
    name = (payload.username or "").strip()[:100]
    if not name:
        _bad("กรุณากรอกชื่อผู้ใช้")
    with db.session_scope() as s:
        s.get(User, u["id"]).username = name
        return _me_payload(s, u["id"], current_team.get())


@router.put("/api/account/password")
def set_password(payload: PasswordPayload):
    u = _me()
    try:
        auth.validate_password(payload.new_password)
    except ValueError as e:
        _bad(str(e))
    with db.session_scope() as s:
        user = s.get(User, u["id"])
        if not auth.check_password(payload.current_password or "", user.password_hash):
            _bad("รหัสผ่านปัจจุบันไม่ถูกต้อง", 403)
        user.password_hash = auth.hash_password(payload.new_password)
        # ออกจากระบบเครื่องอื่นทั้งหมด (คงเครื่องนี้ไว้)
        s.execute(delete(AuthSession).where(AuthSession.user_id == user.id, AuthSession.id != u["session_id"]))
    return {"ok": True}


@router.delete("/api/account")
def delete_account(request: Request, response: Response):
    """ลบบัญชีแบบ Soft Delete (is_active = 0) — ถ้ายังเป็นเจ้าของทีมที่มีสมาชิกอื่น ต้องโอนสิทธิ์หรือลบทีมก่อน"""
    u = _me()
    with db.session_scope() as s:
        owned = list(s.execute(select(Team).where(Team.owner_id == u["id"], Team.deleted_at.is_(None))).scalars())
        busy = [t.name for t in owned if any(m.user_id != u["id"] for m in _active_members(s, t.id))]
        if busy:
            _bad("ยังลบบัญชีไม่ได้ เพราะคุณเป็นเจ้าของทีมที่มีสมาชิกอื่นอยู่: " + ", ".join(busy)
                 + " — กรุณาโอนสิทธิ์ความเป็นเจ้าของให้สมาชิกอื่น หรือลบทีมก่อน", 409)
        for t in owned:   # ทีมที่มีแต่ตัวเอง
            _soft_delete_team(s, t)
        user = s.get(User, u["id"])
        user.is_active = False
        # คืนอีเมลให้สมัครใหม่ได้ (คอลัมน์ email ห้ามซ้ำ) — อีเมลเดิมยังอ่านได้หลังเครื่องหมาย ":" ตัวที่สอง
        user.email = f"deleted:{user.id}:{user.email}"[:190]
        s.execute(delete(AuthSession).where(AuthSession.user_id == user.id))
        for pr in s.execute(select(PasswordReset).where(PasswordReset.user_id == user.id,
                                                        PasswordReset.used_at.is_(None))).scalars():
            pr.used_at = now()
    if auth.request_token(request) == request.cookies.get(auth.SESSION_COOKIE):
        auth.clear_login_cookies(response)
    return {"ok": True}


# ---------------------------------------------------------------- ทีม
@router.get("/api/teams")
def teams_list():
    u = _me()
    with db.session_scope() as s:
        return _me_payload(s, u["id"], current_team.get())


@router.post("/api/teams")
def teams_create(payload: TeamCreatePayload, response: Response):
    u = _me()
    name = (payload.name or "").strip()[:150]
    if not name:
        _bad("กรุณากรอกชื่อทีม")
    with db.session_scope() as s:
        t = _new_team(s, name, u["id"])
        done, skipped = _invite_emails(s, t, payload.emails or [], u["id"])
        response.headers.append("set-cookie", auth.cookie_header(auth.TEAM_COOKIE, str(t.id),
                                                                 auth.SESSION_DAYS * 86400, False))
        return {**_me_payload(s, u["id"], t.id), "invited": done, "skipped": skipped}


@router.post("/api/teams/{team_id}/select")
def teams_select(team_id: int, response: Response):
    u = _me()
    with db.session_scope() as s:
        _require_member(s, team_id, u["id"])
        response.headers.append("set-cookie", auth.cookie_header(auth.TEAM_COOKIE, str(team_id),
                                                                 auth.SESSION_DAYS * 86400, False))
        return _me_payload(s, u["id"], team_id)


@router.put("/api/teams/{team_id}")
def teams_rename(team_id: int, payload: TeamPayload):
    u = _me()
    name = (payload.name or "").strip()[:150]
    if not name:
        _bad("กรุณากรอกชื่อทีม")
    with db.session_scope() as s:
        _require_manager(s, team_id, u["id"]).name = name
        return _me_payload(s, u["id"], current_team.get())


@router.put("/api/teams/{team_id}/settings")
def team_settings(team_id: int, payload: TeamSettingsPayload):
    """เจ้าของเลือกว่าจะอนุญาตให้สมาชิกทั่วไปจัดการทีมหรือไม่"""
    u = _me()
    with db.session_scope() as s:
        _require_owner(s, team_id, u["id"]).allow_member_manage = payload.allow_member_manage
        return _me_payload(s, u["id"], current_team.get())


@router.post("/api/teams/{team_id}/transfer")
def team_transfer(team_id: int, payload: TransferPayload):
    """โอนสิทธิ์ความเป็นเจ้าของทีมให้สมาชิกอื่น (เจ้าของเดิมเป็นสมาชิกทั่วไป)"""
    u = _me()
    with db.session_scope() as s:
        team = _require_owner(s, team_id, u["id"])
        if payload.user_id == u["id"]:
            _bad("คุณเป็นเจ้าของทีมนี้อยู่แล้ว")
        ms = {m.user_id: m for m in _active_members(s, team_id)}
        if payload.user_id not in ms:
            _bad("ไม่พบสมาชิกคนนี้ในทีม", 404)
        team.owner_id = payload.user_id
        ms[payload.user_id].role, ms[u["id"]].role = "owner", "member"
        s.flush()
        return _me_payload(s, u["id"], current_team.get())


@router.delete("/api/teams/{team_id}")
def team_delete(team_id: int, response: Response):
    """ลบทีมแบบ Soft Delete (เจ้าของเท่านั้น) — ข้อมูลอาสาสมัครและไฟล์ของทีมไม่ถูกลบ"""
    u = _me()
    with db.session_scope() as s:
        _soft_delete_team(s, _require_owner(s, team_id, u["id"]))
        s.flush()
        out = _me_payload(s, u["id"], current_team.get())
        cur = out["current_team_id"]
        response.headers.append("set-cookie", auth.cookie_header(
            auth.TEAM_COOKIE, str(cur or ""), auth.SESSION_DAYS * 86400 if cur else 0, False))
        return out


@router.get("/api/teams/{team_id}/members")
def team_members(team_id: int):
    u = _me()
    with db.session_scope() as s:
        team = _require_member(s, team_id, u["id"])
        members = []
        for m in _active_members(s, team_id):
            members.append({"user_id": m.user_id, "email": m.user.email, "username": m.user.username,
                            "is_owner": m.user_id == team.owner_id, "is_me": m.user_id == u["id"],
                            "joined_at": m.created_at.isoformat() + "Z"})
        invs = []
        for inv in s.execute(select(Invitation).where(Invitation.team_id == team_id, Invitation.status == "pending")
                             .order_by(Invitation.id)).scalars():
            by = s.get(User, inv.invited_by)
            invs.append({"id": inv.id, "email": inv.email, "invited_by": by.username if by else "",
                         "created_at": inv.created_at.isoformat() + "Z"})
        return {"team": {"id": team.id, "name": team.name, "owner_id": team.owner_id,
                         "allow_member_manage": bool(team.allow_member_manage),
                         "can_manage": _can_manage(team, u["id"])},
                "members": members, "pending_invitations": invs}


@router.post("/api/teams/{team_id}/invitations")
def team_invite(team_id: int, payload: InvitePayload):
    u = _me()
    with db.session_scope() as s:
        team = _require_manager(s, team_id, u["id"])
        done, skipped = _invite_emails(s, team, payload.emails or [], u["id"])
    return {"invited": done, "skipped": skipped}


@router.delete("/api/teams/{team_id}/invitations/{inv_id}")
def team_cancel_invite(team_id: int, inv_id: int):
    u = _me()
    with db.session_scope() as s:
        _require_manager(s, team_id, u["id"])
        inv = s.get(Invitation, inv_id)
        if not inv or inv.team_id != team_id or inv.status != "pending":
            _bad("ไม่พบคำเชิญที่รอตอบรับ", 404)
        inv.status, inv.responded_at = "cancelled", now()
    return {"ok": True}


@router.delete("/api/teams/{team_id}/members/{user_id}")
def team_remove_member(team_id: int, user_id: int):
    u = _me()
    with db.session_scope() as s:
        team = _require_member(s, team_id, u["id"])
        if user_id == team.owner_id:
            _bad("เจ้าของทีมออกจากทีมเองไม่ได้ — โอนสิทธิ์ให้สมาชิกอื่นหรือลบทีมแทน" if user_id == u["id"]
                 else "ลบเจ้าของทีมออกจากทีมไม่ได้", 403)
        if user_id != u["id"]:   # ออกจากทีมเองทำได้เสมอ / ลบคนอื่นต้องมีสิทธิ์จัดการ
            _require_manager(s, team_id, u["id"])
        m = s.execute(select(Membership).where(Membership.team_id == team_id, Membership.user_id == user_id)
                      ).scalar_one_or_none()
        if not m:
            _bad("ไม่พบสมาชิกคนนี้ในทีม", 404)
        s.delete(m)
    return {"ok": True, "left": user_id == u["id"]}


# ---------------------------------------------------------------- คำเชิญของฉัน
@router.post("/api/invitations/{inv_id}/accept")
def invitation_accept(inv_id: int, response: Response):
    u = _me()
    with db.session_scope() as s:
        inv = s.get(Invitation, inv_id)
        if not inv or inv.status != "pending" or inv.email != u["email"]:
            _bad("ไม่พบคำเชิญ หรือคำเชิญถูกยกเลิกแล้ว", 404)
        team = s.get(Team, inv.team_id)
        if not team or team.deleted_at:
            _bad("ทีมนี้ถูกลบไปแล้ว", 404)
        if not auth.is_member(s, inv.team_id, u["id"]):
            s.add(Membership(team_id=inv.team_id, user_id=u["id"], role="member", added_by=inv.invited_by))
        inv.status, inv.responded_at = "accepted", now()
        s.flush()
        response.headers.append("set-cookie", auth.cookie_header(auth.TEAM_COOKIE, str(inv.team_id),
                                                                 auth.SESSION_DAYS * 86400, False))
        return _me_payload(s, u["id"], inv.team_id)


@router.post("/api/invitations/{inv_id}/decline")
def invitation_decline(inv_id: int):
    u = _me()
    with db.session_scope() as s:
        inv = s.get(Invitation, inv_id)
        if not inv or inv.status != "pending" or inv.email != u["email"]:
            _bad("ไม่พบคำเชิญ", 404)
        inv.status, inv.responded_at = "declined", now()
        return _me_payload(s, u["id"], current_team.get())
