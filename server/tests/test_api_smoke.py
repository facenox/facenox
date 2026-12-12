from datetime import datetime

from starlette.websockets import WebSocketDisconnect


def _headers(organization_id: str) -> dict[str, str]:
    return {
        "X-Facenox-Token": "smoke-token",
        "X-Facenox-Organization": organization_id,
    }


def test_org_scoped_http_flow_supports_same_person_id_across_orgs(
    test_client, set_api_token
) -> None:
    client, _session_factory = test_client
    set_api_token("smoke-token")

    org_one_headers = _headers("org-one")
    org_two_headers = _headers("org-two")

    group_one = client.post(
        "/attendance/groups",
        headers=org_one_headers,
        json={"name": "Org One Group"},
    )
    assert group_one.status_code == 200, group_one.text
    group_one_id = group_one.json()["id"]

    group_two = client.post(
        "/attendance/groups",
        headers=org_two_headers,
        json={"name": "Org Two Group"},
    )
    assert group_two.status_code == 200, group_two.text
    group_two_id = group_two.json()["id"]

    member_one = client.post(
        "/attendance/members",
        headers=org_one_headers,
        json={
            "person_id": "shared-person",
            "group_id": group_one_id,
            "name": "Alice Org One",
        },
    )
    assert member_one.status_code == 200, member_one.text

    member_two = client.post(
        "/attendance/members",
        headers=org_two_headers,
        json={
            "person_id": "shared-person",
            "group_id": group_two_id,
            "name": "Bob Org Two",
        },
    )
    assert member_two.status_code == 200, member_two.text

    fetched_one = client.get(
        "/attendance/members/shared-person", headers=org_one_headers
    )
    fetched_two = client.get(
        "/attendance/members/shared-person", headers=org_two_headers
    )
    assert fetched_one.status_code == 200, fetched_one.text
    assert fetched_two.status_code == 200, fetched_two.text
    assert fetched_one.json()["name"] == "Alice Org One"
    assert fetched_two.json()["name"] == "Bob Org Two"
    assert fetched_one.json()["group_id"] == group_one_id
    assert fetched_two.json()["group_id"] == group_two_id

    event_one = client.post(
        "/attendance/events",
        headers=org_one_headers,
        json={
            "person_id": "shared-person",
            "confidence": 0.99,
            "location": "camera-one",
        },
    )
    event_two = client.post(
        "/attendance/events",
        headers=org_two_headers,
        json={
            "person_id": "shared-person",
            "confidence": 0.97,
            "location": "camera-two",
        },
    )
    assert event_one.status_code == 200, event_one.text
    assert event_two.status_code == 200, event_two.text
    assert event_one.json()["processed"] is True
    assert event_two.json()["processed"] is True
    assert event_one.json()["group_id"] == group_one_id
    assert event_two.json()["group_id"] == group_two_id

    records_one = client.get("/attendance/records", headers=org_one_headers)
    records_two = client.get("/attendance/records", headers=org_two_headers)
    assert records_one.status_code == 200, records_one.text
    assert records_two.status_code == 200, records_two.text
    assert len(records_one.json()) == 1
    assert len(records_two.json()) == 1
    assert records_one.json()[0]["group_id"] == group_one_id
    assert records_two.json()[0]["group_id"] == group_two_id

    export_one = client.post("/attendance/export", headers=org_one_headers)
    export_two = client.post("/attendance/export", headers=org_two_headers)
    assert export_one.status_code == 200, export_one.text
    assert export_two.status_code == 200, export_two.text

    export_one_data = export_one.json()
    export_two_data = export_two.json()
    assert [group["id"] for group in export_one_data["groups"]] == [group_one_id]
    assert [group["id"] for group in export_two_data["groups"]] == [group_two_id]
    assert [member["name"] for member in export_one_data["members"]] == [
        "Alice Org One"
    ]
    assert [member["name"] for member in export_two_data["members"]] == ["Bob Org Two"]
    assert [record["location"] for record in export_one_data["records"]] == [
        "camera-one"
    ]
    assert [record["location"] for record in export_two_data["records"]] == [
        "camera-two"
    ]
    assert [session["group_id"] for session in export_one_data["sessions"]] == [
        group_one_id
    ]
    assert [session["group_id"] for session in export_two_data["sessions"]] == [
        group_two_id
    ]


def test_detect_websocket_requires_token_and_accepts_scoped_client(
    test_client, set_api_token
) -> None:
    client, _session_factory = test_client
    set_api_token("smoke-token")

    try:
        with client.websocket_connect(
            "/ws/detect/unauthorized-client?organization_id=org-ws"
        ):
            raise AssertionError("Unauthorized websocket unexpectedly connected")
    except WebSocketDisconnect as exc:
        assert exc.code == 1008

    client_id = "authorized-client"

    from utils.websocket_manager import manager

    manager.face_trackers[client_id] = object()

    with client.websocket_connect(
        f"/ws/detect/{client_id}?token=smoke-token&organization_id=org-ws"
    ) as websocket:
        connection_message = websocket.receive_json()
        assert connection_message["type"] == "connection"
        assert connection_message["client_id"] == client_id

        websocket.send_json({"type": "ping"})
        pong_message = websocket.receive_json()
        assert pong_message["type"] == "pong"
        assert pong_message["client_id"] == client_id

        websocket.send_json({"type": "disconnect"})

    assert client_id not in manager.active_connections


def test_manual_attendance_record_can_be_voided_and_recomputes_sessions(
    test_client, set_api_token
) -> None:
    client, _session_factory = test_client
    set_api_token("smoke-token")
    headers = _headers("org-void")

    group = client.post(
        "/attendance/groups",
        headers=headers,
        json={"name": "Correction Group"},
    )
    assert group.status_code == 200, group.text
    group_id = group.json()["id"]

    member = client.post(
        "/attendance/members",
        headers=headers,
        json={
            "person_id": "manual-person",
            "group_id": group_id,
            "name": "Manual Member",
        },
    )
    assert member.status_code == 200, member.text

    manual_timestamp = (
        datetime.now().astimezone().replace(hour=12, minute=0, second=0, microsecond=0)
    )
    date_str = manual_timestamp.strftime("%Y-%m-%d")

    created_record = client.post(
        "/attendance/records",
        headers=headers,
        json={
            "person_id": "manual-person",
            "timestamp": manual_timestamp.isoformat(),
            "is_manual": True,
            "created_by": "smoke-admin",
            "notes": "Manual attendance for smoke test",
        },
    )
    assert created_record.status_code == 200, created_record.text
    created_payload = created_record.json()
    assert created_payload["is_manual"] is True
    assert created_payload["is_voided"] is False
    assert created_payload["created_by"] == "smoke-admin"

    active_records = client.get("/attendance/records", headers=headers)
    assert active_records.status_code == 200, active_records.text
    assert len(active_records.json()) == 1

    sessions_before_void = client.get(
        f"/attendance/sessions?group_id={group_id}&start_date={date_str}&end_date={date_str}",
        headers=headers,
    )
    assert sessions_before_void.status_code == 200, sessions_before_void.text
    assert sessions_before_void.json()[0]["status"] == "present"

    voided_record = client.post(
        f"/attendance/records/{created_payload['id']}/void",
        headers=headers,
        json={
            "reason": "Wrong member selected",
            "voided_by": "smoke-admin",
        },
    )
    assert voided_record.status_code == 200, voided_record.text
    voided_payload = voided_record.json()
    assert voided_payload["is_voided"] is True
    assert voided_payload["voided_by"] == "smoke-admin"
    assert voided_payload["void_reason"] == "Wrong member selected"

    active_records_after_void = client.get("/attendance/records", headers=headers)
    assert active_records_after_void.status_code == 200, active_records_after_void.text
    assert active_records_after_void.json() == []

    all_records_after_void = client.get(
        "/attendance/records?include_voided=true",
        headers=headers,
    )
    assert all_records_after_void.status_code == 200, all_records_after_void.text
    assert len(all_records_after_void.json()) == 1
    assert all_records_after_void.json()[0]["is_voided"] is True

    sessions_after_void = client.get(
        f"/attendance/sessions?group_id={group_id}&start_date={date_str}&end_date={date_str}",
        headers=headers,
    )
    assert sessions_after_void.status_code == 200, sessions_after_void.text
    assert sessions_after_void.json()[0]["status"] == "absent"

    audit_log = client.get("/attendance/settings/audit-log", headers=headers)
    assert audit_log.status_code == 200, audit_log.text
    audit_csv = audit_log.text
    assert "Manual Attendance Recorded" in audit_csv
    assert "Attendance Record Voided" in audit_csv


def test_auto_attendance_record_can_be_voided(test_client, set_api_token) -> None:
    client, _session_factory = test_client
    set_api_token("smoke-token")
    headers = _headers("org-auto-void")

    group = client.post(
        "/attendance/groups",
        headers=headers,
        json={"name": "Auto Correction Group"},
    )
    assert group.status_code == 200, group.text
    group_id = group.json()["id"]

    member = client.post(
        "/attendance/members",
        headers=headers,
        json={
            "person_id": "auto-person",
            "group_id": group_id,
            "name": "Auto Member",
        },
    )
    assert member.status_code == 200, member.text

    auto_event = client.post(
        "/attendance/events",
        headers=headers,
        json={
            "person_id": "auto-person",
            "confidence": 0.98,
            "location": "camera-auto",
        },
    )
    assert auto_event.status_code == 200, auto_event.text

    active_records = client.get("/attendance/records", headers=headers)
    assert active_records.status_code == 200, active_records.text
    assert len(active_records.json()) == 1
    record_payload = active_records.json()[0]
    assert record_payload["is_manual"] is False

    voided_record = client.post(
        f"/attendance/records/{record_payload['id']}/void",
        headers=headers,
        json={
            "reason": "Recognition matched the wrong person",
            "voided_by": "smoke-admin",
        },
    )
    assert voided_record.status_code == 200, voided_record.text
    voided_payload = voided_record.json()
    assert voided_payload["is_voided"] is True
    assert voided_payload["is_manual"] is False

    active_records_after_void = client.get("/attendance/records", headers=headers)
    assert active_records_after_void.status_code == 200, active_records_after_void.text
    assert active_records_after_void.json() == []

    audit_log = client.get("/attendance/settings/audit-log", headers=headers)
    assert audit_log.status_code == 200, audit_log.text
    assert "Attendance Record Voided" in audit_log.text


def test_audit_log_csv_neutralizes_formula_injection(
    test_client, set_api_token
) -> None:
    import asyncio
    import csv
    import io

    from database.models import AuditLog

    client, session_factory = test_client
    set_api_token("smoke-token")
    headers = _headers("org-csv-safe")

    async def _seed_formula_audit() -> None:
        async with session_factory() as session:
            session.add(
                AuditLog(
                    id="audit-formula-1",
                    organization_id="org-csv-safe",
                    action="CUSTOM_EVENT",
                    target_type="member",
                    target_id="=SUM(1,2)",
                    details='=HYPERLINK("http://evil","click")',
                )
            )
            await session.commit()

    asyncio.run(_seed_formula_audit())

    audit_log = client.get("/attendance/settings/audit-log", headers=headers)
    assert audit_log.status_code == 200, audit_log.text

    rows = list(csv.reader(io.StringIO(audit_log.text)))
    assert len(rows) >= 2
    assert rows[1][3] == "'=SUM(1,2)"
    assert rows[1][4] == '\'=HYPERLINK("http://evil","click")'


def test_invalid_session_status_is_rejected_before_any_update(
    test_client, set_api_token
) -> None:
    import asyncio

    from database.models import AttendanceGroup, AttendanceMember, AttendanceSession

    client, session_factory = test_client
    set_api_token("smoke-token")
    headers = _headers("org-status-validation")

    async def seed_session() -> None:
        async with session_factory() as session:
            session.add_all(
                [
                    AttendanceGroup(
                        id="status-group",
                        organization_id="org-status-validation",
                        name="Status Group",
                    ),
                    AttendanceMember(
                        id="status-member",
                        person_id="status-person",
                        group_id="status-group",
                        organization_id="org-status-validation",
                        name="Status Member",
                    ),
                    AttendanceSession(
                        id="status-session",
                        person_id="status-person",
                        member_id="status-member",
                        group_id="status-group",
                        organization_id="org-status-validation",
                        date="2026-01-02",
                        visit_number=1,
                        check_in_time=datetime(2026, 1, 2, 8),
                        status="present",
                        is_late=False,
                    ),
                ]
            )
            await session.commit()

    asyncio.run(seed_session())

    response = client.put(
        "/attendance/sessions/status-person/2026-01-02",
        headers=headers,
        json={"status": "unexpected", "notes": "must not be committed"},
    )
    assert response.status_code == 422, response.text

    fetched = client.get(
        "/attendance/sessions/status-person/2026-01-02", headers=headers
    )
    assert fetched.status_code == 200, fetched.text
    assert fetched.json()["status"] == "present"
    assert fetched.json()["notes"] is None


def test_audit_log_csv_respects_limit_query_param(test_client, set_api_token) -> None:
    import asyncio
    import csv
    import io

    from database.models import AuditLog

    client, session_factory = test_client
    set_api_token("smoke-token")
    headers = _headers("org-audit-limit")

    async def _seed_multiple_audits() -> None:
        async with session_factory() as session:
            for idx in range(3):
                session.add(
                    AuditLog(
                        id=f"audit-limit-{idx}",
                        organization_id="org-audit-limit",
                        action="CUSTOM_EVENT",
                        target_type="member",
                        target_id=f"person-{idx}",
                        details=f"event-{idx}",
                    )
                )
            await session.commit()

    asyncio.run(_seed_multiple_audits())

    limited = client.get("/attendance/settings/audit-log?limit=2", headers=headers)
    assert limited.status_code == 200, limited.text
    rows = list(csv.reader(io.StringIO(limited.text)))
    # Header row + 2 capped entries
    assert len(rows) == 3
