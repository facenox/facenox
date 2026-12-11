import csv
import io
import logging
import re
from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel

from api.deps import get_repository
from api.schemas import (
    AttendanceSettingsResponse,
    AttendanceSettingsUpdate,
    AttendanceTimeHealthResponse,
)
from database.repository import AttendanceRepository
from services.time_authority_service import get_time_authority
from time_utils import refresh_local_timezone, to_storage_local
from timezone_rules import attendance_timezone_context

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/settings", tags=["settings"])


class CloudLivenessPolicyUpdate(BaseModel):
    force_liveness_detection: bool


@router.put("/cloud-liveness", response_model=AttendanceSettingsResponse)
async def apply_cloud_liveness_policy(
    policy: CloudLivenessPolicyUpdate,
    repo: AttendanceRepository = Depends(get_repository),
):
    settings = await repo.get_settings()
    changed = bool(settings.cloud_force_liveness) != policy.force_liveness_detection
    settings.cloud_force_liveness = policy.force_liveness_detection
    if settings in repo.session.new or repo.session.is_modified(
        settings, include_collections=False
    ):
        await repo.session.commit()
        await repo.session.refresh(settings)
    from services.live_stream_service import LiveStreamService

    LiveStreamService.apply_liveness_policy(
        repo.organization_id,
        settings.cloud_force_liveness,
        settings.enable_liveness_detection,
        invalidate=changed,
    )
    return settings


@router.get("", response_model=AttendanceSettingsResponse)
async def get_settings(repo: AttendanceRepository = Depends(get_repository)):
    """Get attendance settings"""
    try:
        settings = await repo.get_settings()
        await repo.session.commit()
        await repo.session.refresh(settings)
        return settings

    except Exception as e:
        logger.error(f"Error getting settings: {e}")
        raise HTTPException(status_code=500, detail=f"Internal server error: {e!s}")


@router.get("/time-health", response_model=AttendanceTimeHealthResponse)
async def get_time_health(
    verify_online: bool = False,
    repo: AttendanceRepository = Depends(get_repository),
):
    """Return backend time authority health and drift diagnostics."""
    try:
        refresh_local_timezone()
        health = await get_time_authority().get_time_health(verify_online=verify_online)
        settings = await repo.get_settings()
        return {
            **health.__dict__,
            **attendance_timezone_context(
                str(health.time_zone_name or ""),
                settings.attendance_timezone,
                health.current_time_utc,
            ),
        }
    except Exception as e:
        logger.error(f"Error getting time health: {e}")
        raise HTTPException(status_code=500, detail=f"Internal server error: {e!s}")


@router.put("", response_model=AttendanceSettingsResponse)
async def update_settings(
    updates: AttendanceSettingsUpdate,
    repo: AttendanceRepository = Depends(get_repository),
):
    """Update attendance settings"""
    try:
        settings = await repo.get_settings()
        update_data = {}
        for field, value in updates.model_dump(exclude_unset=True).items():
            if value is not None and getattr(settings, field, None) != value:
                update_data[field] = value

        if not update_data:
            settings = await repo.get_settings()
            return settings

        success = await repo.update_settings(update_data)
        if not success:
            raise HTTPException(status_code=500, detail="Failed to update settings")

        updated_settings = await repo.get_settings()

        await repo.add_audit_log(
            action="SETTINGS_UPDATED",
            target_type="system",
            target_id="settings",
            details=f"Fields updated: {', '.join(update_data.keys())}",
        )

        await repo.session.commit()
        await repo.session.refresh(updated_settings)

        from services.live_stream_service import LiveStreamService

        LiveStreamService.apply_liveness_policy(
            repo.organization_id,
            updated_settings.cloud_force_liveness,
            updated_settings.enable_liveness_detection,
        )

        return updated_settings

    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Error updating settings: {e}")
        raise HTTPException(status_code=500, detail=f"Internal server error: {e!s}")


_FORMULA_PREFIX_RE = re.compile(r"^(?:[\t\r\n]|[\s\ufeff]*[=+\-@＝＋－＠])")


def _csv_safe_cell(value: str | None) -> str:
    """Neutralize leading spreadsheet formula triggers in CSV export cells."""
    text = value or ""
    if _FORMULA_PREFIX_RE.match(text):
        return f"'{text}"
    return text


@router.get("/audit-log")
async def export_audit_log(
    start_date: str | None = None,
    end_date: str | None = None,
    format: str | None = None,
    limit: int | None = Query(default=None, ge=1, le=50000),
    repo: AttendanceRepository = Depends(get_repository),
):
    """Export audit log as CSV for compliance review."""
    try:
        start_dt = None
        if start_date:
            try:
                # Handle possible 'Z' suffix or other standard ISO strings
                clean_start = start_date.replace("Z", "+00:00")
                parsed_start = datetime.fromisoformat(clean_start)
                start_dt = to_storage_local(parsed_start)
            except ValueError:
                raise HTTPException(
                    status_code=400,
                    detail="Invalid start_date format. Must be ISO format.",
                )

        end_dt = None
        if end_date:
            try:
                clean_end = end_date.replace("Z", "+00:00")
                parsed_end = datetime.fromisoformat(clean_end)
                if (
                    parsed_end.hour == 0
                    and parsed_end.minute == 0
                    and parsed_end.second == 0
                    and parsed_end.microsecond == 0
                ):
                    parsed_end = parsed_end.replace(
                        hour=23, minute=59, second=59, microsecond=999999
                    )
                end_dt = to_storage_local(parsed_end)
            except ValueError:
                raise HTTPException(
                    status_code=400,
                    detail="Invalid end_date format. Must be ISO format.",
                )

        logs = await repo.get_audit_logs(start_date=start_dt, end_date=end_dt)
        if format == "json":
            json_limit = min(100, limit) if limit is not None else 100
            return JSONResponse(
                [
                    {
                        "timestamp": (
                            log.timestamp.isoformat() if log.timestamp else None
                        ),
                        "action": log.action,
                        "target_type": log.target_type,
                        "target_id": log.target_id,
                        "details": log.details,
                    }
                    for log in logs[:json_limit]
                ]
            )

        export_logs = logs[:limit] if limit is not None else logs
        output = io.StringIO()
        writer = csv.writer(output)
        writer.writerow(["Timestamp", "Action", "Target Type", "Target ID", "Details"])
        for log in export_logs:
            action_raw = log.action or ""
            action_clean = action_raw.replace("_", " ").title() if action_raw else ""
            if action_raw == "ATTENDANCE_HISTORY_PURGED":
                action_clean = "Attendance History Purged"

            target_type_clean = (log.target_type or "").title()

            writer.writerow(
                [
                    _csv_safe_cell(log.timestamp.isoformat() if log.timestamp else ""),
                    _csv_safe_cell(action_clean),
                    _csv_safe_cell(target_type_clean),
                    _csv_safe_cell(log.target_id),
                    _csv_safe_cell(log.details),
                ]
            )

        output.seek(0)
        return StreamingResponse(
            iter([output.getvalue()]),
            media_type="text/csv",
            headers={"Content-Disposition": "attachment; filename=audit_log.csv"},
        )
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Error exporting audit log: {e}")
        raise HTTPException(status_code=500, detail=f"Internal server error: {e!s}")
