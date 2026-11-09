"""
What the companion sends and is sent back.

SEPARATE FROM `schemas/telemetry.py` BECAUSE THE CALLER IS DIFFERENT IN KIND.
Those schemas are a device's contract: a batch of points, an event id, a
motion state. This is a conversation's contract — one reading at a time, said
out loud by a person, with no event id because there is no stream.

⚠ NO FREE TEXT CROSSES THIS BOUNDARY. The companion has a transcript of
somebody's home conversation and this service has a database of their health.
Joining the two would create a record neither side was built to hold and
nobody agreed to. So a reading is numbers and a closed set of tokens; what the
person actually said stays where it was said.
"""

from datetime import UTC, datetime
from enum import StrEnum
from typing import Annotated, Literal
from uuid import UUID

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, model_validator

from app.models.telemetry import AlertStatus, AlertType
from app.schemas.preferences import AgentPreferences
from app.schemas.telemetry import check_blood_pressure


def _assume_utc(value: datetime) -> datetime:
    """
    A stored time with no zone, read as the UTC it was written in.

    `DateTime(timezone=True)` is honoured by Postgres and ignored by SQLite, so
    on SQLite every time comes back naive — the same fact `_recently_alerted`
    in telemetry_service handles the same way. Sent naive, it is not merely
    imprecise: JavaScript's `Date.parse` reads an ISO time with no offset as
    the RECEIVER's local time, so a companion running in India aged every
    reading by five and a half hours. Found by running the real client against
    the real service; neither side's tests could see it.
    """
    return value.replace(tzinfo=UTC) if value.tzinfo is None else value


#: A time that always goes out with its offset.
UtcDatetime = Annotated[datetime, AfterValidator(_assume_utc)]


class GlucoseContext(StrEnum):
    """
    When the sugar reading was taken, which changes what it means.

    A CLOSED SET, NOT A SENTENCE. "Before breakfast" is the one piece of
    context that makes a glucose number readable at all, and it is worth
    carrying — but as a token the companion maps a phrase onto, never as the
    phrase itself.
    """

    FASTING = "fasting"
    AFTER_MEAL = "after_meal"
    UNSPECIFIED = "unspecified"


class SelfReportedVital(BaseModel):
    """
    One reading, as a person said it.

    `recorded_at` is optional and defaults at the service, because somebody
    saying "my sugar was one thirty this morning" has given a number and a
    vagueness, and inventing a precise timestamp for it would be worse than
    recording when they said it.
    """

    # EXTRA FIELDS ARE REFUSED, NOT IGNORED, which is not pydantic's default.
    # A `note` field arriving here and being silently dropped looks identical
    # to one being stored, and the whole point of this boundary is that what
    # somebody said stays on the companion's side of it. A caller sending
    # something this schema does not name should be told so.
    model_config = ConfigDict(extra="forbid")

    recorded_at: datetime | None = None
    heart_rate_bpm: float | None = Field(default=None, ge=20, le=250)
    spo2_percent: float | None = Field(default=None, ge=50, le=100)
    temperature_c: float | None = Field(default=None, ge=25, le=45)
    systolic_mmhg: float | None = Field(default=None, ge=50, le=260)
    diastolic_mmhg: float | None = Field(default=None, ge=30, le=160)
    glucose_mgdl: float | None = Field(default=None, ge=20, le=700)
    glucose_context: GlucoseContext = GlucoseContext.UNSPECIFIED

    @model_validator(mode="after")
    def require_something(self) -> "SelfReportedVital":
        if all(
            getattr(self, field) is None
            for field in (
                "heart_rate_bpm",
                "spo2_percent",
                "temperature_c",
                "systolic_mmhg",
                "diastolic_mmhg",
                "glucose_mgdl",
            )
        ):
            raise ValueError("at least one reading is required")
        # The same rule the stored schema holds, called rather than restated —
        # this model used to be the weaker of the two, so a lone systolic
        # passed here and raised a 500 while building the row.
        check_blood_pressure(self.systolic_mmhg, self.diastolic_mmhg)
        return self


class VitalRead(BaseModel):
    """One stored reading, on the way back out."""

    recorded_at: UtcDatetime
    heart_rate_bpm: float | None
    spo2_percent: float | None
    temperature_c: float | None
    systolic_mmhg: float | None
    diastolic_mmhg: float | None
    glucose_mgdl: float | None
    #: "device", "self_reported", "csv_upload". The companion says which when
    #: it reads one back — "you told me" and "your band measured" are not
    #: interchangeable sentences to say to somebody.
    source: str


class FallSeen(BaseModel):
    """
    That a fall was detected, and when. Nothing about how sure anybody was.

    The detector's probability stays in the row's `raw_payload`, where somebody
    evaluating the detector can find it. It is not here because this object is
    rendered into a language model's prompt, and "0.97" beside the word "fall"
    is an invitation to tell somebody they probably fell.
    """

    recorded_at: UtcDatetime
    source: str


class HealthSnapshot(BaseModel):
    """
    The newest reading of each kind, and the newest fall, within a window.

    ⚠ THIS IS NOT `CompanionContext`, AND THE SEPARATION IS THE DESIGN. Context
    is fetched once, cached for the session, and stays free of health data. This
    is fetched separately, only by a deployment that switched it on
    (`VITALS_SNAPSHOT_IN_PROMPT` on the companion), and rendered into the prompt
    as reference with standing instructions not to raise it. See
    docs/adr/0014-health-snapshot-in-prompt.md.

    `rows` are `VitalRead`s so the companion expands them with the same code
    that reads `/vitals` back — one parser, one allow-list. A row can appear for
    more than one metric (a band sends pulse and oxygen together) and appears
    once.

    NO JUDGEMENT CROSSES HERE: no band, no direction, no alert, no status. The
    one place a reading is judged is `ml_eval_service`, and what follows from it
    is a question asked in reviewed copy — not a field a model can quote.
    """

    generated_at: datetime
    max_age_hours: int
    rows: list[VitalRead]
    last_fall: FallSeen | None


class VitalsAccepted(BaseModel):
    stored: bool
    device_id: UUID
    #: True when this reading fell outside a band and raised an alert. The
    #: companion does NOT use this to say anything about the reading; it exists
    #: so the caller can stop polling and open its ladder immediately.
    alerted: bool


class CompanionAlert(BaseModel):
    id: UUID
    device_id: UUID
    alert_type: AlertType
    status: AlertStatus
    source: str
    details: dict
    created_at: datetime


class OwnedAlert(CompanionAlert):
    """
    An alert with the person it belongs to attached.

    THE COMPANION HAS NO LIST OF USERS. It learns a uid when a device says
    hello, so a per-uid feed can only ever surface alerts for somebody already
    in a conversation — and the reading that raised the alert came off a band,
    which does not need the companion device to be switched on. Without this,
    an out-of-range reading for somebody whose device is unplugged would sit in
    the table unread, which is the case that most deserves a phone call.
    """

    uid: UUID


class CompanionDevice(BaseModel):
    """
    Whose device this is, for a companion checking a device token.

    TWO IDS AND NOTHING ELSE. The companion has already verified the token's
    signature itself; what it cannot know from the token is who the device
    belongs to NOW, because the token was signed at pairing and is good for a
    year. `uid` is the owner as of this request, and a device that is revoked,
    unpaired or unknown is not returned at all — see `resolve_device`.
    """

    device_id: UUID
    uid: UUID


class AlertAck(BaseModel):
    """
    What the companion learned by asking.

    `acknowledged` means somebody answered and the ladder is over.
    `resolved` means it is finished with — the ladder ran out, or the family
    was told, and this alert should stop suppressing the next one.
    """

    status: Literal[AlertStatus.ACKNOWLEDGED, AlertStatus.RESOLVED]


class ContextIdentity(BaseModel):
    """
    Who the companion is talking to. Mirrors `JsonContext["identity"]`.

    `preferred_name` and `display_name` are both here and are not the same
    field. One is the name on the account; the other is what they asked to be
    called, which may be a relationship rather than a name at all. The
    companion prefers the second and falls back to the first, and it needs both
    to be able to do that.
    """

    display_name: str
    preferred_name: str | None = None
    pronouns: str | None = None
    #: A hint for the opening turn only, never a lock — the speakability gate
    #: still has the last word on what can be spoken.
    locale_hint: str | None = None
    timezone: str | None = None


class CompanionContext(BaseModel):
    """
    `JsonContext` from shared/src/domain/types.ts, as much of it as this
    service actually knows.

    ⚠ IT CARRIES NO HEALTH DATA, AND THAT IS THE WHOLE DESIGN OF IT. This
    object is read straight into the model's prompt at the top of a session, so
    anything here is something the companion may bring up unprompted. A
    `history` of "anomaly: heart rate 195" would produce a device that opens
    the conversation by telling an eighty-year-old their pulse was alarming
    yesterday. Vitals are readable through the tool when asked, and — only in a
    deployment that opted in — through `HealthSnapshot`, a separate call with
    its own rules; the alert path speaks its own reviewed copy. Keeping them
    out of THIS object is what lets that opt-in be one switch rather than a
    promise every caller of context has to keep.

    `entitlements` is empty because this service has no such concept. No tool
    in the companion sets `requires_entitlement` today, so an empty list gates
    nothing; if one ever does, this is where the answer will have to come from.

    `preferences` is the one part of this payload the person chose themselves,
    and it is why the no-health-data rule above matters more rather than less:
    the rest of this object is read at session open, but preferences are
    rendered into the system prompt as standing instructions on every turn.
    """

    uid: str
    fetched_at: datetime
    identity: ContextIdentity
    entitlements: list[dict] = Field(default_factory=list)
    preferences: AgentPreferences = Field(default_factory=AgentPreferences)
