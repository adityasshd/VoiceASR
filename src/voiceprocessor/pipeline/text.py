"""Text formatting for dictated captions; raw recognizer output stays available."""

import re

_AUTO_COMMA = re.compile(r"(?<!\d),|,(?!\d)")
_SPOKEN_COMMA = re.compile(r"(?<![\w-])comma(?![\w-])", re.IGNORECASE)


def format_dictation(text: str, *, auto_commas: bool = False) -> str:
    if auto_commas:
        return text
    # A pause is not a requested comma. Preserve numeric separators and turn
    # the standalone spoken punctuation instruction into an explicit comma.
    # Do this only on dictation payloads, never literal/spelling commands.
    cleaned = _AUTO_COMMA.sub(" ", text)
    cleaned = _SPOKEN_COMMA.sub(",", cleaned)
    cleaned = re.sub(r"[ \t]+", " ", cleaned)
    cleaned = re.sub(r" +([,.;:!?])", r"\1", cleaned)
    return cleaned.strip()
