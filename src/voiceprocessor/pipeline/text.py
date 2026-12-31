"""Text formatting for dictated captions; raw recognizer output stays available."""

import re

from rapidfuzz.distance import DamerauLevenshtein

from voiceprocessor.pipeline.vocabulary import ACTION_TERMS

_AUTO_COMMA = re.compile(r"(?<!\d),|,(?!\d)")
_SPOKEN_COMMA = re.compile(r"(?<![\w-])comma(?![\w-])", re.IGNORECASE)
_WORD = re.compile(r"(?<![\w'-])[a-zA-Z]+(?![\w'-])")
_ACTIONS = {word.split()[0] for word in ACTION_TERMS if word.split()[0].endswith("s")} | {
    "grabs", "picks", "drops", "sets", "slides", "shifts", "cuts", "folds", "adjusts",
    "removes", "brings", "keeps", "aligns", "presses", "passes", "carries",
    "repositions", "attaches", "detaches", "supports", "rests",
}
_COLORS = set("beige black blue brown gold green grey gray orange pink purple red silver white yellow".split())
_PROTECTED = set(
    "and end then hand hands left right both the this that these those one two three four five "
    "with from into onto over under near next before after above below while where there their "
    "cap caps part parts tip side edge piece pieces "
    "button buttons clip clips box boxes bag bags pin pins pen pens plate plates stick sticks "
    "ring rings string strings".split()
)
_CONTROLS = re.compile(
    r"^(?:literal|spell|replace|change|fix|edit|update|delete|remove|insert|select|go|jump|move|"
    r"stop|cancel|command|exit|undo|clear|submit|confirm|save|copy|swap|switch|start|show|hide|"
    r"end\s+(?:dictat\w*|typing|spell))\b", re.I
)


def _near_word(word: str, choices: set[str]) -> str:
    if len(word) < 5 or word in choices or word in _PROTECTED or word in _COLORS:
        return word
    matches = [candidate for candidate in choices if len(candidate) >= 5
               and DamerauLevenshtein.distance(word, candidate, score_cutoff=1) == 1]
    return matches[0] if len(matches) == 1 else word


def correct_dictation(text: str, vocabulary: list[str]) -> str:
    """Use neighbouring words to distinguish a conjunction from the noun 'end'."""
    if _CONTROLS.match(text.lstrip()):
        return text
    tokens = list(_WORD.finditer(text))
    words = [token.group().lower() for token in tokens]
    terms = {term.lower() for term in vocabulary if term.isascii() and term.isalpha()}
    objects = terms - _ACTIONS
    for i in range(1, len(words)):
        if not text[tokens[i-1].end():tokens[i].start()].isspace():
            continue
        previous = words[i-1]
        if previous in ("and", "end", "then", "hand", "hands") and words[i] not in terms:
            words[i] = _near_word(words[i], _ACTIONS)
        elif previous in ("the", "a", "an") and words[i] not in _ACTIONS:
            words[i] = _near_word(words[i], objects)

    for i, word in enumerate(words):
        if word not in ("end", "nd") or not i or i + 1 == len(words):
            continue
        following = words[i+1]
        if not text[tokens[i-1].end():tokens[i].start()].isspace():
            continue
        if not text[tokens[i].end():tokens[i+1].start()].isspace():
            continue
        previous = words[i-1]
        if previous in ("the", "an", "a", "this", "that", "one", "other", "each", "both", "to", "at",
                        "left", "right", "top", "bottom", "opposite", "free", "far", "near", "open",
                        "closed", "loose", "small", "large", "front", "back", "tail", "base"):
            continue
        if following in ("the", "a", "an", "its", "his", "her", "their", "it", "they", "he", "she"):
            # "holds the cup end the plate" vs. "at the end of the plate".
            if any(w in _ACTIONS for w in words[:i]) and previous not in _ACTIONS:
                words[i] = "and"
        elif following in _ACTIONS or following in ("then", "while") or (
            following in ("left", "right", "both") and i + 2 < len(words) and words[i+2] in ("hand", "hands")
        ) or (previous in _COLORS and following in _COLORS):
            words[i] = "and"

    for token, word in reversed(list(zip(tokens, words, strict=True))):
        original = token.group()
        if original.lower() == word:
            continue
        if original.isupper():
            word = word.upper()
        elif original[0].isupper():
            word = word.capitalize()
        text = text[:token.start()] + word + text[token.end():]
    return text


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
