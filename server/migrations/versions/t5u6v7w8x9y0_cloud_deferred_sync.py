"""Track per-member deferred Cloud sync cursor for over-quota holds."""

import sqlalchemy as sa
from alembic import op

revision = "t5u6v7w8x9y0"
down_revision = "s4t5u6v7w8x9"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column(
        "attendance_members",
        sa.Column("cloud_deferred_since_utc", sa.DateTime(), nullable=True),
    )


def downgrade():
    op.drop_column("attendance_members", "cloud_deferred_since_utc")
