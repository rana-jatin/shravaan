"""
Read and merge one person's preferences.

ONE WRITE PATH, TWO CALLERS. The companion sets these by voice through
`/companion/preferences/{uid}`; a dashboard sets the same fields through
`/preferences/me` with the user's own token. Those are different credentials
answering to different people, and that is the whole of the difference — the
merge rule, the defaults and the lazily-created row must be identical either
way, or "I set it on the app and the device disagrees" becomes a real bug
report nobody can reproduce.

So the routes do authentication and nothing else, and both call this.
"""

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.preferences import UserPreferences
from app.models.user import User
from app.schemas.preferences import AgentPreferences, AgentPreferencesPatch


def _to_schema(row: UserPreferences | None) -> AgentPreferences:
    """
    No row is not an error and not an empty object — it is the defaults.

    The companion must be able to open a session for somebody who has never
    touched a setting, and it should not have to tell "we have no preferences"
    apart from "they prefer the defaults" to do it.
    """
    if row is None:
        return AgentPreferences()
    return AgentPreferences(
        preferred_name=row.preferred_name,
        pronouns=row.pronouns,
        preferred_language=row.preferred_language,
        timezone=row.timezone,
        speech_pace=row.speech_pace,
        # Widened from `str | None` to the Literal on the way out. A value that
        # predates a change to the allowed set would raise here rather than be
        # served as something the companion does not understand.
        response_length=row.response_length,  # type: ignore[arg-type]
        memory_enabled=row.memory_enabled,
        updated_at=row.updated_at,
    )


async def read_preferences(db: AsyncSession, user: User) -> AgentPreferences:
    row = await db.scalar(select(UserPreferences).where(UserPreferences.user_id == user.id))
    return _to_schema(row)


async def write_preferences(
    db: AsyncSession, user: User, patch: AgentPreferencesPatch
) -> AgentPreferences:
    """
    Merge a partial update and return the whole of what is now stored.

    RETURNING THE FULL OBJECT IS NOT A CONVENIENCE. The companion patches a
    single setting mid-conversation and then has to keep talking with a correct
    picture of the person; making it re-fetch would put a second round trip
    inside a turn that is already over its latency budget. Handing back the
    merged result means the caller never has to ask.
    """
    row = await db.scalar(select(UserPreferences).where(UserPreferences.user_id == user.id))
    if row is None:
        row = UserPreferences(user_id=user.id)
        db.add(row)

    # `exclude_unset` is what makes absent and null mean different things: a
    # field nobody sent is left alone, a field sent as null is cleared.
    for field, value in patch.model_dump(exclude_unset=True).items():
        setattr(row, field, value)

    # `memory_enabled` is the one field with no meaningful null. A caller that
    # clears it is asking for the default, not for an undefined memory policy.
    if row.memory_enabled is None:
        row.memory_enabled = True

    await db.commit()
    await db.refresh(row)
    return _to_schema(row)
