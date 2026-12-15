"""Allow deep-dive activities: view and state schema version 3."""
from alembic import op

revision = "0002_deep_dive_activities"
down_revision = "0001_session_persistence"
branch_labels = None
depends_on = None


def _versions(allowed: str) -> None:
    for column in ("view_schema_version", "state_schema_version"):
        op.execute(f"ALTER TABLE execution.activities DROP CONSTRAINT activities_{column}_check")
        op.execute(f"ALTER TABLE execution.activities ADD CONSTRAINT activities_{column}_check CHECK ({column} IN {allowed})")


def upgrade() -> None:
    _versions("(1, 2, 3)")


def downgrade() -> None:
    # Fails while version-3 rows exist: those rows would be unreadable by the old schema.
    _versions("(1, 2)")
