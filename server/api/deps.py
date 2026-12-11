from collections.abc import AsyncGenerator
from typing import Annotated

from fastapi import Depends, Header, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

import core.lifespan
from database.repository import AttendanceRepository
from database.session import AsyncSessionLocal


async def get_db() -> AsyncGenerator[AsyncSession, None]:
    async with AsyncSessionLocal() as session:
        try:
            yield session
        finally:
            await session.close()


def normalize_organization_id(value: str | None) -> str | None:
    if value is None:
        return None
    normalized = value.strip()
    return normalized or None


async def get_organization_id(
    x_facenox_organization: Annotated[
        str | None, Header(alias="X-Facenox-Organization")
    ] = None,
) -> str | None:
    return normalize_organization_id(x_facenox_organization)


def get_face_detector():
    if not core.lifespan.face_detector:
        raise HTTPException(status_code=500, detail="Face detector not initialized")
    return core.lifespan.face_detector


def get_liveness_detector():
    if not core.lifespan.liveness_detector:
        raise HTTPException(status_code=500, detail="Liveness detector not initialized")
    return core.lifespan.liveness_detector


def get_face_recognizer():
    if not core.lifespan.face_recognizer:
        raise HTTPException(status_code=500, detail="Face recognizer not initialized")
    return core.lifespan.face_recognizer


async def get_repository(
    session: Annotated[AsyncSession, Depends(get_db)],
    organization_id: Annotated[str | None, Depends(get_organization_id)],
) -> AttendanceRepository:
    return AttendanceRepository(session, organization_id=organization_id)
