from datetime import datetime
from typing import Optional, List
from sqlalchemy import (
    String,
    Boolean,
    Integer,
    Float,
    ForeignKey,
    DateTime,
    Text,
    func,
    Index,
    LargeBinary,
    text,
    event,
    inspect,
)
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, relationship, Session
from sqlalchemy.ext.asyncio import AsyncAttrs

from config.models import FACE_DETECTOR_CONFIG


class Base(AsyncAttrs, DeclarativeBase):
    pass


def authoritative_utc_now() -> datetime:
    """Return naive UTC from the monotonic time authority so sync cursors stay ordered."""
    from services.time_authority_service import get_time_authority

    return get_time_authority().current_time_utc().replace(tzinfo=None)


class SyncMixin(AsyncAttrs):
    """
    Mixin to add synchronization metadata and multi-tenancy.
    """

    organization_id: Mapped[Optional[str]] = mapped_column(
        String, nullable=True, index=True
    )
    remote_id: Mapped[Optional[str]] = mapped_column(
        "cloud_id", String, nullable=True, index=True
    )
    version: Mapped[int] = mapped_column(Integer, default=1)
    last_modified_at: Mapped[datetime] = mapped_column(
        DateTime,
        server_default=func.current_timestamp(),
        onupdate=func.current_timestamp(),
    )
    is_deleted: Mapped[bool] = mapped_column(Boolean, default=False)


class DirectorySyncState:
    # Cloud revision last observed, independent of the local edit counter (version).
    sync_revision: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    sync_dirty: Mapped[bool] = mapped_column(Boolean, default=True, server_default="1")


class AttendanceGroup(Base, SyncMixin, DirectorySyncState):
    __tablename__ = "attendance_groups"

    id: Mapped[str] = mapped_column(String, primary_key=True)
    name: Mapped[str] = mapped_column(String, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime, server_default=func.current_timestamp()
    )
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    late_threshold_minutes: Mapped[Optional[int]] = mapped_column(
        Integer, nullable=True
    )
    late_threshold_enabled: Mapped[bool] = mapped_column(Boolean, default=False)
    # Default to current time in HH:MM format
    class_start_time: Mapped[str] = mapped_column(
        String, default=lambda: datetime.now().strftime("%H:%M")
    )
    class_end_time: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    attendance_mode: Mapped[str] = mapped_column(
        String, default="attendance", server_default="attendance", nullable=False
    )
    track_checkout: Mapped[bool] = mapped_column(Boolean, default=False)
    min_checkout_delay_minutes: Mapped[Optional[int]] = mapped_column(
        Integer, nullable=True, default=15
    )
    scan_behavior: Mapped[str] = mapped_column(
        String, default="automatic", server_default="automatic", nullable=False
    )

    members: Mapped[List["AttendanceMember"]] = relationship(back_populates="group")
    records: Mapped[List["AttendanceRecord"]] = relationship(back_populates="group")
    sessions: Mapped[List["AttendanceSession"]] = relationship(back_populates="group")
    rule_history: Mapped[List["AttendanceGroupRule"]] = relationship(
        back_populates="group", order_by="AttendanceGroupRule.effective_from"
    )

    @property
    def settings(self):
        return {
            "late_threshold_minutes": self.late_threshold_minutes,
            "late_threshold_enabled": self.late_threshold_enabled,
            "class_start_time": self.class_start_time,
            "class_end_time": self.class_end_time,
            "attendance_mode": self.attendance_mode,
            "track_checkout": self.track_checkout,
            "min_checkout_delay_minutes": (
                self.min_checkout_delay_minutes
                if self.min_checkout_delay_minutes is not None
                else 15
            ),
            "scan_behavior": self.scan_behavior,
        }


class AttendanceMember(Base, SyncMixin, DirectorySyncState):
    __tablename__ = "attendance_members"

    id: Mapped[str] = mapped_column(String, primary_key=True)
    person_id: Mapped[str] = mapped_column(String, nullable=False)
    group_id: Mapped[str] = mapped_column(
        String, ForeignKey("attendance_groups.id"), nullable=False
    )
    name: Mapped[str] = mapped_column(String, nullable=False)
    role: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    email: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    joined_at: Mapped[datetime] = mapped_column(
        DateTime, server_default=func.current_timestamp()
    )
    joined_at_utc: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)
    joined_at_timezone: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    joined_at_offset_seconds: Mapped[Optional[int]] = mapped_column(
        Integer, nullable=True
    )
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    cloud_deferred_since_utc: Mapped[Optional[datetime]] = mapped_column(
        DateTime, nullable=True
    )

    group: Mapped["AttendanceGroup"] = relationship(back_populates="members")
    records: Mapped[List["AttendanceRecord"]] = relationship(back_populates="member")
    sessions: Mapped[List["AttendanceSession"]] = relationship(back_populates="member")

    __table_args__ = (
        Index("ix_member_group_id", "group_id"),
        Index(
            "ux_member_person_global",
            "person_id",
            unique=True,
            sqlite_where=text("organization_id IS NULL"),
        ),
        Index(
            "ux_member_person_org",
            "person_id",
            "organization_id",
            unique=True,
            sqlite_where=text("organization_id IS NOT NULL"),
        ),
    )


class AttendanceRecord(Base, SyncMixin):
    __tablename__ = "attendance_records"

    id: Mapped[str] = mapped_column(String, primary_key=True)
    person_id: Mapped[str] = mapped_column(String, nullable=False)
    member_id: Mapped[Optional[str]] = mapped_column(
        String, ForeignKey("attendance_members.id"), nullable=True
    )
    group_id: Mapped[str] = mapped_column(
        String, ForeignKey("attendance_groups.id"), nullable=False
    )
    timestamp: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    # Nullable companions: legacy rows are deliberately not guessed/backfilled.
    timestamp_utc: Mapped[Optional[datetime]] = mapped_column(
        DateTime, nullable=True, index=True
    )
    timestamp_timezone: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    timestamp_offset_seconds: Mapped[Optional[int]] = mapped_column(
        Integer, nullable=True
    )
    modified_at_utc: Mapped[Optional[datetime]] = mapped_column(
        DateTime,
        nullable=True,
        default=authoritative_utc_now,
        onupdate=authoritative_utc_now,
    )
    confidence: Mapped[float] = mapped_column(Float, nullable=False)
    location: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    device_id: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    event_type: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    notes: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    is_manual: Mapped[bool] = mapped_column(Boolean, default=False)
    created_by: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    is_voided: Mapped[bool] = mapped_column(Boolean, default=False)
    voided_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)
    voided_by: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    void_reason: Mapped[Optional[str]] = mapped_column(String, nullable=True)

    member: Mapped["AttendanceMember"] = relationship(back_populates="records")
    group: Mapped["AttendanceGroup"] = relationship(back_populates="records")

    __table_args__ = (
        Index("ix_record_group_id", "group_id"),
        Index("ix_record_person_id", "person_id"),
        Index("ix_record_member_id", "member_id"),
        Index("ix_record_timestamp", "timestamp"),
        Index("ix_record_group_timestamp", "group_id", "timestamp"),
        Index("ix_record_device_id", "device_id"),
    )


class AttendanceSession(Base, SyncMixin):
    __tablename__ = "attendance_sessions"

    id: Mapped[str] = mapped_column(String, primary_key=True)
    person_id: Mapped[str] = mapped_column(String, nullable=False)
    is_manual_override: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default="0"
    )
    provenance_updated_at_utc: Mapped[Optional[datetime]] = mapped_column(
        DateTime, nullable=True
    )
    member_id: Mapped[Optional[str]] = mapped_column(
        String, ForeignKey("attendance_members.id"), nullable=True
    )
    group_id: Mapped[str] = mapped_column(
        String, ForeignKey("attendance_groups.id"), nullable=False
    )
    applied_rule_id: Mapped[Optional[str]] = mapped_column(
        String, ForeignKey("attendance_group_rules.id"), nullable=True
    )
    date: Mapped[str] = mapped_column(String, nullable=False)  # YYYY-MM-DD
    visit_number: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    check_in_time: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)
    check_out_time: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)
    check_in_time_utc: Mapped[Optional[datetime]] = mapped_column(
        DateTime, nullable=True
    )
    check_in_time_timezone: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    check_in_time_offset_seconds: Mapped[Optional[int]] = mapped_column(
        Integer, nullable=True
    )
    check_out_time_utc: Mapped[Optional[datetime]] = mapped_column(
        DateTime, nullable=True
    )
    check_out_time_timezone: Mapped[Optional[str]] = mapped_column(
        String, nullable=True
    )
    check_out_time_offset_seconds: Mapped[Optional[int]] = mapped_column(
        Integer, nullable=True
    )
    modified_at_utc: Mapped[Optional[datetime]] = mapped_column(
        DateTime,
        nullable=True,
        default=authoritative_utc_now,
        onupdate=authoritative_utc_now,
    )
    total_hours: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    status: Mapped[str] = mapped_column(String, nullable=False, default="absent")
    is_late: Mapped[bool] = mapped_column(Boolean, default=False)
    late_minutes: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    notes: Mapped[Optional[str]] = mapped_column(String, nullable=True)

    member: Mapped["AttendanceMember"] = relationship(back_populates="sessions")
    group: Mapped["AttendanceGroup"] = relationship(back_populates="sessions")
    applied_rule: Mapped[Optional["AttendanceGroupRule"]] = relationship()

    @property
    def applied_schedule(self):
        # Only serialize an eagerly loaded, matching historical rule. Never
        # substitute today's group settings or trigger async lazy loading.
        rule = self.__dict__.get("applied_rule")
        if (
            rule is None
            or rule.id != self.applied_rule_id
            or rule.group_id != self.group_id
            or rule.organization_id != self.organization_id
        ):
            return None
        mode = rule.attendance_mode
        if mode == "attendance" and rule.track_checkout:
            mode = "work_hours"
        return {
            "class_start_time": rule.class_start_time,
            "class_end_time": rule.class_end_time,
            "late_threshold_enabled": rule.late_threshold_enabled,
            "late_threshold_minutes": rule.late_threshold_minutes,
            "attendance_mode": mode,
            "scan_behavior": rule.scan_behavior or "automatic",
            "min_checkout_delay_minutes": rule.min_checkout_delay_minutes
            if rule.min_checkout_delay_minutes is not None
            else 15,
        }

    __table_args__ = (
        Index("ix_session_group_id", "group_id"),
        Index("ix_session_person_id", "person_id"),
        Index("ix_session_member_id", "member_id"),
        Index("ix_session_applied_rule_id", "applied_rule_id"),
        Index("ix_session_date", "date"),
        Index("ix_session_group_date", "group_id", "date"),
        Index(
            "ux_session_member_date_visit",
            "member_id",
            "date",
            "visit_number",
            unique=True,
        ),
    )


class AttendanceSessionDeletion(Base):
    """Durable sync tombstone for a retired derived session ID."""

    __tablename__ = "attendance_session_deletions"

    id: Mapped[str] = mapped_column(String, primary_key=True)
    organization_id: Mapped[Optional[str]] = mapped_column(
        String, nullable=True, index=True
    )
    person_id: Mapped[str] = mapped_column(String, nullable=False)
    group_id: Mapped[str] = mapped_column(String, nullable=False)
    date: Mapped[str] = mapped_column(String, nullable=False)
    deleted_at_utc: Mapped[datetime] = mapped_column(
        DateTime,
        nullable=False,
        index=True,
        default=authoritative_utc_now,
        server_default=func.current_timestamp(),
    )


class AttendanceGroupRule(Base, SyncMixin):
    __tablename__ = "attendance_group_rules"

    id: Mapped[str] = mapped_column(String, primary_key=True)
    group_id: Mapped[str] = mapped_column(
        String, ForeignKey("attendance_groups.id"), nullable=False
    )
    effective_from: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    effective_from_utc: Mapped[Optional[datetime]] = mapped_column(
        DateTime, nullable=True
    )
    effective_from_timezone: Mapped[Optional[str]] = mapped_column(
        String, nullable=True
    )
    effective_from_offset_seconds: Mapped[Optional[int]] = mapped_column(
        Integer, nullable=True
    )
    late_threshold_minutes: Mapped[Optional[int]] = mapped_column(
        Integer, nullable=True
    )
    late_threshold_enabled: Mapped[bool] = mapped_column(Boolean, default=False)
    class_start_time: Mapped[str] = mapped_column(String, nullable=False)
    class_end_time: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    attendance_mode: Mapped[str] = mapped_column(
        String, default="attendance", server_default="attendance", nullable=False
    )
    track_checkout: Mapped[bool] = mapped_column(Boolean, default=False)
    min_checkout_delay_minutes: Mapped[Optional[int]] = mapped_column(
        Integer, nullable=True, default=15
    )
    scan_behavior: Mapped[str] = mapped_column(
        String, default="automatic", server_default="automatic", nullable=False
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime, server_default=func.current_timestamp()
    )

    group: Mapped["AttendanceGroup"] = relationship(back_populates="rule_history")

    __table_args__ = (
        Index("ix_group_rule_group_id", "group_id"),
        Index(
            "ix_group_rule_group_effective_from",
            "group_id",
            "effective_from",
            unique=False,
        ),
    )


class AttendanceSettings(Base, SyncMixin):
    __tablename__ = "attendance_settings"
    session_policy_updated_at_utc: Mapped[Optional[datetime]] = mapped_column(
        DateTime,
        nullable=True,
    )

    # The unique partial index below covers organization lookups. Do not also
    # create the mixin's redundant non-unique organization index.
    organization_id: Mapped[Optional[str]] = mapped_column(
        String, nullable=True, index=False
    )
    attendance_timezone: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    late_threshold_minutes: Mapped[int] = mapped_column(Integer, default=15)
    enable_location_tracking: Mapped[bool] = mapped_column(Boolean, default=False)
    confidence_threshold: Mapped[float] = mapped_column(
        Float, default=FACE_DETECTOR_CONFIG["score_threshold"]
    )
    attendance_cooldown_seconds: Mapped[int] = mapped_column(Integer, default=300)
    # Longer anti-duplicate window (e.g., 30 minutes) to prevent re-logging.
    relog_cooldown_seconds: Mapped[int] = mapped_column(Integer, default=1800)
    enable_liveness_detection: Mapped[bool] = mapped_column(Boolean, default=False)
    cloud_force_liveness: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=text("0")
    )
    max_recognition_faces_per_frame: Mapped[int] = mapped_column(Integer, default=5)
    # Compliance: auto-purge records older than N days (0 = keep forever)
    data_retention_days: Mapped[int] = mapped_column(Integer, default=0)

    __table_args__ = (
        Index(
            "ux_attendance_settings_organization_id",
            "organization_id",
            unique=True,
            sqlite_where=text("organization_id IS NOT NULL"),
        ),
    )


class Face(Base, SyncMixin, DirectorySyncState):
    __tablename__ = "faces"

    id: Mapped[str] = mapped_column(String, primary_key=True)
    person_id: Mapped[str] = mapped_column(String, nullable=False)
    embedding: Mapped[bytes] = mapped_column(LargeBinary, nullable=False)
    embedding_dimension: Mapped[int] = mapped_column(Integer, nullable=False)
    hash: Mapped[Optional[str]] = mapped_column(String, nullable=True, index=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime, server_default=func.current_timestamp()
    )

    __table_args__ = (
        Index("ix_face_person_id", "person_id"),
        Index(
            "ux_face_person_global",
            "person_id",
            unique=True,
            sqlite_where=text("organization_id IS NULL"),
        ),
        Index(
            "ux_face_person_org",
            "person_id",
            "organization_id",
            unique=True,
            sqlite_where=text("organization_id IS NOT NULL"),
        ),
    )


class AuditLog(Base):
    """Immutable audit trail for sensitive administrative actions."""

    __tablename__ = "audit_logs"

    id: Mapped[str] = mapped_column(String, primary_key=True)
    timestamp: Mapped[datetime] = mapped_column(
        DateTime, server_default=func.current_timestamp(), index=True
    )
    action: Mapped[str] = mapped_column(String, nullable=False, index=True)
    target_type: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    target_id: Mapped[Optional[str]] = mapped_column(String, nullable=True, index=True)
    details: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    organization_id: Mapped[Optional[str]] = mapped_column(
        String, nullable=True, index=True
    )

    __table_args__ = (
        Index("ix_audit_timestamp", "timestamp"),
        Index("ix_audit_action", "action"),
    )


# Track all ORM write paths, including enrollment and backup restore. Remote imports
# suppress this listener within their transaction and set the acknowledged revision.
_SYNC_FIELDS = {
    AttendanceGroup: (
        "name",
        "is_active",
        "is_deleted",
        "late_threshold_minutes",
        "late_threshold_enabled",
        "class_start_time",
        "class_end_time",
        "attendance_mode",
        "track_checkout",
        "min_checkout_delay_minutes",
        "scan_behavior",
    ),
    AttendanceMember: (
        "person_id",
        "name",
        "group_id",
        "role",
        "email",
        "is_active",
        "is_deleted",
    ),
    Face: ("person_id", "embedding", "is_deleted"),
}


@event.listens_for(Session, "before_flush")
def track_directory_edits(session, _flush_context, _instances):
    if session.info.get("sync_import"):
        return
    bumped = session.info.setdefault("_bumped_version_ids", set())
    for obj in session.dirty:
        fields = _SYNC_FIELDS.get(type(obj))
        if fields and any(inspect(obj).attrs[f].history.has_changes() for f in fields):
            obj.sync_dirty = True
            obj_key = (type(obj), id(obj))
            if obj_key not in bumped:
                obj.version = (obj.version or 0) + 1
                bumped.add(obj_key)


@event.listens_for(Session, "after_commit")
def _clear_bumped_version_ids_on_commit(session):
    session.info.pop("_bumped_version_ids", None)


@event.listens_for(Session, "after_rollback")
def _clear_bumped_version_ids_on_rollback(session):
    session.info.pop("_bumped_version_ids", None)
