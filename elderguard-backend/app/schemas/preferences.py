"""
The settings a person chose, on the wire.

─────────────────────────────────────────────────────────────────────────────
⚠ THIS IS WHERE THE "NO FREE TEXT" RULE GETS ITS FIRST EXCEPTION, AND THE
EXCEPTION IS NARROW.

`schemas/companion.py` opens by saying no free text crosses this boundary. That
rule is about a specific harm: the companion holds a transcript of somebody's
home and this service holds their health record, and a `note` field would let
the two be joined into a record neither side was built for and nobody agreed
to.

`preferred_name` is not that. It is identity — the same kind of thing
`display_name` already crosses this boundary outbound, and it arrives because
somebody said "call me Amma" to a device with no screen. Refusing it would
mean the one feature a voice-only companion most obviously owes its user could
only be set from a dashboard they do not have.

So it is accepted, and it is fenced: stripped, length-capped, and rejected
outright if it contains a control character or a line break. Everything else
in this file is a number in a range or a token from a closed set, which is the
shape the rest of the seam already keeps.
─────────────────────────────────────────────────────────────────────────────
"""

import re
import unicodedata
from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

#: A pace outside this is not a preference, it is a typo. The bound mirrors the
#: clamp in the companion's `setPace` — which stays authoritative, because the
#: reason for it (below 0.6 the voice drags enough to sound broken, above 1.4 it
#: stops being restful) is a fact about a TTS voice this service never hears.
PACE_MIN = 0.6
PACE_MAX = 1.4

#: A BCP-47 SHAPE, not a whitelist. Which languages can actually be SPOKEN is
#: the companion's speakability gate, that list lives in its config and it
#: moves — a second copy here would be the one that goes stale, and a service
#: rejecting a language the companion had just learned to speak is worse than
#: one that stores a tag the companion then declines for itself.
_BCP47 = re.compile(r"^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$")

#: IANA zone names: "Asia/Kolkata", "UTC". Shape only, for the same reason.
_IANA = re.compile(r"^[A-Za-z][A-Za-z0-9+_-]*(?:/[A-Za-z0-9+._-]+){0,2}$")

MAX_NAME = 80


def _clean_name(value: str) -> str:
    """
    A name, or a refusal that says which rule it broke.

    Control characters are rejected rather than stripped. A name arriving with
    a newline in it did not come from somebody saying their name, and quietly
    repairing it would store something the user never chose while telling the
    caller everything was fine.
    """
    cleaned = value.strip()
    if not cleaned:
        raise ValueError("a name cannot be blank")
    if len(cleaned) > MAX_NAME:
        raise ValueError(f"a name is at most {MAX_NAME} characters")
    if any(unicodedata.category(ch) in ("Cc", "Cf", "Zl", "Zp") for ch in cleaned):
        raise ValueError("a name cannot contain control characters or line breaks")
    return cleaned


class AgentPreferences(BaseModel):
    """
    Everything the companion is allowed to know it was told.

    ⚠ NO HEALTH DATA HERE EITHER, and for a sharper reason than on
    `CompanionContext`: this object is not merely read at session open, it is
    rendered into the system prompt as standing instructions. Whatever is in it
    shapes every sentence the device says, not just the ones it might volunteer.
    """

    model_config = ConfigDict(extra="forbid")

    preferred_name: str | None = None
    pronouns: str | None = None
    preferred_language: str | None = None
    timezone: str | None = None
    speech_pace: float | None = None
    response_length: Literal["brief", "normal"] | None = None
    memory_enabled: bool = True
    #: When any of this last changed. The dashboard shows it, so somebody can
    #: tell "I never set that" from "I set it and it was overwritten".
    updated_at: datetime | None = None


class AgentPreferencesPatch(BaseModel):
    """
    A partial update. ABSENT AND NULL ARE DIFFERENT, deliberately.

    Absent means "leave it alone". Null means "clear it" — which is how a
    person un-sets a preferred name and goes back to being called by the name
    on their account. Collapsing the two would make it impossible to ever undo
    a setting through this API, so the service writes `exclude_unset=True` and
    this model refuses fields it does not name.
    """

    model_config = ConfigDict(extra="forbid")

    preferred_name: str | None = None
    pronouns: str | None = Field(default=None, max_length=32)
    preferred_language: str | None = None
    timezone: str | None = None
    speech_pace: float | None = Field(default=None, ge=PACE_MIN, le=PACE_MAX)
    response_length: Literal["brief", "normal"] | None = None
    memory_enabled: bool | None = None

    @field_validator("preferred_name")
    @classmethod
    def _name(cls, value: str | None) -> str | None:
        return None if value is None else _clean_name(value)

    @field_validator("pronouns")
    @classmethod
    def _pronouns(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("pronouns cannot be blank — omit the field, or send null to clear it")
        if any(unicodedata.category(ch) in ("Cc", "Cf", "Zl", "Zp") for ch in cleaned):
            raise ValueError("pronouns cannot contain control characters or line breaks")
        return cleaned

    @field_validator("preferred_language")
    @classmethod
    def _language(cls, value: str | None) -> str | None:
        if value is None:
            return None
        if not _BCP47.match(value.strip()):
            raise ValueError("not a BCP-47 language tag")
        return value.strip()

    @field_validator("timezone")
    @classmethod
    def _timezone(cls, value: str | None) -> str | None:
        if value is None:
            return None
        if not _IANA.match(value.strip()):
            raise ValueError("not an IANA timezone name")
        return value.strip()
