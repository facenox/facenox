"""API Schemas"""

from datetime import datetime
from enum import Enum
from zoneinfo import ZoneInfo

from pydantic import (
    UUID4,
    BaseModel,
    ConfigDict,
    Field,
    field_validator,
    model_validator,
)

from attendance_time import event_time, read_value
from time_utils import to_api_utc


class CapturedAttendanceResponse(BaseModel):
    """Prefer preserved instants while keeping legacy API datetime field names."""

    @model_validator(mode="before")
    @classmethod
    def _captured_instants(cls, value):
        data = (
            dict(value)
            if isinstance(value, dict)
            else {
                name: getattr(value, name)
                for name in cls.model_fields
                if hasattr(value, name)
            }
        )
        for field in (
            "timestamp",
            "check_in_time",
            "check_out_time",
            "joined_at",
            "effective_from",
        ):
            if field in cls.model_fields:
                captured = event_time(value, field)
                if captured is not None:
                    data[field] = captured
                # Only export provenance when its companions actually resolved
                # this event, not stale metadata left by a legacy writer.
                utc = read_value(value, f"{field}_utc")
                if utc is not None and captured is not None and captured.tzinfo is None:
                    data[f"{field}_timezone"] = None
                    data[f"{field}_offset_seconds"] = None
        return data


def _normalize_api_datetime(value):
    if value is None or not isinstance(value, datetime):
        return value
    return to_api_utc(value)


# ============================================================================
# Face Detection Schemas
# ============================================================================


class DetectionResponse(BaseModel):
    success: bool
    faces: list[dict]
    processing_time: float
    model_used: str
    suggested_skip: int = 0


# ============================================================================
# Face Recognition Schemas
# ============================================================================


class FaceRecognitionResponse(BaseModel):
    success: bool
    person_id: str | None = None
    similarity: float
    processing_time: float
    error: str | None = None


class PersonUpdateRequest(BaseModel):
    old_person_id: str
    new_person_id: str


class SimilarityThresholdRequest(BaseModel):
    threshold: float


# ============================================================================
# Attendance Schemas
# ============================================================================


class AttendanceStatus(str, Enum):
    PRESENT = "present"
    ABSENT = "absent"


# Group Models
class GroupSettings(BaseModel):
    attendance_mode: str = Field(
        "attendance", pattern="^(attendance|work_hours|visits)$"
    )
    late_threshold_minutes: int | None = 15
    late_threshold_enabled: bool = False
    class_start_time: str | None = None  # HH:MM, defaults to creation time
    class_end_time: str | None = None  # HH:MM, target departure/dismissal time
    track_checkout: bool = False
    min_checkout_delay_minutes: int | None = 15
    scan_behavior: str = Field(
        "automatic", pattern="^(automatic|entry_only|exit_only)$"
    )


class AttendanceGroupCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=100)
    settings: GroupSettings | None = None


class AttendanceGroupUpdate(BaseModel):
    name: str | None = Field(None, min_length=1, max_length=100)
    settings: GroupSettings | None = None
    is_active: bool | None = None


class AttendanceGroupResponse(BaseModel):
    sync_revision: int = 0
    sync_dirty: bool = True
    version: int = 1
    id: str
    name: str
    created_at: datetime
    is_active: bool
    settings: GroupSettings
    remote_id: str | None = None

    model_config = ConfigDict(from_attributes=True)

    @field_validator("created_at", mode="before")
    @classmethod
    def _normalize_created_at(cls, value: datetime | None) -> datetime | None:
        return _normalize_api_datetime(value)


class AttendanceGroupRuleResponse(CapturedAttendanceResponse):
    id: str
    group_id: str
    effective_from: datetime
    effective_from_timezone: str | None = None
    effective_from_offset_seconds: int | None = None
    late_threshold_minutes: int | None
    late_threshold_enabled: bool
    class_start_time: str
    class_end_time: str | None = None
    attendance_mode: str = "attendance"
    track_checkout: bool
    min_checkout_delay_minutes: int | None = 15
    scan_behavior: str = "automatic"

    model_config = ConfigDict(from_attributes=True)

    @field_validator("effective_from", mode="before")
    @classmethod
    def _normalize_effective_from(cls, value: datetime | None) -> datetime | None:
        return _normalize_api_datetime(value)


# Member Models
class AttendanceMemberCreate(BaseModel):
    person_id: str | None = Field(
        None,
        min_length=1,
        max_length=100,
        description="Auto-generated if empty",
    )
    group_id: str = Field(..., min_length=1)
    name: str = Field(..., min_length=1, max_length=100)
    role: str | None = Field(None, max_length=100)
    email: str | None = Field(None, max_length=255)


class AttendanceMemberCreateRequest(AttendanceMemberCreate):
    creation_id: str | None = Field(
        None,
        min_length=1,
        max_length=100,
        description="Stable token reused only when retrying the same member creation",
    )


class AttendanceMemberUpdate(BaseModel):
    group_id: str | None = None
    name: str | None = Field(None, min_length=1, max_length=100)
    role: str | None = Field(None, max_length=100)
    email: str | None = Field(None, max_length=255)
    is_active: bool | None = None


class AttendanceMemberResponse(CapturedAttendanceResponse):
    sync_revision: int = 0
    sync_dirty: bool = True
    version: int = 1
    id: str
    person_id: str
    group_id: str
    name: str
    role: str | None
    email: str | None
    joined_at: datetime
    joined_at_timezone: str | None = None
    joined_at_offset_seconds: int | None = None
    is_active: bool
    has_face_data: bool = False
    remote_id: str | None = None

    model_config = ConfigDict(from_attributes=True)

    @field_validator("joined_at", mode="before")
    @classmethod
    def _normalize_member_datetimes(cls, value: datetime | None) -> datetime | None:
        return _normalize_api_datetime(value)


# Record Models
class AttendanceRecordCreate(BaseModel):
    request_id: UUID4 | None = None
    person_id: str = Field(..., min_length=1)
    timestamp: datetime | None = None
    confidence: float = Field(1.0, ge=0.0, le=1.0)
    location: str | None = Field(None, max_length=255)
    device_id: str | None = Field(None, max_length=255)
    event_type: str | None = Field(None, pattern="^(check_in|check_out)$")
    notes: str | None = Field(None, max_length=500)
    is_manual: bool = False
    created_by: str | None = Field(None, max_length=100)


class AttendanceRecordResponse(CapturedAttendanceResponse):
    id: str
    person_id: str
    member_id: str | None = None
    group_id: str
    timestamp: datetime
    timestamp_timezone: str | None = None
    timestamp_offset_seconds: int | None = None
    confidence: float
    location: str | None
    device_id: str | None = None
    event_type: str | None = None
    notes: str | None
    is_manual: bool
    created_by: str | None
    is_voided: bool = False
    voided_at: datetime | None = None
    voided_by: str | None = None
    void_reason: str | None = None
    remote_id: str | None = None

    @field_validator("timestamp", "voided_at", mode="before")
    @classmethod
    def _normalize_timestamp(cls, value: datetime | None) -> datetime | None:
        return _normalize_api_datetime(value)


class AttendanceRecordVoidRequest(BaseModel):
    reason: str = Field(..., min_length=1, max_length=500)
    voided_by: str | None = Field(None, max_length=100)


# Session Models
class AppliedScheduleResponse(BaseModel):
    class_start_time: str
    class_end_time: str | None = None
    late_threshold_enabled: bool | None = None
    late_threshold_minutes: int | None = None
    attendance_mode: str
    scan_behavior: str | None = None
    min_checkout_delay_minutes: int | None = None


class AttendanceSessionResponse(CapturedAttendanceResponse):
    id: str
    is_manual_override: bool = False
    person_id: str
    member_id: str | None = None
    group_id: str
    applied_rule_id: str | None = None
    applied_schedule: AppliedScheduleResponse | None = None
    date: str  # YYYY-MM-DD format
    visit_number: int = 1
    check_in_time: datetime | None
    check_out_time: datetime | None = None
    check_in_time_timezone: str | None = None
    check_in_time_offset_seconds: int | None = None
    check_out_time_timezone: str | None = None
    check_out_time_offset_seconds: int | None = None
    total_hours: float | None = None
    status: AttendanceStatus
    is_late: bool
    late_minutes: int | None
    notes: str | None
    remote_id: str | None = None

    model_config = ConfigDict(from_attributes=True)

    @field_validator("check_in_time", "check_out_time", mode="before")
    @classmethod
    def _normalize_session_times(cls, value: datetime | None) -> datetime | None:
        return _normalize_api_datetime(value)


class AttendanceTimeHealthResponse(BaseModel):
    source: str
    current_time_utc: datetime
    current_time_local: datetime
    time_zone_name: str
    os_clock_drift_seconds: float
    os_clock_warning: str | None
    online_verification_status: str
    online_reference_url: str | None
    online_checked_at: datetime | None
    online_reference_time: datetime | None
    online_drift_seconds: float | None
    warning_message: str | None
    timezone_mismatch: bool = False
    device_time_zone_name: str | None = None
    attendance_time_zone_name: str | None = None
    timezone_warning_message: str | None = None

    @field_validator(
        "current_time_utc",
        "current_time_local",
        "online_checked_at",
        "online_reference_time",
        mode="before",
    )
    @classmethod
    def _normalize_time_health_datetimes(cls, value):
        if value is None or not isinstance(value, datetime):
            return value
        if value.tzinfo is None:
            return to_api_utc(value)
        return value


# Event Models
class AttendanceEventCreate(BaseModel):
    person_id: str = Field(..., min_length=1)
    confidence: float = Field(..., ge=0.0, le=1.0)
    location: str | None = Field(None, max_length=255)
    device_id: str | None = Field(None, max_length=255)
    scan_behavior: str | None = Field(
        None, pattern="^(automatic|entry_only|exit_only)$"
    )

    # Optional metadata from recognition pipeline.
    # Not persisted today, but accepted for forward compatibility.
    liveness_status: str | None = Field(None, max_length=50)
    liveness_confidence: float | None = Field(None, ge=0.0)

    model_config = ConfigDict(extra="ignore")


class AttendanceEventResponse(BaseModel):
    id: str | None
    person_id: str
    group_id: str
    timestamp: datetime
    confidence: float
    location: str | None
    processed: bool
    event_type: str | None = None  # "check_in" or "check_out"
    device_id: str | None = None
    error: str | None
    time_health: AttendanceTimeHealthResponse | None = None

    model_config = ConfigDict(from_attributes=True)

    @field_validator("timestamp", mode="before")
    @classmethod
    def _normalize_event_timestamp(cls, value: datetime | None) -> datetime | None:
        return _normalize_api_datetime(value)


# Settings Models
class AttendanceSettingsUpdate(BaseModel):
    attendance_timezone: str | None = Field(None, max_length=100)

    @field_validator("attendance_timezone")
    @classmethod
    def _valid_attendance_timezone(cls, value):
        if value:
            try:
                ZoneInfo(value)
            except (KeyError, ValueError) as error:
                raise ValueError("Choose a valid IANA attendance timezone.") from error
        return value

    late_threshold_minutes: int | None = Field(None, ge=0, le=120)
    enable_location_tracking: bool | None = None
    confidence_threshold: float | None = Field(None, ge=0.0, le=1.0)
    attendance_cooldown_seconds: int | None = Field(None, ge=1, le=300)
    relog_cooldown_seconds: int | None = Field(None, ge=300, le=7200)
    enable_liveness_detection: bool | None = None
    max_recognition_faces_per_frame: int | None = Field(None, ge=0, le=50)
    data_retention_days: int | None = Field(
        None, ge=0, le=3650
    )  # 0=keep forever, max 10 years


class AttendanceSettingsResponse(BaseModel):
    cloud_force_liveness: bool = False
    attendance_timezone: str | None = None
    late_threshold_minutes: int
    enable_location_tracking: bool
    confidence_threshold: float
    attendance_cooldown_seconds: int
    relog_cooldown_seconds: int
    enable_liveness_detection: bool
    max_recognition_faces_per_frame: int
    data_retention_days: int
    remote_id: str | None = None

    model_config = ConfigDict(from_attributes=True)


# Statistics Models
class AttendanceStatsResponse(BaseModel):
    total_members: int
    present_today: int
    absent_today: int
    late_today: int


class MemberReportData(BaseModel):
    person_id: str
    name: str
    total_days: int
    present_days: int
    absent_days: int
    late_days: int
    attendance_rate: float


class ReportSummary(BaseModel):
    total_working_days: int
    average_attendance_rate: float
    most_punctual: str
    most_absent: str


class AttendanceReportResponse(BaseModel):
    group_id: str
    date_range: dict[str, datetime]
    members: list[MemberReportData]
    summary: ReportSummary


# Query Models


# Response Models
class SuccessResponse(BaseModel):
    success: bool = True
    message: str


class DatabaseStatsResponse(BaseModel):
    total_groups: int
    total_members: int
    total_records: int
    total_sessions: int
    database_path: str
    database_size_bytes: int
    database_size_mb: float
    unsynced_records_count: int | None = None
    unsynced_sessions_count: int | None = None


# Bulk Operations Models
class BulkMemberCreate(BaseModel):
    members: list[AttendanceMemberCreateRequest] = Field(
        ..., min_length=1, max_length=1000
    )


class BulkMemberDeleteRequest(BaseModel):
    person_ids: list[str] = Field(..., min_length=1, max_length=1000)


class BulkMemberCreationResult(BaseModel):
    creation_id: str | None = None
    person_id: str | None = None
    success: bool
    error: str | None = None


class BulkMemberResponse(BaseModel):
    success_count: int
    error_count: int
    errors: list[dict[str, str]] = []
    members: list[AttendanceMemberResponse] = []
    results: list[BulkMemberCreationResult] = Field(default_factory=list)


class AttendanceSessionDeletionResponse(BaseModel):
    id: str
    person_id: str
    group_id: str
    date: str

    model_config = ConfigDict(from_attributes=True)


class ExportDataResponse(BaseModel):
    groups: list[AttendanceGroupResponse]
    group_rules: list[AttendanceGroupRuleResponse] = []
    members: list[AttendanceMemberResponse]
    records: list[AttendanceRecordResponse]
    sessions: list[AttendanceSessionResponse]
    deleted_sessions: list[AttendanceSessionDeletionResponse] = Field(
        default_factory=list
    )
    settings: AttendanceSettingsResponse
    exported_at: datetime

    @field_validator("exported_at", mode="before")
    @classmethod
    def _normalize_exported_at(cls, value: datetime | None) -> datetime | None:
        return _normalize_api_datetime(value)


class ImportDataRequest(BaseModel):
    data: ExportDataResponse
    overwrite_existing: bool = False


class CleanupRequest(BaseModel):
    days_to_keep: int = Field(90, ge=1, le=365)


class ImportedGroup(BaseModel):
    sync_revision: int = 0
    id: str
    name: str
    is_active: bool = True
    settings: dict | None = None
    remote_id: str | None = None
    created_at: datetime | None = None


class ImportedMember(BaseModel):
    sync_revision: int = 0
    id: str | None = None
    person_id: str
    group_id: str
    name: str
    role: str | None = None
    email: str | None = None
    is_active: bool = True
    remote_id: str | None = None
    joined_at: datetime | None = None


class ImportMetadataRequest(BaseModel):
    groups: list[ImportedGroup]
    members: list[ImportedMember]
    prune_missing: bool = False
    accepted_groups: dict[str, int] = Field(default_factory=dict)
    accepted_members: dict[str, int] = Field(default_factory=dict)
    acknowledged_groups: dict[str, int] = Field(default_factory=dict)
    acknowledged_members: dict[str, int] = Field(default_factory=dict)
    removed_group_ids: list[str] = Field(default_factory=list)
    removed_member_ids: list[str] = Field(default_factory=list)


class ImportMetadataResponse(BaseModel):
    success: bool = True
    groups_count: int
    members_count: int
    pruned_faces: int = 0
    erased_faces: int = 0
