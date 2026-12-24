from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field

VOICE_PROTOCOL_VERSION = 2

VocabularyTerm = Annotated[str, Field(max_length=40, pattern=r"^[a-zA-Z][a-zA-Z '-]{0,39}$")]


class SpeechContext(BaseModel):
    model_config = ConfigDict(extra="forbid")
    active: list[VocabularyTerm] = Field(default_factory=list, max_length=40)
    video: list[VocabularyTerm] = Field(default_factory=list, max_length=24)
    personal: list[VocabularyTerm] = Field(default_factory=list, max_length=12)

    def ranked_terms(self) -> list[dict[str, Any]]:
        ranked: dict[str, dict[str, Any]] = {}
        for source, score in (("active", 10), ("video", 3), ("personal", 1)):
            for term in getattr(self, source):
                word = " ".join(term.lower().split())
                if word and word not in ranked:
                    ranked[word] = {"term": word, "source": source, "score": score}
        return sorted(ranked.values(), key=lambda item: -item["score"])

    def hotwords(self) -> str:
        words = []
        size = 0
        for item in self.ranked_terms():
            word = str(item["term"])
            if size + len(word) + 2 > 800:
                break
            words.append(word)
            size += len(word) + 2
        return ", ".join(words)


class StreamConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")
    token: str | None = Field(None, max_length=512)
    speaker_id: str | None = Field(None, pattern=r"^[A-Za-z0-9_-]{1,64}$")
    sample_rate: Literal[16000] = 16000
    channels: Literal[1] = 1
    mode: Literal["command", "dictation"] = "command"
    context_id: int = Field(0, strict=True, ge=0, le=2**53 - 1)
    endpointing: Literal["auto", "manual"] = "auto"
    vocabulary: SpeechContext = Field(default_factory=SpeechContext)


class ModeControl(BaseModel):
    model_config = ConfigDict(extra="forbid")
    type: Literal["mode"]
    mode: Literal["command", "dictation"]
    context_id: int = Field(0, strict=True, ge=0, le=2**53 - 1)
    endpointing: Literal["auto", "manual"] = "auto"
    vocabulary: SpeechContext | None = None


class Metrics(BaseModel):
    buffered_audio_ms: float = 0
    denoise_ms: float = 0
    vad_ms: float = 0
    speaker_ms: float = 0
    stt_ms: float = 0
    intent_ms: float = 0
    total_ms: float = 0
    rss_mb: float = 0


class IntentResult(BaseModel):
    intent: str
    confidence: float = Field(ge=0, le=1)
    entities: dict[str, Any] = Field(default_factory=dict)
    response: dict[str, Any] = Field(default_factory=dict)


class FinalResult(IntentResult):
    type: Literal["final_result"] = "final_result"
    transcript: str
    audio_end_ms: int
    mode: Literal["command", "dictation"] = "command"
    context_id: int = 0
    recognizer: Literal["primary", "fast_command"] = "primary"
    context_terms: list[dict[str, Any]] = Field(default_factory=list)
    speaker_id: str | None = None
    similarity: float | None = None
    speaker_threshold: float | None = None
    speaker_checks: list[dict[str, Any]] = Field(default_factory=list)
    audio_signal: dict[str, int | float] = Field(default_factory=dict)
    metrics: Metrics
