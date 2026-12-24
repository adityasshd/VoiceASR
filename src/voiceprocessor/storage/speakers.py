from __future__ import annotations

import builtins
import json
import os
import re
from pathlib import Path
from threading import RLock

import numpy as np

from voiceprocessor.pipeline.interfaces import Audio
from voiceprocessor.pipeline.speaker import normalize

MAX_PROTOTYPES = 16


def validate_speaker_id(speaker_id: str) -> str:
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", speaker_id):
        raise ValueError("speaker_id must be 1–64 ASCII letters, digits, underscores or hyphens")
    return speaker_id


class SpeakerStore:
    """Atomic profiles protected across the shared inference worker threads."""

    def __init__(self, root: Path, max_speakers: int = 100) -> None:
        self.root = root
        self.max_speakers = max_speakers
        self._lock = RLock()
        root.mkdir(parents=True, exist_ok=True)

    def _path(self, speaker_id: str) -> Path:
        # Prefix avoids Windows reserved device names (e.g. CON, NUL).
        return self.root / f"speaker_{validate_speaker_id(speaker_id)}.json"

    def list(self) -> list[str]:
        with self._lock:
            return sorted(path.stem[8:] for path in self.root.glob("speaker_*.json"))

    def _load(self, speaker_id: str, model_id: str) -> dict[str, object]:
        path = self._path(speaker_id)
        if not path.is_file():
            raise KeyError(speaker_id)
        data: dict[str, object] = json.loads(path.read_text(encoding="utf-8"))
        if data["model_id"] != model_id:
            raise ValueError("Speaker model changed; re-enroll this speaker")
        return data

    def get(self, speaker_id: str, model_id: str) -> Audio:
        with self._lock:
            data = self._load(speaker_id, model_id)
            return normalize(np.asarray(data["embedding"], dtype=np.float32))

    def get_prototypes(self, speaker_id: str, model_id: str) -> builtins.list[Audio]:
        with self._lock:
            data = self._load(speaker_id, model_id)
            raw_list = data.get("embeddings")
            if isinstance(raw_list, builtins.list) and raw_list:
                return [normalize(np.asarray(item, dtype=np.float32)) for item in raw_list]
            return [normalize(np.asarray(data["embedding"], dtype=np.float32))]

    def get_other_prototypes(self, speaker_id: str, model_id: str) -> dict[str, builtins.list[Audio]]:
        with self._lock:
            others: dict[str, builtins.list[Audio]] = {}
            for other_id in self.list():
                if other_id == speaker_id:
                    continue
                try:
                    others[other_id] = self.get_prototypes(other_id, model_id)
                except (KeyError, ValueError, json.JSONDecodeError):
                    continue
            return others

    def save(
        self,
        speaker_id: str,
        vector: Audio,
        model_id: str,
        prototypes: builtins.list[Audio] | None = None,
        append: bool = False,
    ) -> int:
        with self._lock:
            path = self._path(speaker_id)
            if not path.exists() and len(self.list()) >= self.max_speakers:
                raise ValueError("Speaker profile limit reached")
            new_protos: builtins.list[Audio] = [normalize(item) for item in (prototypes or [vector])]
            if append and path.is_file():
                existing = self.get_prototypes(speaker_id, model_id)
                merged = (existing + new_protos)[-MAX_PROTOTYPES:]
            else:
                merged = new_protos[-MAX_PROTOTYPES:]
            mean_vector = normalize(np.mean(merged, axis=0))
            payload = json.dumps(
                {
                    "model_id": model_id,
                    "embedding": mean_vector.tolist(),
                    "embeddings": [proto.tolist() for proto in merged],
                }
            )
            temporary = path.with_suffix(".tmp")
            try:
                temporary.write_text(payload, encoding="utf-8")
                os.replace(temporary, path)
            finally:
                temporary.unlink(missing_ok=True)
            return len(merged)

    def delete(self, speaker_id: str) -> None:
        with self._lock:
            path = self._path(speaker_id)
            if not path.is_file():
                raise KeyError(speaker_id)
            path.unlink()
