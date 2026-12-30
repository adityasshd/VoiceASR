"""Stateless command recognition for TargetJS.js's annotation voice router.

Caption edits, selection, dictation mode and clip validity belong to the browser.
The server extracts intent/slots and returns the command for that existing router.
Fuzzy matching is limited to a small set of navigation/playback commands.
"""

import re
from typing import Any

from rapidfuzz import fuzz, process

from voiceprocessor.schemas import IntentResult

ALIASES: dict[str, tuple[str, str]] = {}

def _aliases(intent: str, action: str, *phrases: str) -> None:
    for phrase in phrases:
        ALIASES[phrase] = (intent, action)


_aliases("next_clip", "next", "next clip", "next")
_aliases("previous_clip", "previous", "previous clip", "prev clip", "prev", "back")
_aliases("next_marked", "next-flagged", "next marked", "next flagged")
_aliases(
    "previous_marked",
    "previous-flagged",
    "previous marked",
    "prev marked",
    "previous flagged",
)
_aliases(
    "confirm_clip",
    "confirm",
    "confirm",
    "confirmed",
    "confirm clip",
    "check and next",
    "done clip",
)
_aliases("submit_or_confirm", "submit-or-confirm", "submit")
_aliases("submit_task", "submit-task", "submit task", "submit batch", "submit labels")
_aliases(
    "cancel_confirm",
    "cancel-confirm",
    "cancel confirm",
    "cancel control",
    "unlock",
    "unlock clip",
)
_aliases("save_draft", "save", "save draft", "save")
_aliases("playback", "play", "play", "pause", "resume")
_aliases("replay", "replay", "replay", "play again")
_aliases("loop", "loop", "loop", "toggle loop")
_aliases("faster", "faster", "faster", "speed up")
_aliases("slower", "slower", "slower", "slow down")
_aliases("step_forward", "step", "step forward", "forward")
_aliases("step_back", "backstep", "step back", "step backward", "backward")
_aliases(
    "fullscreen",
    "fullscreen",
    "fullscreen",
    "full screen",
    "toggle fullscreen",
    "exit fullscreen",
)
_aliases("undo", "undo", "undo", "remove last")
_aliases("clear_caption", "clear-caption", "clear caption")
_aliases("swap_hands", "swap-hands", "swap hands", "switch hands")
_aliases(
    "command_mode",
    "command-mode",
    "stop dictate",
    "command mode",
    "cancel",
    "end dictate",
)
_aliases("stop_listening", "mic-off", "stop listening", "mic off")
_aliases("tutorial", "tutorial", "start tutorial", "open tutorial")
_aliases(
    "native_error",
    "error",
    "native error",
    "return clip",
    "report clip error",
    "mark clip error",
)
_aliases("movement_size", "field", "small", "large", "small movement", "large movement")
_aliases("multiple_actions", "field", "multiple actions", "toggle multiple actions")
_aliases(
    "error_type",
    "error-type",
    "no valid action",
    "idle",
    "out of frame",
    "unclear",
    "blurry",
    "image quality",
    "poor quality",
    "other error",
)
_aliases(
    "description_navigation",
    "descriptions",
    "next description",
    "previous description",
    "marked descriptions",
    "copy description",
    "go to selected description",
)
_aliases("suggestion_navigation", "suggestions", "next suggestion", "previous suggestion")
_aliases("cursor_move", "cursor", "next word", "previous word", "go to start", "go to end")
_aliases("undo", "undo", "undo last", "delete last", "cut last")
_aliases("clear_caption", "clear-caption", "clear all")
_aliases("swap_hands", "swap-hands", "swap", "swap hand", "switch hand")
_aliases("stop_listening", "mic-off", "voice off")
_aliases("command_mode", "command-mode", "exit mode")
for _verb in ("done", "stop", "end", "exit"):
    _aliases("command_mode", "command-mode", *(
        f"{_verb} {noun}" for noun in ("dictate", "dictating", "dictation", "typing")
    ))

# Specific syntax precedes generic edits so hand/description/suggestion payloads
# cannot be silently interpreted as unscoped replacements.
RULES: list[tuple[str, re.Pattern[str]]] = [
    (
        "reverse_action",
        re.compile(
            r"reverse (?:the )?(?:(?P<hand>left|right|both|each) hands? )?"
            r"(?:(?P<index>\w+) )?action(?: number (?P<number>\w+)| for (?P<qualifier>.+))?",
            re.I,
        ),
    ),
    (
        "reverse_action",
        re.compile(r"reverse (?:the )?action (?:in|on|of) (?:the )?(?P<hand>left|right|both) hands?", re.I),
    ),
    (
        "select_hand",
        re.compile(r"select (?:on )?(?:the )?(?P<hand>left|right|both) hands?", re.I),
    ),
    (
        "goto_clip",
        re.compile(r"(?:go to clip|goto clip|clip) (?P<number>[\w -]+)", re.I),
    ),
    ("goto_clip", re.compile(r"(?P<number>\w+) clip", re.I)),
    ("set_speed", re.compile(r"(?:playback )?speed (?P<rate>[\w. ]+)", re.I)),
    ("set_scene", re.compile(r"scene (?P<text>.+)", re.I)),
    (
        "panel",
        re.compile(
            r"(?P<operation>toggle|show|hide|open|close) (?P<panel>captions?|(?:timeline )?scale|suggestions|descriptions?|commands)",
            re.I,
        ),
    ),
    ("suggestion_tab", re.compile(r"(?P<category>actions|objects|texts) tab", re.I)),
    ("select_description", re.compile(r"select description (?P<number>[\w -]+)", re.I)),
    (
        "reuse_description",
        re.compile(
            r"(?:replace|use|copy|insert|append) .*(?:description|hands?).*(?:previous|one before it|clip .+|selected).*",
            re.I,
        ),
    ),
    (
        "reuse_description",
        re.compile(r"append previous (?P<hand>left|right|both) hands?", re.I),
    ),
    (
        "copy_hand",
        re.compile(
            r"copy (?P<source_hand>left|right)(?: hand)? to (?P<destination_hand>left|right)(?: hand)?",
            re.I,
        ),
    ),
    (
        "copy_hand",
        re.compile(
            r"replace (?P<destination_hand>left|right) hand actions with (?P<source_hand>left|right) hand actions",
            re.I,
        ),
    ),
    (
        "copy_hand",
        re.compile(
            r"replace (?:the |my )?(?P<destination_hand>left|right) hand with (?:the |my )?(?P<source_hand>left|right) hand",
            re.I,
        ),
    ),
    (
        "hand_field_edit",
        re.compile(
            r"(?:change|fix|replace|update) (?:the |my )?(?P<hand>left|right) hand (?P<field_spec>.+?) (?:to|with) (?P<value>.+)",
            re.I,
        ),
    ),
    (
        "hand_field_edit",
        re.compile(
            r"(?:change|fix|replace|update) (?:the )?(?P<field>action|object) in (?:the |my )?(?P<hand>left|right) hand (?P<field_spec>.+?) (?:to|with) (?P<value>.+)",
            re.I,
        ),
    ),
    (
        "hand_edit",
        re.compile(
            r"(?P<operation>add|remove|cut|delete|shorten|edit|update|rewrite) (?:the |my )?(?P<hand>left|right|both)(?: hands?)?(?: (?P<text>.+))?",
            re.I,
        ),
    ),
    (
        "hand_cursor",
        re.compile(
            r"(?P<position>start of|end of|go to|append to) (?P<hand>left|right|both) hands?",
            re.I,
        ),
    ),
    (
        "hand_dictation",
        re.compile(r"(?P<hand>left|right|both) hands?(?: (?P<text>.+))?", re.I),
    ),
    (
        "insert_suggestion",
        re.compile(
            r"(?:insert )?(?P<category>suggestion|action|object)(?: (?P<number>\d+|[a-z]+))?(?: at (?P<position>start|end)(?: of (?P<hand>left|right) hand)?)?",
            re.I,
        ),
    ),
    (
        "replace_suggestion",
        re.compile(
            r"replace (?P<target>.+?) with (?P<category>suggestion|object|action) (?P<number>[\w -]+)",
            re.I,
        ),
    ),
    (
        "replace_range",
        re.compile(r"replace from (?P<start>.+?) to (?P<end>.+?)(?: with (?P<value>.+))?", re.I),
    ),
    (
        "replace_text",
        re.compile(
            r"(?:replace|change|fix|update) (?P<all>all )?(?P<target>.+?) (?:with|to) (?P<value>.+)",
            re.I,
        ),
    ),
    (
        "replace_pending",
        re.compile(r"(?:replace|change|fix|update) (?:all )?(?P<target>.+?) (?:with|to)", re.I),
    ),
    (
        "insert_text",
        re.compile(r"insert (?P<text>.+?) (?P<position>before|after) (?P<target>.+)", re.I),
    ),
    (
        "insert_text",
        re.compile(
            r"insert (?P<text>.+?) at (?P<position>start|end)(?: of (?P<hand>left|right|both) hands?)?",
            re.I,
        ),
    ),
    (
        "select_range",
        re.compile(r"(?:select|highlight|pick|find) (?:from )?(?P<start>.+?) to (?P<end>.+)", re.I),
    ),
    ("select_text", re.compile(r"(?:select|highlight|pick|find) (?P<target>.+)", re.I)),
    ("cursor_move", re.compile(r"(?P<position>before|after) (?P<target>.+)", re.I)),
    ("cursor_move", re.compile(
        r"(?P<position>go to|move to|jump to|cursor at|cursor to) (?P<target>.+)", re.I
    )),
    (
        "delete_range",
        re.compile(r"(?:cut|drop|delete|remove) (?:from )?(?P<start>.+?) to (?P<end>.+)", re.I),
    ),
    (
        "delete_text",
        re.compile(r"(?:cut|drop|delete|remove)(?: (?P<target>.+))?", re.I),
    ),
    ("error_type", re.compile(r"(?:mark )?error(?: (?P<error_type>.+))?", re.I)),
    ("spell", re.compile(r"spell (?P<letters>.+)", re.I)),
    ("literal", re.compile(r"literal (?P<text>.+)", re.I)),
    (
        "dictate",
        re.compile(r"(?:dictate|append|type|start typing|insert)(?: (?P<text>.+))?", re.I),
    ),
]

NUMBERS = dict(
    zip(
        "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(),
        range(20),
        strict=False,
    )
)
NUMBERS.update(
    dict(
        zip(
            "twenty thirty forty fifty sixty seventy eighty ninety".split(),
            range(20, 100, 10),
            strict=False,
        )
    )
)
NUMBERS.update(
    dict(
        zip(
            "first second third fourth fifth sixth seventh eighth ninth tenth".split(),
            range(1, 11),
            strict=False,
        )
    )
)
NUMBERS["forth"] = 4


def _repair_command_prefix(command: str) -> str:
    """Repair common en-IN ASR prefix/tail mishearings without touching free-text payloads."""
    if re.match(r"^(?:literal|spell|dictate|append|type|start typing|scene)\b", command, re.I):
        return command
    # Stutters in command syntax only: repeated words in a caption target or
    # replacement ("very very small") are meaningful and must survive.
    repaired = re.sub(r"^(?:re-?move|remo|removed)\b", "remove", command, flags=re.I)
    repaired = re.sub(
        r"^(replace|change|fix|update|select|highlight|pick|find|remove|delete|cut|drop|edit|rewrite|add)"
        r"(?:\s+\1)+\b", r"\1", repaired, flags=re.I,
    )
    repaired = re.sub(r"^(?:the|they|we|you|a|to|re|he|she|it)\s+(?:re-?)?move\b", "remove", repaired, flags=re.I)
    repaired = re.sub(
        r"^(?:the|they|we|you|to)\s+(remove|delete|replace|select|cut|drop|fix|change|edit|update|rewrite)\b",
        r"\1",
        repaired,
        flags=re.I,
    )
    repaired = re.sub(r"^place\s+(?=.+?\s+with\s+.+)", "replace ", repaired, flags=re.I)
    repaired = re.sub(r"^(?:the|they|we|a|to|re)\s+places?(?:\s+is)?\b", "replace", repaired, flags=re.I)
    repaired = re.sub(r"^head\s+(left|right)\s+hands?$", r"add \1 hand", repaired, flags=re.I)
    repaired = re.sub(
        r"^(?:i\s+did|and\s+it|add\s+it|at\s+it)\s+(?=(?:the\s+)?(?:left|right|both)\b)",
        "edit ",
        repaired,
        flags=re.I,
    )
    repaired = re.sub(r"^(?:aband|a\s+band|happened)\b", "append", repaired, flags=re.I)
    repaired = re.sub(
        r"^(?:it|state|paid|date|it's)\s+(?=(?:the\s+)?(?:left|right|both)\s+hands?$)",
        "edit ", repaired, flags=re.I,
    )
    repaired = re.sub(
        r"^(?:add\s+it|and\s+it|edit)\s+"
        r"(?=(?:out\s+of\s+frame|idle|unclear|image\s+quality|multiple\s+actions?|no\s+valid\s+action)$)",
        "error ", repaired, flags=re.I,
    )
    repaired = re.sub(r"^(?:(?:move|go|jump|cursor)(?:\s+to)?\s+)?beforehand$", "before and", repaired, flags=re.I)
    repaired = re.sub(r"^(?:pull\s+the|holy|whole)\s+screen$", "full screen", repaired, flags=re.I)
    repaired = re.sub(
        r"^(?:swep|sweatpants|slap\s+hands?|swap\s+(?:bands?|and))$",
        "swap hands",
        repaired,
        flags=re.I,
    )
    repaired = re.sub(
        r"^(?:short\s+(?:and|in|on|an)|shot\s+(?:in|on|and)|shorted|shortening)\s+(?=(?:the\s+)?(?:left|right|both)\b)",
        "shorten ",
        repaired,
        flags=re.I,
    )
    repaired = re.sub(
        r"^((?:edit|update|rewrite|change|replace|fix|add|remove|delete|cut|drop|select|shorten|go\s+to|move\s+to|jump\s+to|focus)\s+(?:the\s+)?(?:left|right))\s+(?:and|then|end)$",
        r"\1 hand",
        repaired,
        flags=re.I,
    )
    repaired = re.sub(r"^(left|right)\s+(?:and|then)$", r"\1 hand", repaired, flags=re.I)
    # Repair a fused separator only in an otherwise complete replacement.
    if re.match(r"^(?:replace|change|fix|update)\b", repaired, re.I) and not re.search(
        r"\b(?:with|to)\b", repaired, re.I
    ):
        repaired = re.sub(
            r"\s+with(holds?|places?|push(?:es)?|pulls?|moves?|lifts?|puts?)$",
            r" with \1", repaired, flags=re.I,
        )
    return repaired


def spoken_number(value: str) -> int | None:
    if value.isdigit():
        return int(value)
    parts = value.lower().replace("-", " ").split()
    if len(parts) == 1:
        return NUMBERS.get(parts[0])
    if len(parts) == 2 and NUMBERS.get(parts[0], 0) >= 20 and 0 < NUMBERS.get(parts[1], 100) < 10:
        return NUMBERS[parts[0]] + NUMBERS[parts[1]]
    return None


class IntentEngine:
    def parse(self, transcript: str) -> IntentResult:
        command = re.sub(r"\s+", " ", transcript.strip().strip(".,!?;:")).strip()
        command = re.sub(
            r"^(?:(?:please|okay|ok|all right|alright|um+|uh+|ah+|er+|erm|hmm+|hey|well|so|now|just|yeah|yes)"
            r"[.,!?;:\s]+)+", "", command, flags=re.I,
        )
        command = re.sub(
            r"^(literal|spell|dictate|append|type|start typing|scene)[.,!?;:]+\s*",
            r"\1 ",
            command,
            flags=re.I,
        )
        if not re.match(r"^(?:literal|spell|dictate|append|type|start typing|scene)\b", command, re.I):
            command = re.sub(r"\b(left|right|both)-(hands?)\b", r"\1 \2", command, flags=re.I)
            command = re.sub(r"\bre-move\b", "remove", command, flags=re.I)
            command = re.sub(r"(?:(?<!\d)\.|(?<=\d)\.(?!\d)|[,!?;:])+", " ", command)
            command = re.sub(r"\s+", " ", command).strip()
        command = _repair_command_prefix(command)
        lower = command.lower()
        # ASR may use the British spelling for this exact, non-destructive
        # workflow command. Keep the transcript intact; route the known command.
        if lower == "save draught":
            command, lower = "save draft", "save draft"
        # Whole selection commands only. Never rewrite arbitrary dictation,
        # edit payloads, or guess between left/right when the side is unclear.
        hand_selection = re.fullmatch(r"select\s*(?:the )?(left|right|write|rite) (hand|and)", lower)
        corrected_hand = False
        if hand_selection:
            hand = "right" if hand_selection[1] in ("right", "write", "rite") else "left"
            canonical = f"select {hand} hand"
            corrected_hand = lower != canonical
            command, lower = canonical, canonical
        if re.fullmatch(r"select (?:the )?(?:light|[a-z]+ric) (?:hand|and)", lower):
            return self._unknown(command)
        if lower in ALIASES:
            intent, action = ALIASES[lower]
            return self._result(intent, command, {"action": action}, 1.0)
        # Scope only commands whose tail syntax denotes hand scope. Keep the
        # original command intact for the client's context-dependent router.
        scoped = re.fullmatch(r"(?:in|on) (?:the )?(left|right|both) hands? (.+)", command, re.I)
        tail = re.fullmatch(
            r"((?:select|highlight|pick|find|cut|drop|delete|remove|replace|change|fix|update|before|after|insert) .+) "
            r"(?:in|on) (?:the )?(left|right|both) hands?",
            command,
            re.I,
        )
        if tail and re.search(r"\b(?:held|holding)$", tail[1], re.I):
            tail = None
        if tail and any(
            pattern.fullmatch(command) for intent, pattern in RULES if intent == "hand_field_edit"
        ):
            tail = None  # An explicit hand edit owns its entire replacement payload.
        scope = None
        candidate = command
        if scoped:
            scope, candidate = scoped.group(1).lower(), scoped.group(2)
        elif tail:
            candidate, scope = tail.group(1), tail.group(2).lower()
        for intent, pattern in RULES:
            match = pattern.fullmatch(candidate)
            if not match:
                continue
            entities: dict[str, Any] = {
                key: value.strip() for key, value in match.groupdict().items() if value is not None
            }
            if scope:
                entities["hand"] = scope
            for key in (
                "hand",
                "source_hand",
                "destination_hand",
                "field",
                "category",
                "operation",
                "position",
            ):
                if key in entities:
                    entities[key] = entities[key].lower()
            if intent == "reverse_action":
                if scope and match.groupdict().get("hand"):
                    return self._unknown(command)
                if "index" in entities:
                    if "number" in entities or "qualifier" in entities:
                        return self._unknown(command)
                    entities["number"] = entities.pop("index")
                if "number" in entities:
                    ordinal = re.fullmatch(r"(\d+)(?:st|nd|rd|th)", entities["number"], re.I)
                    if ordinal:
                        entities["number"] = ordinal[1]
            if intent == "hand_field_edit":
                spec = entities["field_spec"]
                if entities.get("field"):
                    entities["field_spec"] = f"{entities['field']} {spec}"
                else:
                    field = re.match(r"(?:(?P<index>[\w-]+) )?(?P<field>action|object)\b", spec, re.I)
                    if not field:
                        return self._unknown(command)
                    entities["field"] = field["field"].lower()
                    if field["index"]:
                        index = spoken_number(field["index"])
                        if not index:
                            return self._unknown(command)
                        entities["index"] = index
                old = re.search(r"\bfrom (.+?)(?: occurrence ([\w -]+))?$", spec, re.I)
                if old:
                    entities["target"] = old[1]
                    if old[2]:
                        entities["occurrence"] = spoken_number(old[2])
                qualifier = re.search(r"\bfor (.+)$", spec, re.I)
                if qualifier:
                    entities["qualifier"] = qualifier[1]
            if "number" in entities:
                number = spoken_number(entities["number"])
                maximum = 99 if intent == "reverse_action" else 9999
                if number is None or not 1 <= number <= maximum:
                    return self._unknown(command)
                entities["number"] = number
            if intent == "set_speed":
                rate = {
                    "half": 0.5,
                    "normal": 1.0,
                    "one": 1.0,
                    "two": 2.0,
                    "zero point five": 0.5,
                    "zero point seven five": 0.75,
                    "one point two five": 1.25,
                    "one point five": 1.5,
                    "one and a half": 1.5,
                }.get(entities["rate"].lower())
                try:
                    rate = rate if rate is not None else float(entities["rate"])
                except ValueError:
                    return self._unknown(command)
                if rate not in (0.5, 0.75, 1, 1.25, 1.5, 2):
                    return self._unknown(command)
                entities["rate"] = rate
            return self._result(intent, command, entities, 0.90 if corrected_hand else 0.98)
        safe = [
            "next clip",
            "previous clip",
            "play",
            "pause",
            "replay",
            "step forward",
            "step back",
        ]
        # Never fuzzy-match submission, confirmation, deletion or edit payloads.
        if len(lower.split()) <= 2:
            best = process.extractOne(lower, safe, scorer=fuzz.ratio, score_cutoff=88)
            if best:
                intent, action = ALIASES[best[0]]
                return self._result(intent, best[0], {"action": action}, best[1] / 100)
        return self._unknown(command)

    @staticmethod
    def _result(intent: str, command: str, entities: dict[str, Any], confidence: float) -> IntentResult:
        # Emit forms understood by the DOM router; acoustic wording stays in
        # FinalResult.transcript. Rebuild syntax only, preserving payload text.
        if intent == "copy_hand":
            command = f"copy {entities['source_hand']} hand to {entities['destination_hand']} hand"
        elif intent == "reverse_action":
            hand = entities.get("hand")
            scope = f"{hand} hand{'s' if hand == 'both' else ''} " if hand else ""
            command = f"reverse {scope}action"
            if "number" in entities:
                command += f" number {entities['number']}"
            if "qualifier" in entities:
                command += f" for {entities['qualifier']}"
        elif intent == "hand_field_edit":
            spec = str(entities["field_spec"])
            command = f"change {entities['hand']} hand {spec} to {entities['value']}"
        elif intent == "hand_edit":
            hand = f"{entities['hand']} hand" + ("s" if entities["hand"] == "both" else "")
            text = f" {entities['text']}" if entities.get("text") else ""
            command = f"{entities['operation']} {hand}{text}"
        return IntentResult(
            intent=intent,
            confidence=confidence,
            entities=entities,
            response={"action": "route_command", "command": command},
        )

    @staticmethod
    def _unknown(command: str) -> IntentResult:
        return IntentResult(
            intent="unknown",
            confidence=0,
            response={"action": "none", "command": command},
        )
