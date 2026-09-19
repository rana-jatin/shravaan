"""
What a person chose, as distinct from what the companion worked out.

─────────────────────────────────────────────────────────────────────────────
WHY THIS LIVES HERE AND NOT IN THE COMPANION. The companion already remembers
things — facts it distilled, episodes, threads left open — and all of that is
inferred from conversation and lives in its own store. None of it is a
DECISION anybody made. "Call me Amma", "speak slower", "stop remembering
things" are decisions, and a decision that evaporates when a process restarts
is not one the product ever really honoured.

This service is the only place in the system with a database that outlives a
deployment and a row that already means "this person". So preferences sit
beside the identity they belong to, and the companion reads them at the top of
a session like it already reads a display name.

THE PRECEDENCE THIS EXISTS TO ESTABLISH: explicit beats learned beats
detected. A stored `preferred_language` is a choice and outranks both the
language the distiller last saw and the locale the device guessed. The
companion enforces that ordering; this table is what gives it something to
enforce.

ONE ROW PER USER, CREATED LAZILY. No row means "nothing has been chosen",
which the companion reads as every default. There is deliberately no flag
distinguishing "unset" from "set to the default value": nothing in the product
behaves differently between the two, and a column nobody reads is a column
that will be wrong.
─────────────────────────────────────────────────────────────────────────────
"""

from datetime import datetime
from uuid import UUID

from sqlalchemy import Boolean, DateTime, Float, ForeignKey, String, func, true
from sqlalchemy.orm import Mapped, mapped_column

from app.core.database import Base


class UserPreferences(Base):
    __tablename__ = "user_preferences"

    # The user IS the key. A second surrogate id would allow two preference
    # rows for one person, and the merge order between them would be nobody's
    # decision at all.
    user_id: Mapped[UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), primary_key=True
    )

    #: What they asked to be called, which is not always their name.
    preferred_name: Mapped[str | None] = mapped_column(String(80), nullable=True)
    #: As stated by them. Null means they/them — see JsonContext in shared/.
    pronouns: Mapped[str | None] = mapped_column(String(32), nullable=True)

    #: BCP-47. Stored as given; the companion decides whether it can be SPOKEN,
    #: because the set of speakable languages lives over there and moves.
    preferred_language: Mapped[str | None] = mapped_column(String(16), nullable=True)
    #: IANA zone. The one field here that closes an existing gap rather than
    #: opening a new one: `ContextIdentity.timezone` has always been in the
    #: contract with nothing on this side to populate it.
    timezone: Mapped[str | None] = mapped_column(String(64), nullable=True)

    #: TTS rate. Bounded at the schema, and bounded again by the companion,
    #: which owns the range that is actually intelligible.
    speech_pace: Mapped[float | None] = mapped_column(Float, nullable=True)
    #: "brief" or "normal". A string rather than an enum type because adding a
    #: third length should not need a migration on Postgres.
    response_length: Mapped[str | None] = mapped_column(String(16), nullable=True)

    #: The off switch. NOT NULL and defaulted true, because a null here would
    #: have to be read as consent by anything that forgot to handle it. The
    #: server default is declared as well as the Python one so the column means
    #: the same thing to a hand-written INSERT as it does to the ORM.
    memory_enabled: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=True, server_default=true()
    )

    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )
