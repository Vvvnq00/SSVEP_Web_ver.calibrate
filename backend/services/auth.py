"""
services/auth.py — เข้าระบบด้วยอีเมล + ทีม + แยกข้อมูลตามทีม

- รหัสผ่านเก็บเป็น bcrypt hash (ไม่เก็บรหัสจริง)
- เข้าระบบแล้วได้ cookie "ssvep_session" (HttpOnly, SameSite=Lax, Secure เมื่อ COOKIE_SECURE=1)
  ใน DB เก็บเฉพาะ sha256 ของ token
- หลายบัญชีในเครื่องเดียว: หน้าเว็บเก็บ token ของแต่ละบัญชีไว้ (savedAccounts) แล้วส่ง "Authorization: Bearer <token>"
  ของบัญชีที่ใช้อยู่มากับทุก API (มีสิทธิ์เหนือ cookie) ส่วน cookie ใช้กับการเปิดหน้าเว็บ / WebSocket
- header "X-Team-Id" = ทีมที่แท็บนั้นเปิดอยู่ (กันข้อมูลลงผิดทีมเมื่อแท็บอื่นสลับทีม/บัญชี)
- ทีมที่ใช้งานอยู่ = cookie "ssvep_team" (ตรวจว่าเป็นสมาชิกจริงทุกครั้ง; ไม่ใช่สมาชิก -> ใช้ทีมแรกของผู้ใช้)
- AuthMiddleware (ASGI) ตรวจทุก request/WebSocket:
    /api/* ที่ไม่ใช่ /api/auth/* และ /api/health -> ต้องเข้าระบบ (401)
    /, /index.html, /subject_display.html -> ยังไม่เข้าระบบ = redirect ไป /login.html
    /ws/* -> ยังไม่เข้าระบบ = ปฏิเสธการเชื่อมต่อ; ตรวจ Origin ต้องตรงกับ Host (กันเว็บอื่นแอบเชื่อม)
  แล้วตั้ง current_user / current_team (contextvars) ให้โค้ดเดิมใช้ข้อมูลของทีมนั้นผ่าน TeamProxy
"""
from __future__ import annotations

import contextvars
import hashlib
import os
import secrets
import smtplib
import threading
from datetime import timedelta
from email.message import EmailMessage
from http.cookies import SimpleCookie
from typing import Any, Callable, Dict, Optional
from urllib.parse import urlparse

import bcrypt
from sqlalchemy import select

from services import db
from services.db import AuthSession, Membership, Team, User, now

SESSION_COOKIE = "ssvep_session"
TEAM_COOKIE = "ssvep_team"
SESSION_DAYS = int(os.environ.get("SESSION_DAYS", "14"))
COOKIE_SECURE = os.environ.get("COOKIE_SECURE", "0") == "1"
PASSWORD_MIN = 8

current_user: contextvars.ContextVar[Optional[Dict[str, Any]]] = contextvars.ContextVar("current_user", default=None)
current_team: contextvars.ContextVar[Optional[int]] = contextvars.ContextVar("current_team", default=None)
# โหมดไม่ใช้ฐานข้อมูล: ไม่มีการเข้าระบบ ทุก request ใช้ "ทีม 0" = โฟลเดอร์ data_exports เดิม (main.py ตั้งค่านี้)
DEFAULT_TEAM: Optional[int] = None


# ---------------------------------------------------------------- passwords / tokens
def hash_password(pw: str) -> str:
    return bcrypt.hashpw(pw.encode("utf-8")[:72], bcrypt.gensalt(rounds=12)).decode()


def check_password(pw: str, hashed: str) -> bool:
    try:
        return bcrypt.checkpw(pw.encode("utf-8")[:72], hashed.encode())
    except Exception:
        return False


def sha(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def validate_password(pw: str) -> None:
    if len(pw or "") < PASSWORD_MIN:
        raise ValueError(f"รหัสผ่านต้องยาวอย่างน้อย {PASSWORD_MIN} ตัวอักษร")
    if len(pw.encode("utf-8")) > 72:
        raise ValueError("รหัสผ่านยาวเกินไป (สูงสุด 72 ไบต์)")


def norm_email(e: str) -> str:
    e = (e or "").strip().lower()
    if "@" not in e or "." not in e.split("@")[-1] or len(e) > 190 or " " in e:
        raise ValueError(f"อีเมลไม่ถูกต้อง: {e or '(ว่าง)'}")
    return e


def create_session(s, user_id: int, user_agent: str = "", ip: str = "") -> str:
    token = secrets.token_urlsafe(32)
    s.add(AuthSession(token_hash=sha(token), user_id=user_id, expires_at=now() + timedelta(days=SESSION_DAYS),
                      user_agent=(user_agent or "")[:255], ip=(ip or "")[:64]))
    return token


def cookie_header(name: str, value: str, max_age: int, http_only: bool = True) -> str:
    parts = [f"{name}={value}", "Path=/", f"Max-Age={max_age}", "SameSite=Lax"]
    if http_only:
        parts.append("HttpOnly")
    if COOKIE_SECURE:
        parts.append("Secure")
    return "; ".join(parts)


def set_login_cookies(response, token: str, team_id: Optional[int]) -> None:
    response.headers.append("set-cookie", cookie_header(SESSION_COOKIE, token, SESSION_DAYS * 86400))
    if team_id:
        response.headers.append("set-cookie", cookie_header(TEAM_COOKIE, str(team_id), SESSION_DAYS * 86400, False))
    else:   # บัญชีนี้ยังไม่มีทีม -> ไม่ให้ค่าทีมของบัญชีก่อนหน้าค้างอยู่
        response.headers.append("set-cookie", cookie_header(TEAM_COOKIE, "", 0, False))


def clear_login_cookies(response) -> None:
    response.headers.append("set-cookie", cookie_header(SESSION_COOKIE, "", 0))
    response.headers.append("set-cookie", cookie_header(TEAM_COOKIE, "", 0, False))


def bearer(value: Optional[str]) -> Optional[str]:
    """ค่า header Authorization -> token หรือ None"""
    v = (value or "").strip()
    return v[7:].strip() or None if v[:7].lower() == "bearer " else None


def request_token(request) -> Optional[str]:
    """token ของ request (Bearer มีสิทธิ์เหนือ cookie)"""
    return bearer(request.headers.get("authorization")) or request.cookies.get(SESSION_COOKIE)


def active_team_ids(s, user_id: int) -> list:
    """ทีมที่ผู้ใช้สังกัดอยู่ (ไม่รวมทีมที่ถูกลบ) เรียงตามลำดับที่เข้าร่วม"""
    return list(s.execute(select(Membership.team_id).join(Team, Team.id == Membership.team_id).where(
        Membership.user_id == user_id, Team.deleted_at.is_(None)).order_by(Membership.id)).scalars())


def resolve(token: Optional[str], team_cookie: Optional[str]) -> Optional[Dict[str, Any]]:
    """token -> {user..., team_id, team_ids} หรือ None"""
    if not token:
        return None
    with db.session_scope() as s:
        sess = s.execute(select(AuthSession).where(AuthSession.token_hash == sha(token))).scalar_one_or_none()
        if not sess or sess.expires_at < now():
            return None
        user = s.get(User, sess.user_id)
        if not user or not user.is_active:
            return None
        team_ids = active_team_ids(s, user.id)
        try:
            want = int(team_cookie) if team_cookie else None
        except ValueError:
            want = None
        team_id = want if want in team_ids else (team_ids[0] if team_ids else None)
        return {"id": user.id, "email": user.email, "username": user.username, "team_id": team_id,
                "team_ids": team_ids, "session_id": sess.id}


def is_member(s, team_id: int, user_id: int) -> bool:
    """เป็นสมาชิกจริง: ทีมยังไม่ถูกลบ และบัญชียังใช้งานอยู่ (is_active = 1)"""
    return s.execute(select(Membership.id).join(Team, Team.id == Membership.team_id).join(
        User, User.id == Membership.user_id).where(
        Membership.team_id == team_id, Membership.user_id == user_id,
        Team.deleted_at.is_(None), User.is_active.is_(True))).first() is not None


# ---------------------------------------------------------------- อีเมล (ลืมรหัสผ่าน)
def smtp_configured() -> bool:
    return bool(os.environ.get("SMTP_HOST"))


def send_email(to: str, subject: str, body: str) -> bool:
    """ส่งอีเมลผ่าน SMTP (ตั้งค่าใน .env) — ไม่ได้ตั้งค่า = พิมพ์ลง console แทน (ใช้ทดสอบในเครื่อง)"""
    if not smtp_configured():
        print(f"[EMAIL ไม่ได้ตั้งค่า SMTP] ถึง {to}: {subject}\n{body}")
        return False
    msg = EmailMessage()
    msg["From"] = os.environ.get("SMTP_FROM") or os.environ.get("SMTP_USER", "")
    msg["To"] = to
    msg["Subject"] = subject
    msg.set_content(body)
    host, port = os.environ["SMTP_HOST"], int(os.environ.get("SMTP_PORT", "587"))
    user, pw = os.environ.get("SMTP_USER", ""), os.environ.get("SMTP_PASSWORD", "")

    def _send():
        try:
            if os.environ.get("SMTP_SSL", "0") == "1":
                srv = smtplib.SMTP_SSL(host, port, timeout=20)
            else:
                srv = smtplib.SMTP(host, port, timeout=20)
                srv.starttls()
            if user:
                srv.login(user, pw)
            srv.send_message(msg)
            srv.quit()
        except Exception as e:
            print(f"[EMAIL] ส่งไม่สำเร็จ ถึง {to}: {e}")
    threading.Thread(target=_send, daemon=True).start()
    return True


# ---------------------------------------------------------------- ASGI middleware
PUBLIC_API = ("/api/auth/", "/api/health")
PROTECTED_PAGES = {"/", "/index.html", "/subject_display.html"}


def _cookies(scope) -> Dict[str, str]:
    raw = ""
    for k, v in scope.get("headers") or []:
        if k == b"cookie":
            raw += v.decode("latin-1") + ";"
    c = SimpleCookie()
    try:
        c.load(raw)
    except Exception:
        return {}
    return {k: m.value for k, m in c.items()}


def _header(scope, name: bytes) -> Optional[str]:
    for k, v in scope.get("headers") or []:
        if k == name:
            return v.decode("latin-1")
    return None


def _origin_ok(scope) -> bool:
    """Origin (ถ้ามี) ต้องเป็นเว็บเดียวกับ Host — กันเว็บอื่นใช้ cookie ของผู้ใช้ยิงคำสั่ง"""
    origin = _header(scope, b"origin")
    if not origin or origin == "null":
        return origin is None
    host = _header(scope, b"host") or ""
    allowed = {h.strip().lower() for h in os.environ.get("ALLOWED_ORIGINS", "").split(",") if h.strip()}
    o = urlparse(origin)
    return o.netloc.lower() == host.lower() or origin.lower().rstrip("/") in allowed


class AuthMiddleware:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        stype = scope.get("type")
        if stype not in ("http", "websocket"):
            return await self.app(scope, receive, send)
        path = scope.get("path") or "/"
        method = scope.get("method", "GET")
        is_api = path.startswith("/api/")
        is_ws = stype == "websocket"
        needs_auth = is_ws or (is_api and not path.startswith(PUBLIC_API)) or path in PROTECTED_PAGES

        if (is_ws or (is_api and method not in ("GET", "HEAD", "OPTIONS"))) and not _origin_ok(scope):
            return await self._deny(scope, send, 403, "ไม่ได้รับอนุญาตให้เข้าถึง")
        if not needs_auth:
            return await self.app(scope, receive, send)

        ck = _cookies(scope)
        import asyncio
        tok = bearer(_header(scope, b"authorization")) or ck.get(SESSION_COOKIE)
        pinned = _header(scope, b"x-team-id")   # ทีมที่แท็บนั้นเปิดอยู่
        info = await asyncio.to_thread(resolve, tok, pinned or ck.get(TEAM_COOKIE))
        if not info:
            if path in PROTECTED_PAGES:
                return await self._redirect(send, "/login.html")
            return await self._deny(scope, send, 401, "กรุณาเข้าสู่ระบบ")
        team_free = path.startswith(("/api/account", "/api/teams", "/api/invitations")) or path in ("/", "/index.html")
        if not info["team_id"] and not team_free:
            if path in PROTECTED_PAGES:
                return await self._redirect(send, "/")   # หน้าหลักแสดง Empty State "ยังไม่มีทีม"
            return await self._deny(scope, send, 403, "ยังไม่ได้อยู่ในทีมใด — สร้างทีมหรือตอบรับคำเชิญก่อน")
        if pinned and not team_free and str(info["team_id"]) != pinned.strip():
            # ถูกนำออกจากทีมที่แท็บนี้เปิดอยู่ -> ไม่บันทึกลงทีมอื่นแทนโดยไม่รู้ตัว
            return await self._deny(scope, send, 403, "คุณไม่ได้อยู่ในทีมที่เปิดอยู่แล้ว กรุณาโหลดหน้าใหม่")
        t1 = current_user.set(info)
        t2 = current_team.set(info["team_id"])
        try:
            return await self.app(scope, receive, send)
        finally:
            current_user.reset(t1)
            current_team.reset(t2)

    @staticmethod
    async def _redirect(send, location):
        await send({"type": "http.response.start", "status": 302,
                    "headers": [(b"location", location.encode()), (b"cache-control", b"no-store")]})
        await send({"type": "http.response.body", "body": b""})

    @staticmethod
    async def _deny(scope, send, status, detail):
        if scope.get("type") == "websocket":
            await send({"type": "websocket.close", "code": 4401 if status == 401 else 4403})
            return
        import json
        body = json.dumps({"detail": detail}, ensure_ascii=False).encode()
        await send({"type": "http.response.start", "status": status,
                    "headers": [(b"content-type", b"application/json; charset=utf-8")]})
        await send({"type": "http.response.body", "body": body})


# ---------------------------------------------------------------- พื้นที่ข้อมูลของแต่ละทีม
class TeamProxy:
    """ทำให้ตัวแปรเดิม (calibration_store, participant_data, ...) ชี้ไปยังข้อมูลของ "ทีมที่ใช้งานอยู่"
    ของ request นั้นโดยอัตโนมัติ — โค้ดเดิมจึงไม่ต้องแก้ทุกบรรทัด"""

    def __init__(self, getter: Callable[[int], Any], attr: str):
        object.__setattr__(self, "_getter", getter)
        object.__setattr__(self, "_attr", attr)

    def _target(self):
        tid = current_team.get()
        if tid is None:
            tid = DEFAULT_TEAM
        if tid is None:
            raise RuntimeError("ไม่มีทีมที่ใช้งานอยู่ (ต้องเข้าระบบก่อน)")
        return getattr(self._getter(tid), self._attr)

    def __getattr__(self, name):
        return getattr(self._target(), name)

    def __setattr__(self, name, value):
        setattr(self._target(), name, value)

    def __truediv__(self, other):          # รองรับ path แบบ CALIB_RAW_DIR / pid
        return self._target() / other

    def __str__(self):
        return str(self._target())

    def __fspath__(self):
        return os.fspath(self._target())
