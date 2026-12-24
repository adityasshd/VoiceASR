"""Inspect current PyPI files for CPython 3.12 Windows x64 wheels; no installs."""

import json
import re
import urllib.request

PACKAGES = [
    "numpy",
    "webrtcvad-wheels",
    "sherpa-onnx",
    "sherpa-onnx-core",
    "faster-whisper",
    "ctranslate2",
    "av",
    "onnxruntime",
    "rapidfuzz",
    "psutil",
]


def compatible(name: str) -> bool:
    if name.endswith("-py3-none-any.whl") or name.endswith("-py3-none-win_amd64.whl"):
        return True
    match = re.search(r"-cp(\d+)-(cp312|abi3)-win_amd64\.whl$", name)
    return bool(match and (match[1] == "312" or match[2] == "abi3" and 37 <= int(match[1]) <= 312))


def main() -> None:
    missing = []
    for package in PACKAGES:
        with urllib.request.urlopen(f"https://pypi.org/pypi/{package}/json", timeout=30) as response:
            metadata = json.load(response)
        wheels = [file["filename"] for file in metadata["urls"] if compatible(file["filename"])]
        print(json.dumps({"package": package, "version": metadata["info"]["version"], "wheels": wheels}))
        if not wheels:
            missing.append(package)
    if missing:
        raise SystemExit(f"Missing compatible wheels: {missing}")


if __name__ == "__main__":
    main()
