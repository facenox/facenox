import numpy as np
import pytest
from fastapi import HTTPException
from sqlalchemy import select

from core.cipher import decrypt_local_data, encrypt_local_data
from database.models import AttendanceGroup, AttendanceMember, AttendanceSettings, Face


@pytest.mark.parametrize("existing", [False, True])
@pytest.mark.parametrize("end_time,checkout_delay", [("17:00", 45), (None, 0)])
async def test_backup_preserves_group_schedule_and_rule_fields(
    async_session_factory,
    monkeypatch,
    tmp_path,
    existing,
    end_time,
    checkout_delay,
):
    from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

    import core.lifespan
    from api.routes.backup import BackupImportRequest, export_backup, import_backup
    from database.models import Base
    from database.repository import AttendanceRepository

    monkeypatch.setattr(core.lifespan, "face_recognizer", None)
    async with async_session_factory() as source_session:
        source = AttendanceRepository(source_session)
        await source.create_group(
            {
                "id": "g",
                "name": "Work",
                "settings": {
                    "attendance_mode": "work_hours",
                    "class_start_time": "08:00",
                    "class_end_time": end_time,
                    "min_checkout_delay_minutes": checkout_delay,
                    "scan_behavior": "entry_only",
                },
            }
        )
        await source_session.commit()
        backup = await export_backup(password=None, repo=source)
        assert backup.attendance.groups[0].settings.class_end_time == end_time
        assert (
            backup.attendance.groups[0].settings.min_checkout_delay_minutes
            == checkout_delay
        )
        assert backup.attendance.group_rules

    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'restored.db'}")
    try:
        async with engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        factory = async_sessionmaker(engine, expire_on_commit=False)
        async with factory() as session:
            target = AttendanceRepository(session)
            if existing:
                await target.create_group(
                    {
                        "id": "g",
                        "name": "Existing",
                        "settings": {
                            "class_end_time": "22:00",
                            "min_checkout_delay_minutes": 90,
                        },
                    }
                )
                await session.commit()
            payload = BackupImportRequest.model_validate(
                {
                    "version": backup.version,
                    "exported_at": backup.exported_at,
                    "attendance": {
                        "data": backup.attendance.model_dump(),
                        "overwrite_existing": True,
                    },
                    "biometrics": [],
                }
            )
            result = await import_backup(payload=payload, repo=target)
            assert result.success

        async with factory() as session:
            target = AttendanceRepository(session)
            restored = await target.get_group("g")
            expected = backup.attendance.groups[0].settings.model_dump()
            for field in (
                "attendance_mode",
                "class_start_time",
                "class_end_time",
                "min_checkout_delay_minutes",
                "scan_behavior",
            ):
                assert restored.settings[field] == expected[field]
            rules = {rule.id: rule for rule in await target.get_group_rules("g")}
            for rule in backup.attendance.group_rules:
                assert rules[rule.id].class_end_time == rule.class_end_time
                assert (
                    rules[rule.id].min_checkout_delay_minutes
                    == rule.min_checkout_delay_minutes
                )
                assert rules[rule.id].scan_behavior == rule.scan_behavior
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_backup_export_and_import_biometrics_roundtrip(
    async_session_factory, monkeypatch
):
    import core.lifespan

    dummy_embedding = np.ones(512, dtype=np.float32)

    class MockRecognizer:
        async def export_embeddings(self, org_id):
            return {"person_test_1": dummy_embedding}

        async def refresh_cache(self, org_id):
            pass

        async def get_all_persons(self, org_id=None):
            return ["person_test_1"]

    monkeypatch.setattr(core.lifespan, "face_recognizer", MockRecognizer())

    async with async_session_factory() as session:
        from api.routes.backup import BackupImportRequest, export_backup, import_backup
        from database.repository import AttendanceRepository

        # Seed data
        session.add(AttendanceSettings(late_threshold_minutes=15))
        session.add(AttendanceGroup(id="grp_test_1", name="Grade 10", is_active=True))
        session.add(
            AttendanceMember(
                id="mem_test_1",
                person_id="person_test_1",
                group_id="grp_test_1",
                name="John Doe",
                is_active=True,
                is_deleted=False,
            )
        )
        encrypted_embedding = encrypt_local_data(dummy_embedding.tobytes())
        session.add(
            Face(
                id="face_test_1",
                person_id="person_test_1",
                embedding=encrypted_embedding,
                embedding_dimension=512,
                is_deleted=False,
            )
        )
        await session.commit()

        repo = AttendanceRepository(session, organization_id=None)

        # 1. Export without password (standard Electron loopback call)
        export_resp = await export_backup(password=None, repo=repo)

        assert export_resp.version == 1
        assert len(export_resp.attendance.groups) == 1
        assert len(export_resp.attendance.members) == 1
        assert len(export_resp.biometrics) == 1
        assert export_resp.biometrics[0].person_id == "person_test_1"
        assert "[REDACTED" not in export_resp.biometrics[0].embedding_b64

        # 2. Clear face and member tables (simulate restoring to new environment)
        from database.models import Base

        await session.execute(Base.metadata.tables["faces"].delete())
        await session.execute(Base.metadata.tables["attendance_members"].delete())
        await session.execute(Base.metadata.tables["attendance_groups"].delete())
        await session.commit()

        # 3. Import payload (simulating Electron sending decrypted payload)
        electron_payload = {
            "version": export_resp.version,
            "exported_at": export_resp.exported_at,
            "attendance": {
                "data": export_resp.attendance.model_dump(),
                "overwrite_existing": True,
            },
            "biometrics": [b.model_dump() for b in export_resp.biometrics],
        }
        import_req = BackupImportRequest.model_validate(electron_payload)
        import_resp = await import_backup(payload=import_req, repo=repo)

        assert "1 biometric profiles restored" in import_resp.message
        assert "0 items skipped" in import_resp.message

        # 4. Verify FaceModel restored in SQLite
        restored_faces = (await session.execute(select(Face))).scalars().all()
        assert len(restored_faces) == 1
        assert restored_faces[0].person_id == "person_test_1"
        assert not restored_faces[0].is_deleted

        decrypted_raw = decrypt_local_data(restored_faces[0].embedding)
        restored_array = np.frombuffer(decrypted_raw, dtype=np.float32)
        assert np.allclose(restored_array, dummy_embedding)


@pytest.mark.asyncio
async def test_backup_export_fails_when_any_biometric_cannot_be_decrypted(
    async_session_factory,
):
    async with async_session_factory() as session:
        from api.routes.backup import export_backup
        from database.repository import AttendanceRepository

        session.add(AttendanceSettings(late_threshold_minutes=15))
        session.add(AttendanceGroup(id="grp_test_1", name="Grade 10", is_active=True))
        session.add(
            AttendanceMember(
                id="mem_test_1",
                person_id="person_test_1",
                group_id="grp_test_1",
                name="John Doe",
                is_active=True,
                is_deleted=False,
            )
        )
        session.add(
            Face(
                id="face_test_1",
                person_id="person_test_1",
                embedding=b"not-an-encrypted-embedding",
                embedding_dimension=512,
                is_deleted=False,
            )
        )
        await session.commit()

        repo = AttendanceRepository(session, organization_id=None)
        with pytest.raises(HTTPException) as error:
            await export_backup(password=None, repo=repo)

        assert error.value.status_code == 500
        assert "Backup export failed" in error.value.detail


def test_backup_biometric_schema_rejects_nonrecognizer_dimensions():
    import base64

    from pydantic import ValidationError

    from api.routes.backup import BiometricEntry

    embedding = np.zeros(256, dtype=np.float32)
    with pytest.raises(ValidationError, match="Biometric dimension must be 512"):
        BiometricEntry(
            person_id="person_test_1",
            embedding_b64=base64.b64encode(embedding.tobytes()).decode("ascii"),
            embedding_dim=256,
        )


@pytest.mark.asyncio
async def test_sqlite_runtime_connection_enforces_foreign_keys(tmp_path):
    from sqlalchemy import event, text
    from sqlalchemy.exc import IntegrityError
    from sqlalchemy.ext.asyncio import create_async_engine

    from database.session import set_sqlite_pragma

    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'foreign-keys.db'}")
    event.listen(engine.sync_engine, "connect", set_sqlite_pragma)
    try:
        async with engine.begin() as connection:
            assert await connection.scalar(text("PRAGMA foreign_keys")) == 1
            await connection.exec_driver_sql(
                "CREATE TABLE parent (id INTEGER PRIMARY KEY)"
            )
            await connection.exec_driver_sql(
                "CREATE TABLE child (parent_id INTEGER REFERENCES parent(id))"
            )

        with pytest.raises(IntegrityError):
            async with engine.begin() as connection:
                await connection.exec_driver_sql(
                    "INSERT INTO child (parent_id) VALUES (404)"
                )
    finally:
        await engine.dispose()
