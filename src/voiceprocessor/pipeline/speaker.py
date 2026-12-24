import hashlib
from pathlib import Path
from threading import Lock

import numpy as np

from voiceprocessor.pipeline.interfaces import Audio


def normalize(vector: Audio) -> Audio:
    vector = np.asarray(vector, dtype=np.float32)
    norm = float(np.linalg.norm(vector))
    if vector.ndim != 1 or not 1 <= vector.size <= 4096 or not np.isfinite(vector).all() or norm < 1e-8:
        raise ValueError("Invalid or empty speaker embedding")
    return vector / norm


class SherpaSpeakerEncoder:
    def __init__(self, path: Path, threads: int) -> None:
        import sherpa_onnx

        with path.open("rb") as model:
            self.model_id = hashlib.file_digest(model, "sha256").hexdigest()
        config = sherpa_onnx.SpeakerEmbeddingExtractorConfig(
            model=str(path), num_threads=threads, provider="cpu", debug=False
        )
        if not config.validate():
            raise ValueError("Invalid speaker model configuration")
        self.extractor = sherpa_onnx.SpeakerEmbeddingExtractor(config)
        self._lock = Lock()

    def embed(self, audio: Audio) -> Audio:
        # Share the small model across clients. Only this stage is locked;
        # independent clients can transcribe concurrently on the other workers.
        with self._lock:
            return self._embed(audio)

    def _embed(self, audio: Audio) -> Audio:
        stream = self.extractor.create_stream()
        stream.accept_waveform(sample_rate=16000, waveform=audio)
        stream.input_finished()
        if not self.extractor.is_ready(stream):
            raise ValueError("Not enough speech for speaker verification")
        return normalize(np.asarray(self.extractor.compute(stream), dtype=np.float32))
