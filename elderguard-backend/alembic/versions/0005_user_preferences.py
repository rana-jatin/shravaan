"""add the settings a person chose, as opposed to the ones inferred about them

The companion could already remember things — facts it distilled from
conversation, episodes, threads left unfinished — and none of that was a
decision anybody made. "Call me Amma", "speak slower", "keep it short", "stop
remembering things" are decisions, and until this table they lived on a session
object and were gone when the socket closed.

One row per user, created the first time somebody chooses something. No row
means every default, which is what a person who has never touched a setting
should get.

`user_id` is the primary key rather than a surrogate id with a unique index on
it: two preference rows for one person would need a merge rule, and there is no
right answer to what that rule should be.

Revision ID: 0005_user_preferences
Revises: 0004_self_reported_vitals
"""
from alembic import op
import sqlalchemy as sa

from app.core.database import GUID

revision = "0005_user_preferences"
down_revision = "0004_self_reported_vitals"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "user_preferences",
        # GUID(), not postgresql.UUID — the same portable type the models use,
        # so this migration can be applied against the SQLite database the test
        # suite runs on as well as against Postgres. See app/core/database.py.
        sa.Column(
            "user_id",
            GUID(),
            sa.ForeignKey("users.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("preferred_name", sa.String(80), nullable=True),
        sa.Column("pronouns", sa.String(32), nullable=True),
        sa.Column("preferred_language", sa.String(16), nullable=True),
        sa.Column("timezone", sa.String(64), nullable=True),
        sa.Column("speech_pace", sa.Float(), nullable=True),
        sa.Column("response_length", sa.String(16), nullable=True),
        # NOT NULL with a server default. A null here would have to be read as
        # consent by anything that forgot to handle it, and the field whose
        # whole job is to be an off switch must not have a third state.
        sa.Column(
            "memory_enabled", sa.Boolean(), nullable=False, server_default=sa.true()
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.func.now(),
        ),
    )


def downgrade() -> None:
    op.drop_table("user_preferences")
