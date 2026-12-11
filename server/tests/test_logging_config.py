import logging
import re

from config.logging_config import CompactConsoleFormatter, RedactLocalToken


def make_access_record(path: str) -> logging.LogRecord:
    return logging.LogRecord(
        name="uvicorn.access",
        level=logging.INFO,
        pathname="",
        lineno=0,
        msg='%s - "%s %s HTTP/%s" %d',
        args=("127.0.0.1:12345", "GET", path, "1.1", 200),
        exc_info=None,
    )


def test_console_access_log_is_compact():
    formatted = CompactConsoleFormatter().format(
        make_access_record("/attendance/groups?active_only=true")
    )

    assert re.fullmatch(r"\d{2}:\d{2}:\d{2} INFO GET /attendance/groups 200", formatted)


def test_console_access_log_redacts_tokens():
    record = make_access_record("/ws/detect?token=secret-value")
    RedactLocalToken().filter(record)

    formatted = CompactConsoleFormatter().format(record)

    assert "secret-value" not in formatted
    assert "[redacted]" in record.getMessage()
    assert "token" not in formatted
    assert "GET /ws/detect 200" in formatted


def test_console_access_log_masks_identifier_values():
    formatted = CompactConsoleFormatter().format(
        make_access_record(
            "/attendance/groups/01M5X2B1RG0TMNDCW0BGYQ3ZE8/stats"
            "?organization_id=1wghfzBkQGhN0Q4mDzqoe3RORhoVW7ZA"
        )
    )

    assert "01M5X2B1RG0TMNDCW0BGYQ3ZE8" not in formatted
    assert "1wghfzBkQGhN0Q4mDzqoe3RORhoVW7ZA" not in formatted
    assert "GET /attendance/groups/[id]/stats 200" in formatted


def test_console_websocket_handshake_hides_client_and_query_ids():
    record = logging.LogRecord(
        name="uvicorn.error",
        level=logging.INFO,
        pathname="",
        lineno=0,
        msg='127.0.0.1:59514 - "WebSocket %s" [accepted]',
        args=(
            "/ws/detect/client_32bbd7dd-34f7-4316-aa3a-93397f5cadd1"
            "?organization_id=1wghfzBkQGhN0Q4mDzqoe3RORhoVW7ZA&token=[redacted]",
        ),
        exc_info=None,
    )

    formatted = CompactConsoleFormatter().format(record)

    assert "127.0.0.1" not in formatted
    assert "client_32bbd7dd" not in formatted
    assert "organization_id" not in formatted
    assert "token" not in formatted
    assert "WebSocket /ws/detect/[id] [accepted]" in formatted


def test_console_masks_labeled_organization_ids_but_preserves_none():
    formatter = CompactConsoleFormatter()
    record = logging.LogRecord(
        name="services.live_stream_service",
        level=logging.INFO,
        pathname="",
        lineno=0,
        msg="Invalidated active live stream contexts for organization: "
        "1wghfzBkQGhN0Q4mDzqoe3RORhoVW7ZA (v1)",
        args=(),
        exc_info=None,
    )

    formatted = formatter.format(record)
    startup_record = logging.makeLogRecord(
        {
            "name": "services.live_stream_service",
            "level": logging.INFO,
            "msg": "Invalidated active live stream contexts for organization: None (v1)",
        }
    )

    assert "1wghfzBkQGhN0Q4mDzqoe3RORhoVW7ZA" not in formatted
    assert "organization: [id]" in formatted
    assert "organization: None" in formatter.format(startup_record)


def test_console_keeps_long_non_identifier_names_readable():
    record = logging.LogRecord(
        name="alembic.runtime.plugins",
        level=logging.INFO,
        pathname="",
        lineno=0,
        msg="setup plugin alembic.ext.checkconstraint_byname",
        args=(),
        exc_info=None,
    )

    formatted = CompactConsoleFormatter().format(record)

    assert "alembic.ext.checkconstraint_byname" in formatted
    assert "[id]" not in formatted


def test_console_regular_log_omits_logger_name_and_full_date():
    record = logging.LogRecord(
        name="core.lifespan",
        level=logging.INFO,
        pathname="",
        lineno=0,
        msg="Startup complete",
        args=(),
        exc_info=None,
    )

    formatted = CompactConsoleFormatter().format(record)

    assert re.fullmatch(r"\d{2}:\d{2}:\d{2} INFO Startup complete", formatted)
