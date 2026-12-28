"""
routes/participants.py
REST API ของแท็บ 04 "ข้อมูลอาสาสมัคร" + การบันทึกสัญญาณ + ตรวจรหัสซ้ำ

  POST   /api/participants/register          บันทึกลงทะเบียน (เรียกจากหน้าลงทะเบียน)
  GET    /api/participants                   รายชื่อ + สรุปทุกคน
  GET    /api/participants/zip-all           ดาวน์โหลดข้อมูลทุกคน (.zip)
  GET    /api/participants/{pid}             สรุป + รายการไฟล์ของคนเดียว
  PUT    /api/participants/{pid}             แก้ข้อมูลลงทะเบียน (แก้รหัสไม่ได้)
  GET    /api/participants/{pid}/file?id=    ดาวน์โหลดทีละไฟล์
  POST   /api/participants/{pid}/zip         ดาวน์โหลด .zip (ทั้งหมด หรือ file_ids ที่เลือก)
  POST   /api/participants/{pid}/trash       ย้ายไปถังขยะ (ทั้งคน หรือ file_ids)
  GET    /api/shared-files                   ไฟล์รวมทุกคน (Calibrate_Stim.xlsx, eye_calibration.csv)
  GET    /api/shared-files/{name}
  GET    /api/trash                          รายการในถังขยะ
  POST   /api/trash/{trash_id}/restore       กู้คืน
  DELETE /api/trash/{trash_id}               ลบถาวรรายการเดียว
  DELETE /api/trash                          ล้างถังขยะทั้งหมด
  GET    /api/recording/status               สถานะการบันทึกสัญญาณต่อเนื่อง
  GET    /api/subjects/registered            รหัสที่มีข้อมูลแล้ว (เตือนรหัสซ้ำ)
"""
import traceback
from datetime import datetime
from typing import Any, List, Optional
from urllib.parse import quote

from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel

router = APIRouter()
_ctx = {"data": None, "recorder": None, "calibration_store": None}


def init(participant_data, session_recorder, calibration_store) -> APIRouter:
    _ctx.update(data=participant_data, recorder=session_recorder, calibration_store=calibration_store)
    return router


def _data():
    return _ctx["data"]


def _dump(m):
    return m.model_dump(exclude_unset=True) if hasattr(m, "model_dump") else m.dict(exclude_unset=True)


def _attachment(name: str) -> dict:
    return {"Content-Disposition": f"attachment; filename*=UTF-8''{quote(name)}", "Cache-Control": "no-store"}


# ---------------------------------------------------------------- payloads
class RegisterPayload(BaseModel):
    participant_id: str
    age: Optional[Any] = None
    gender: Optional[str] = None
    receive_feedback: Optional[bool] = None
    calibrate_first: Optional[bool] = None


class RegistrationEditPayload(BaseModel):
    age: Optional[Any] = None
    gender: Optional[str] = None
    receive_feedback: Optional[bool] = None
    calibrate_first: Optional[bool] = None


class TrashPayload(BaseModel):
    file_ids: Optional[List[str]] = None
    whole: bool = False


class ZipPayload(BaseModel):
    file_ids: Optional[List[str]] = None


# ---------------------------------------------------------------- participants
@router.post("/api/participants/register")
def participants_register(payload: RegisterPayload):
    try:
        data = _dump(payload)
        out = _data().register(data)
        from services import db_sync
        db_sync.upsert_participant(payload.participant_id, data)   # เก็บลง MySQL คู่กับไฟล์
        return out
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.get("/api/participants")
def participants_list():
    from services.participant_data import TRASH_DAYS
    return {"participants": _data().list_summaries(), "shared_files": _data().shared_files(),
            "trash_count": len(_data().list_trash()), "trash_days": TRASH_DAYS}


@router.get("/api/participants/zip-all")
def participants_zip_all():
    data = _data().build_zip_all()
    return Response(content=data, media_type="application/zip",
                    headers=_attachment(f"SSVEP_all_participants_{datetime.now().strftime('%Y%m%d_%H%M%S')}.zip"))


@router.get("/api/participants/{pid}")
def participants_detail(pid: str):
    if pid not in _data().all_ids():
        raise HTTPException(status_code=404, detail="ไม่พบอาสาสมัคร")
    return {"summary": _data().summary(pid), "files": _data().files_for(pid)}


@router.put("/api/participants/{pid}")
def participants_edit(pid: str, payload: RegistrationEditPayload):
    data = _dump(payload)
    out = _data().update_registration(pid, data)
    from services import db_sync
    db_sync.upsert_participant(pid, data)
    return out


@router.get("/api/participants/{pid}/file")
def participants_file(pid: str, id: str):
    from services.participant_data import PERCLOS_VIRTUAL_ID
    if id == PERCLOS_VIRTUAL_ID:
        return Response(content=_data().eye_rows_csv(pid), media_type="text/csv",
                        headers=_attachment(f"{pid}_eye_calibration.csv"))
    if id not in {f["id"] for f in _data().files_for(pid)}:
        raise HTTPException(status_code=404, detail="ไม่พบไฟล์")
    path = _data().resolve_file(id)
    return FileResponse(str(path), filename=path.name)


@router.post("/api/participants/{pid}/zip")
def participants_zip(pid: str, payload: ZipPayload):
    data = _data().build_zip(pid, payload.file_ids or None)
    name = f"{pid}_{'selected' if payload.file_ids else 'all'}_{datetime.now().strftime('%Y%m%d_%H%M%S')}.zip"
    return Response(content=data, media_type="application/zip", headers=_attachment(name))


@router.post("/api/participants/{pid}/trash")
def participants_trash(pid: str, payload: TrashPayload):
    try:
        out = _data().trash(pid, payload.file_ids, payload.whole)
        if payload.whole:
            from services import db_sync
            db_sync.mark_participant_deleted(pid, True)
        return out
    except (ValueError, RuntimeError) as e:
        raise HTTPException(status_code=400, detail=str(e))


# ---------------------------------------------------------------- shared files
@router.get("/api/shared-files")
def shared_files():
    return {"files": _data().shared_files()}


@router.get("/api/shared-files/{name}")
def shared_file(name: str):
    if name == "Calibrate_Stim.xlsx" and _ctx["calibration_store"] is not None:
        # สร้างจากข้อมูลล่าสุดเสมอ (ไม่ต้องรอไฟล์บนดิสก์อัปเดต)
        data = _ctx["calibration_store"].build_workbook_bytes()
        return Response(content=data, headers=_attachment(name),
                        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
    try:
        path = _data().shared_file_path(name)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="ไม่พบไฟล์")
    return FileResponse(str(path), filename=path.name)


# ---------------------------------------------------------------- trash
@router.get("/api/trash")
def trash_list():
    from services.participant_data import TRASH_DAYS
    return {"items": _data().list_trash(), "trash_days": TRASH_DAYS}


@router.post("/api/trash/{trash_id}/restore")
def trash_restore(trash_id: str):
    try:
        manifest = {}
        try:
            import json
            mf = _data().trash_dir / trash_id / "manifest.json"
            manifest = json.loads(mf.read_text("utf-8")) if mf.exists() else {}
        except Exception:
            pass
        out = _data().restore(trash_id)
        pid = manifest.get("participant_id")
        if pid and manifest.get("scope") == "participant":
            from services import db_sync
            db_sync.mark_participant_deleted(pid, False)
        return out
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="ไม่พบรายการในถังขยะ")


@router.delete("/api/trash/{trash_id}")
def trash_delete(trash_id: str):
    try:
        return {"deleted": _data().delete_forever(trash_id)}
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="ไม่พบรายการในถังขยะ")


@router.delete("/api/trash")
def trash_empty():
    return {"deleted": _data().delete_forever(None)}


# ---------------------------------------------------------------- recording / registration check
@router.get("/api/recording/status")
def recording_status():
    return _ctx["recorder"].status()


@router.get("/api/subjects/registered")
def subjects_registered():
    """รหัสที่มีข้อมูลอยู่แล้ว (ทุกแหล่ง) — หน้าลงทะเบียนใช้เตือนรหัสซ้ำ"""
    out = []
    store = _ctx["calibration_store"]
    for pid in _data().all_ids():
        try:
            cats = sorted({f["category"] for f in _data().files_for(pid)})
            c = store.get_participant(pid) if store is not None else None
            done = sum(1 for t in (c or {}).get("trials", []) if (t.get("attempts") or 0) > 0)
            sources = (["calibration"] if c else []) + (["session"] if "report" in cats else []) + \
                      [x for x in cats if x not in ("calibration_stim", "report")]
            out.append({"id": pid, "sources": sources, "calib_trials": done})
        except Exception:
            traceback.print_exc()
    return {"subjects": out}
