import logging
import os
import re

_TOKEN_QUERY = re.compile(r"([?&]token=)[^&#\s\"']+", re.IGNORECASE)
_IDENTIFIER_FIELD = re.compile(
    r"(?i)(\b(?:site|organization|org|tenant|client|group|person|member|device|user|"
    r"record|session|attendance|command|audit|face|embedding)"
    r"[\s_-]*id\s*[=:]\s*)[^\s&\"']+"
)
_LABELED_IDENTIFIER_VALUE = re.compile(
    r"(?i)(\b(?:site|organization|org|tenant|client|group|person|member|device|user|"
    r"record|session|attendance|command|audit|face|embedding)\s*:\s*)"
    r"[A-Za-z0-9_-]{20,}(?![A-Za-z0-9])"
)
_CLIENT_IDENTIFIER = re.compile(r"(?i)\bclient_[0-9a-f-]{36}\b")
_UUID = re.compile(
    r"(?i)(?<![A-Za-z0-9])[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![A-Za-z0-9])"
)
_ULID = re.compile(r"(?i)(?<![A-Za-z0-9])[0-9a-hjkmnp-tv-z]{26}(?![A-Za-z0-9])")
_WEBSOCKET_LOG = re.compile(r'WebSocket (?P<path>[^"]+)"\s+\[(?P<status>[^]]+)\]')


class RedactLocalToken(logging.Filter):
    """Remove URL credentials before messages reach any log sink."""

    def filter(self, record: logging.LogRecord) -> bool:
        message = record.getMessage()
        redacted = _TOKEN_QUERY.sub(r"\1[redacted]", message)
        if redacted != message:
            record.msg = redacted
            record.args = ()
        return True


class CompactConsoleFormatter(logging.Formatter):
    """Keep console output compact while preserving useful request details."""

    _ACCESS_LOG = re.compile(
        r'"(?P<method>\S+)\s+(?P<path>\S+)\s+HTTP/[^\"]+"\s+'
        r"(?P<status>\d{3})(?:\s|$)"
    )

    def format(self, record: logging.LogRecord) -> str:
        message = record.getMessage()
        if record.name == "uvicorn.access":
            match = self._ACCESS_LOG.search(message)
            if match:
                path = match.group("path").split("?", maxsplit=1)[0]
                message = f"{match.group('method')} {path} {match.group('status')}"
        elif record.name == "uvicorn.error":
            match = _WEBSOCKET_LOG.search(message)
            if match:
                path = match.group("path").split("?", maxsplit=1)[0]
                message = f"WebSocket {path} [{match.group('status')}]"

        message = _IDENTIFIER_FIELD.sub(r"\1[id]", message)
        message = _LABELED_IDENTIFIER_VALUE.sub(r"\1[id]", message)
        message = _CLIENT_IDENTIFIER.sub("[id]", message)
        message = _UUID.sub("[id]", message)
        message = _ULID.sub("[id]", message)

        timestamp = self.formatTime(record, "%H:%M:%S")
        formatted = f"{timestamp} {record.levelname} {message}"
        if record.exc_info:
            formatted += "\n" + self.formatException(record.exc_info)
        elif record.exc_text:
            formatted += "\n" + record.exc_text
        if record.stack_info:
            formatted += "\n" + self.formatStack(record.stack_info)
        return formatted


class AccessLogFilter(logging.Filter):
    """
    Suppresses routine root health check ('GET /') and CORS preflight ('OPTIONS')
    access logs to keep console and log files focused on meaningful events.
    """

    def filter(self, record: logging.LogRecord) -> bool:
        if not record.args:
            return True

        args_str = " ".join(str(a) for a in record.args)

        # Suppress routine root health check returning 200 OK
        if (
            "GET / " in args_str or 'GET /"' in args_str or "GET / HTTP" in args_str
        ) and "200" in args_str:
            return False

        # Suppress routine CORS preflight returning 200 OK
        if "OPTIONS " in args_str and "200" in args_str:
            return False

        return True


def get_logging_config():
    """
    Get the logging configuration.
    This is generated dynamically to ensure it uses the correct paths
    resolved at runtime.
    """
    from config.paths import LOG_DIR

    # Define base configuration
    config = {
        "version": 1,
        "disable_existing_loggers": False,
        "filters": {
            "redact_local_token": {"()": RedactLocalToken},
            "access_filter": {
                "()": AccessLogFilter,
            },
        },
        "formatters": {
            "default": {
                "format": "%(asctime)s - %(name)s - %(levelname)s - %(message)s",
            },
            "console": {
                "()": CompactConsoleFormatter,
            },
        },
        "handlers": {
            "console": {
                "class": "logging.StreamHandler",
                "level": "INFO",
                "formatter": "console",
                "filters": ["redact_local_token"],
                "stream": "ext://sys.stdout",
            },
            "file": {
                "class": "logging.handlers.RotatingFileHandler",
                "level": "INFO",
                "formatter": "default",
                "filters": ["redact_local_token"],
                "filename": str(LOG_DIR / "server.log"),
                "maxBytes": 10485760,  # 10MB
                "backupCount": 5,
                "encoding": "utf8",
            },
        },
        "loggers": {
            "": {
                "level": "INFO",
                "handlers": ["console", "file"],
            },
            "uvicorn": {
                "level": "INFO",
                "handlers": ["console", "file"],
                "propagate": False,
            },
            "uvicorn.error": {
                "level": "INFO",
                "handlers": ["console", "file"],
                "propagate": False,
            },
            "uvicorn.access": {
                "level": "INFO",
                "handlers": ["console", "file"],
                "filters": ["access_filter"],
                "propagate": False,
            },
            "fastapi": {
                "level": "INFO",
                "handlers": ["console", "file"],
                "propagate": False,
            },
            "httpx": {
                "level": "WARNING",
                "handlers": ["file"],
                "propagate": False,
            },
            "httpcore": {
                "level": "WARNING",
                "handlers": ["file"],
                "propagate": False,
            },
            "sqlalchemy.engine": {
                "level": "WARNING",
                "handlers": ["console", "file"],
                "propagate": False,
            },
        },
    }

    # Default to production-safe logging. Set ENVIRONMENT=development for verbose output.
    env = os.getenv("ENVIRONMENT", "production")
    if env != "development":
        config["handlers"]["console"]["level"] = "WARNING"

    return config
