"""
The same settings, reached by the person rather than by the device.

WHY A SECOND PAIR OF ROUTES AND NOT A SHARED ONE. The companion authenticates
as itself — one key, acting for whoever is currently talking — and names the
person in the path. A dashboard authenticates as the person and cannot name
anybody else. Those are different enough that folding them into one route
would mean a handler deciding, per request, which of two authorities it was
answering to; the route that gets that wrong is the route that lets one user
write another's settings.

So authentication differs and nothing else does: both call
`preferences_service`, both use the same schemas, and there is exactly one
merge rule. See the note at the top of that module.

`/me` and only `/me`. A caregiver editing an elder's preferences is a real
requirement and is NOT this — it needs the pairing relationship that
`docs/08-follow-ups.md` says nobody has built yet, and guessing at it here
would put one user's name in another user's prompt.
"""

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user, get_db
from app.models.user import User
from app.schemas.preferences import AgentPreferences, AgentPreferencesPatch
from app.services.preferences_service import read_preferences, write_preferences

router = APIRouter(prefix="/preferences", tags=["Preferences"])


@router.get("/me", response_model=AgentPreferences, summary="Read your own settings")
async def read_my_preferences(
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> AgentPreferences:
    return await read_preferences(db, user)


@router.put("/me", response_model=AgentPreferences, summary="Change your own settings")
async def update_my_preferences(
    patch: AgentPreferencesPatch,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> AgentPreferences:
    """
    A partial update, with the same rule the companion's route follows: an
    absent field is left alone and a null one is cleared. That is what lets a
    dashboard offer "use my account name again" as a button rather than as an
    instruction to type your own name back in.
    """
    return await write_preferences(db, user, patch)
