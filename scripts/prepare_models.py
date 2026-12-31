"""Explicit, one-time online provisioning; the server never downloads models."""

import argparse
import json
import urllib.request
from pathlib import Path

from huggingface_hub import snapshot_download

SPEAKER = "3dspeaker_speech_campplus_sv_en_voxceleb_16k.onnx"
SPEAKER_URL = "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/" + SPEAKER
SILERO_VAD = "silero_vad_v5.onnx"
SILERO_VAD_URL = "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/" + SILERO_VAD
STREAMING_MODEL = "sherpa-onnx-streaming-zipformer-en-2023-06-26"
MOONSHINE_MODEL = "sherpa-onnx-moonshine-base-en-int8"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path, default=Path("models"))
    parser.add_argument("--backend", choices=["sherpa", "faster-whisper", "all"])
    parser.add_argument("--whisper", choices=["tiny.en", "base.en", "tiny", "base"])
    parser.add_argument("--moonshine", action="store_true", help="Also prepare the fast command model")
    parser.add_argument("--stt-only", action="store_true", help="Skip speaker model; for the standalone tuner")
    parser.add_argument(
        "--small-streaming", action="store_true", help="Use the older 20M model for comparison"
    )
    args = parser.parse_args()
    backend = args.backend or ("sherpa" if args.small_streaming else "faster-whisper")
    if args.small_streaming and (args.whisper or backend == "faster-whisper"):
        parser.error("--small-streaming requires the sherpa backend and cannot be combined with --whisper")
    args.directory.mkdir(parents=True, exist_ok=True)
    speaker = args.directory / SPEAKER
    if not args.stt_only and not speaker.is_file():
        temporary = speaker.with_suffix(".download")
        try:
            print(f"Downloading English CAM++ speaker model (~30 MB) to {speaker}")
            urllib.request.urlretrieve(SPEAKER_URL, temporary)
            if temporary.stat().st_size != 29_596_979:
                raise ValueError("Unexpected speaker model size; check the upstream release")
            temporary.replace(speaker)
        finally:
            temporary.unlink(missing_ok=True)
    vad = args.directory / SILERO_VAD
    if not args.stt_only and not vad.is_file():
        temporary = vad.with_suffix(".download")
        try:
            print(f"Downloading Silero VAD v5 (~2.3 MB) to {vad}")
            urllib.request.urlretrieve(SILERO_VAD_URL, temporary)
            if temporary.stat().st_size != 2_313_101:
                raise ValueError("Unexpected Silero VAD size; check the upstream release")
            temporary.replace(vad)
        finally:
            temporary.unlink(missing_ok=True)
    paths = {} if args.stt_only else {"speaker_model": str(speaker), "vad_model": str(vad)}
    if backend in ("sherpa", "all"):
        name = (
            "sherpa-onnx-streaming-zipformer-en-20M-2023-02-17" if args.small_streaming else STREAMING_MODEL
        )
        destination = args.directory / name
        suffix = "" if args.small_streaming else "-chunk-16-left-64"
        snapshot_download(
            f"csukuangfj/{name}",
            local_dir=destination,
            allow_patterns=[
                f"encoder-epoch-99-avg-1{suffix}.int8.onnx",
                f"decoder-epoch-99-avg-1{suffix}.onnx",
                f"joiner-epoch-99-avg-1{suffix}.int8.onnx",
                "tokens.txt",
            ],
            max_workers=2,
        )
        paths["streaming_model"] = str(destination)
    if backend in ("faster-whisper", "all"):
        name = args.whisper or "tiny.en"
        destination = args.directory / f"whisper-{name}"
        required = ["config.json", "model.bin", "tokenizer.json", "vocabulary.txt"]
        if not all((destination / filename).is_file() for filename in required):
            snapshot_download(
                f"Systran/faster-whisper-{name}",
                local_dir=destination,
                allow_patterns=[*required, "vocabulary.*", "preprocessor_config.json"],
                max_workers=2,
            )
        paths["whisper_model"] = str(destination)
    if args.moonshine:
        from voiceprocessor.pipeline.stt import MoonshineSTT

        destination = args.directory / MOONSHINE_MODEL
        if not MoonshineSTT.available(destination):
            snapshot_download(
                f"csukuangfj/{MOONSHINE_MODEL}",
                local_dir=destination,
                allow_patterns=[*MoonshineSTT.files, "LICENSE"],
                max_workers=2,
            )
        paths["moonshine_model"] = str(destination)
    print(json.dumps(paths, indent=2))
    print("Models prepared. Runtime will load only these local files. Set .env paths if customized.")


if __name__ == "__main__":
    main()
