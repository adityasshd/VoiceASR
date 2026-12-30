"""Built-in annotation vocabulary, independent of per-PC environment settings."""

COMMAND_TERMS = (
    "left hand", "right hand", "both hands", "next clip", "previous clip", "save draft",
    "confirm", "submit", "undo", "play", "pause", "replay", "shorten", "swap hands", "clear caption",
    "replace", "change", "fix", "update", "edit", "rewrite", "select", "highlight", "pick", "find",
    "delete", "remove", "cut", "drop", "add", "copy", "swap", "switch", "dictate", "append", "type",
    "literal", "spell", "before", "after", "with", "undo last", "clear all", "command mode",
    "end dictation", "stop listening", "reverse action",
)
ACTION_TERMS = (
    "hold", "holds", "holding", "pick up", "picks up", "put", "puts", "place", "places",
    "move", "moves", "lift", "lifts", "take", "takes", "touch", "touches", "push", "pushes",
    "pull", "pulls", "turn", "turns", "rotate", "rotates", "grip", "grips", "grasp", "grasps",
    "release", "releases", "open", "opens", "close", "closes", "insert", "inserts",
)


def merge_hotwords(*sources: str, limit: int = 1600) -> str:
    terms: list[str] = []
    seen: set[str] = set()
    length = 0
    for source in sources:
        for value in source.split(","):
            term = " ".join(value.split())
            key = term.casefold()
            if not term or key in seen:
                continue
            cost = len(term) + (2 if terms else 0)
            if length + cost > limit:
                continue
            terms.append(term)
            seen.add(key)
            length += cost
    return ", ".join(terms)


CORE_HOTWORDS = merge_hotwords(", ".join(COMMAND_TERMS), ", ".join(ACTION_TERMS))
# Keep editing commands out of the caption prompt. Clip terms are added per request.
DICTATION_HOTWORDS = "left hand, right hand, both hands, and, and then"
