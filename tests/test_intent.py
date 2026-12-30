import pytest

from voiceprocessor.pipeline.intent import IntentEngine


@pytest.mark.parametrize(("text", "command", "entities"), [
    ("reverse action", "reverse action", {}),
    ("Reverse left hand action", "reverse left hand action", {"hand": "left"}),
    ("reverse the right hand second action", "reverse right hand action number 2", {"hand": "right", "number": 2}),
    ("reverse action in both hands", "reverse both hands action", {"hand": "both"}),
    ("reverse each hand action", "reverse each hand action", {"hand": "each"}),
    ("reverse left hand action for the cup", "reverse left hand action for the cup",
     {"hand": "left", "qualifier": "the cup"}),
])
def test_reverse_action(text, command, entities):
    result = IntentEngine().parse(text)
    assert result.intent == "reverse_action"
    assert result.entities == entities
    assert result.response == {"action": "route_command", "command": command}


@pytest.mark.parametrize("text", [
    "reverse left hand zero action", "reverse left hand first action for cup",
    "in right hand reverse left hand action", "reverse left hand action number 100",
])
def test_ambiguous_reverse_action_is_rejected(text):
    assert IntentEngine().parse(text).intent == "unknown"


@pytest.mark.parametrize("text,intent,command", [
    ("highlight silver strips", "select_text", "highlight silver strips"),
    ("highlight from cup to table", "select_range", "highlight from cup to table"),
    ("update cup with mug", "replace_text", "update cup with mug"),
    ("replace cup with", "replace_pending", "replace cup with"),
    ("well so now please update cup with mug", "replace_text", "update cup with mug"),
    ("it left hand", "hand_edit", "edit left hand"),
    ("state right hand", "hand_edit", "edit right hand"),
    ("add it out of frame", "error_type", "error out of frame"),
    ("edit image quality", "error_type", "error image quality"),
    ("replace cup withholds", "replace_text", "replace cup with holds"),
    ("move to beforehand", "cursor_move", "before and"),
    ("jump to silver strips", "cursor_move", "jump to silver strips"),
    ("undo last", "undo", "undo last"),
    ("delete last", "undo", "delete last"),
    ("clear all", "clear_caption", "clear all"),
    ("switch hand", "swap_hands", "switch hand"),
    ("end dictation", "command_mode", "end dictation"),
    ("done typing", "command_mode", "done typing"),
    ("voice off", "stop_listening", "voice off"),
    ("in left hand highlight cup", "select_text", "in left hand highlight cup"),
])
def test_userscript_command_variants_are_accepted_by_the_server(text, intent, command):
    result = IntentEngine().parse(text)
    assert result.intent == intent
    assert result.response == {"action": "route_command", "command": command}


@pytest.mark.parametrize("prefix", ["literal", "dictate", "type", "scene", "append"])
def test_command_like_words_inside_free_text_are_not_repaired(prefix):
    payload = "the move very very small cup withholds"
    result = IntentEngine().parse(f"{prefix} {payload}")
    assert result.entities["text"] == payload


def test_only_leading_command_stutters_are_collapsed():
    result = IntentEngine().parse("replace replace very very small cup with very very large bowl")
    assert result.entities["target"] == "very very small cup"
    assert result.entities["value"] == "very very large bowl"


def test_related_word_repairs_do_not_guess_arbitrary_caption_targets():
    result = IntentEngine().parse("replace possess with places")
    assert result.entities["target"] == "possess"
    result = IntentEngine().parse("replace cup with the move left hand")
    assert result.entities["value"] == "the move left hand"
    assert IntentEngine().parse("we could submit later").intent == "unknown"


@pytest.mark.parametrize(
    "command,intent,entities",
    [
        ("Please next clip!", "next_clip", {"action": "next"}),
        ("go to clip twenty three", "goto_clip", {"number": 23}),
        ("fourth clip", "goto_clip", {"number": 4}),
        ("select left hand", "select_hand", {"hand": "left"}),
        (
            "change right hand object from comb to brush",
            "hand_field_edit",
            {"hand": "right", "value": "brush"},
        ),
        (
            "change action in left hand from hold to lift",
            "hand_field_edit",
            {"hand": "left", "value": "lift"},
        ),
        ("copy left hand to right hand", "copy_hand", {"source_hand": "left", "destination_hand": "right"}),
        ("replace right hand actions with left hand actions", "copy_hand", {"source_hand": "left"}),
        ("use left hand from clip 2", "reuse_description", {}),
        ("replace description with previous", "reuse_description", {}),
        (
            "in left hand replace cup with mug",
            "replace_text",
            {"hand": "left", "target": "cup", "value": "mug"},
        ),
        ("select cup in right hand", "select_text", {"hand": "right", "target": "cup"}),
        ("select from cup to table", "select_range", {"start": "cup", "end": "table"}),
        ("remove from cup to table", "delete_range", {"start": "cup", "end": "table"}),
        ("insert red before cup", "insert_text", {"text": "red", "target": "cup"}),
        ("insert action two at end of left hand", "insert_suggestion", {"number": 2, "hand": "left"}),
        ("replace cup with object three", "replace_suggestion", {"number": 3}),
        ("scene a Wooden Table", "set_scene", {"text": "a Wooden Table"}),
        ("literal Very Very Small", "literal", {"text": "Very Very Small"}),
        ("spell Papa Oscar Tango", "spell", {"letters": "Papa Oscar Tango"}),
        ("speed 1.5", "set_speed", {"rate": 1.5}),
        ("error out of frame", "error_type", {"error_type": "out of frame"}),
        ("show commands", "panel", {"panel": "commands"}),
        ("objects tab", "suggestion_tab", {"category": "objects"}),
        ("submit task", "submit_task", {"action": "submit-task"}),
        ("submit", "submit_or_confirm", {"action": "submit-or-confirm"}),
        ("next clp", "next_clip", {"action": "next"}),
    ],
)
def test_targetjs_commands(command, intent, entities):
    result = IntentEngine().parse(command)
    assert result.intent == intent
    assert result.confidence > 0.8
    assert result.response["action"] == "route_command"
    for key, value in entities.items():
        assert result.entities[key] == value


@pytest.mark.parametrize(
    "text", ["", "we could submit later", "submt task", "delet caption", "speed 4", "clip many"]
)
def test_unknown_and_dangerous_fuzzy_commands_are_not_actions(text):
    result = IntentEngine().parse(text)
    assert result.intent == "unknown"
    assert result.response["action"] == "none"


def test_hand_field_slots_preserve_payload_and_extract_occurrence():
    result = IntentEngine().parse("change left hand object from Comb occurrence two to Brush")
    assert result.entities["target"] == "Comb"
    assert result.entities["value"] == "Brush"
    assert result.entities["occurrence"] == 2
    assert result.entities["field"] == "object"
    result = IntentEngine().parse("change right hand second action to lift")
    assert result.entities["index"] == 2
    assert IntentEngine().parse("speed one point five").entities["rate"] == 1.5


def test_save_draft_homophone_routes_a_command_the_browser_understands():
    result = IntentEngine().parse("SAVE DRAUGHT")
    assert result.intent == "save_draft"
    assert result.response["command"] == "save draft"


@pytest.mark.parametrize(
    "text,hand",
    [
        ("SELECT RIGHT AND", "right"),
        ("SELECTRITE HAND", "right"),
        ("select write hand", "right"),
        ("select left and", "left"),
    ],
)
def test_observed_hand_selection_homophones_preserve_side(text, hand):
    result = IntentEngine().parse(text)
    assert result.intent == "select_hand" and result.entities["hand"] == hand
    assert result.response["command"] == f"select {hand} hand"


@pytest.mark.parametrize("text", ["SELECT LIGHT AND", "SELECTRIC HAND", "SELECT LIGHT HAND"])
def test_ambiguous_hand_does_not_select_arbitrary_text_or_guess_side(text):
    assert IntentEngine().parse(text).response["action"] == "none"


def test_hand_corrections_do_not_rewrite_edit_or_literal_payloads():
    result = IntentEngine().parse("literal select write hand")
    assert result.entities["text"] == "select write hand"
    result = IntentEngine().parse("change left hand object from cup to right and")
    assert result.entities["value"] == "right and"
    scene = IntentEngine().parse("scene a cup in right hand")
    assert scene.intent == "set_scene" and scene.entities["text"] == "a cup in right hand"


@pytest.mark.parametrize(
    "command,intent,entities",
    [
        ("the place right hand with left hand", "copy_hand", {"source_hand": "left", "destination_hand": "right"}),
        ("the move right hand", "hand_edit", {"operation": "remove", "hand": "right"}),
        (
            "change right hand object from comb with brush",
            "hand_field_edit",
            {"hand": "right", "target": "comb", "value": "brush"},
        ),
        (
            "change the object in my right hand from a comb to a brush",
            "hand_field_edit",
            {"hand": "right", "field": "object", "value": "a brush"},
        ),
    ],
)
def test_en_in_repairs_and_natural_hand_field_edit_variants(command, intent, entities):
    result = IntentEngine().parse(command)
    assert result.intent == intent
    for key, value in entities.items():
        assert result.entities[key] == value


@pytest.mark.parametrize(
    "text",
    [
        "change the right hand object from comb to brush.",
        "change the object in my right hand from comb to brush",
        "change object in the right hand from comb to brush",
        "Change Object in my right hand from comb to brush",
    ],
)
def test_natural_hand_field_edits(text):
    result = IntentEngine().parse(text)
    assert result.intent == "hand_field_edit"
    assert result.entities["hand"] == "right"
    assert result.entities["field"] == "object"
    assert result.entities["target"] == "comb"
    assert result.entities["value"] == "brush"
    assert result.response["command"] == "change right hand object from comb to brush"


def test_natural_hand_field_edit_preserves_articles():
    result = IntentEngine().parse("change the object in my right hand from a comb to a brush")
    assert result.intent == "hand_field_edit"
    assert result.entities["target"] == "a comb"
    assert result.entities["value"] == "a brush"
    assert result.response["command"] == "change right hand object from a comb to a brush"


def test_reverse_hand_copy_is_canonicalized_for_the_browser_router():
    result = IntentEngine().parse("replace my right hand with the left hand")
    assert result.intent == "copy_hand"
    assert result.response["command"] == "copy left hand to right hand"


def test_hand_edit_canonicalization_preserves_caption_payload():
    result = IntentEngine().parse("update my left hand Holds a Blue and Silver coil")
    assert result.response["command"] == "update left hand Holds a Blue and Silver coil"


def test_natural_edit_target_cannot_change_the_explicit_field():
    result = IntentEngine().parse("change the object in my right hand from an action figure to a Blue coil")
    assert result.entities["field"] == "object"
    assert result.entities["target"] == "an action figure"
    assert result.response["command"] == "change right hand object from an action figure to a Blue coil"


@pytest.mark.parametrize(
    "prefix,intent",
    [
        ("literal", "literal"),
        ("dictate", "dictate"),
        ("scene", "set_scene"),
        ("left hand", "hand_dictation"),
    ],
)
def test_hand_scope_does_not_strip_content(prefix, intent):
    result = IntentEngine().parse(f"{prefix} a cup in right hand")
    assert result.intent == intent
    assert result.entities["text"] == "a cup in right hand"


def test_held_hand_is_part_of_selection_target():
    result = IntentEngine().parse("select the cup held in right hand")
    assert result.entities["target"] == "the cup held in right hand"
    assert "hand" not in result.entities


def test_explicit_hand_edit_keeps_hand_and_complete_value():
    result = IntentEngine().parse("change left hand object from cup to a brush in right hand")
    assert result.intent == "hand_field_edit"
    assert result.entities["hand"] == "left"
    assert result.entities["value"] == "a brush in right hand"


@pytest.mark.parametrize(
    "text,operation,hand",
    [
        ("remove the right hand", "remove", "right"),
        ("update the left hand", "update", "left"),
        ("edit my right hand", "edit", "right"),
    ],
)
def test_natural_hand_edits_do_not_fall_through_to_text_deletion(text, operation, hand):
    result = IntentEngine().parse(text)
    assert result.intent == "hand_edit"
    assert result.entities["operation"] == operation
    assert result.entities["hand"] == hand


def test_natural_hand_edit_rule_preserves_text_deletion_and_literal_payloads():
    result = IntentEngine().parse("remove the cup in right hand")
    assert result.intent == "delete_text"
    assert result.entities["target"] == "the cup"
    assert result.entities["hand"] == "right"
    result = IntentEngine().parse("literal remove the right hand")
    assert result.entities["text"] == "remove the right hand"


@pytest.mark.parametrize(
    "text",
    [
        "Replace right hand with the left hand.",
        "replace the right hand with my left hand",
    ],
)
def test_natural_whole_hand_replacement_is_copy(text):
    result = IntentEngine().parse(text)
    assert result.intent == "copy_hand"
    assert result.entities["source_hand"] == "left"
    assert result.entities["destination_hand"] == "right"


@pytest.mark.parametrize(
    "transcript,intent,command,entities",
    [
        ("Update, left hand.", "hand_edit", "update left hand", {"operation": "update", "hand": "left"}),
        ("Update. Left hand.", "hand_edit", "update left hand", {"operation": "update", "hand": "left"}),
        ("Update, left-hand!", "hand_edit", "update left hand", {"operation": "update", "hand": "left"}),
        ("Select, left hand.", "select_hand", "select left hand", {"hand": "left"}),
        ("Next, clip.", "next_clip", "Next clip", {"action": "next"}),
        (
            "In left hand, replace cup with mug.",
            "replace_text",
            "In left hand replace cup with mug",
            {"hand": "left", "target": "cup", "value": "mug"},
        ),
        (
            "Change, right hand, object, from comb, to brush.",
            "hand_field_edit",
            "change right hand object from comb to brush",
            {"hand": "right", "field": "object", "target": "comb", "value": "brush"},
        ),
        (
            "place blue blocks with blue batteries",
            "replace_text",
            "replace blue blocks with blue batteries",
            {"target": "blue blocks", "value": "blue batteries"},
        ),
        ("Okay, update, left hand.", "hand_edit", "update left hand", {"operation": "update", "hand": "left"}),
        ("Speed, 1.5.", "set_speed", "Speed 1.5", {"rate": 1.5}),
    ],
)
def test_whisper_internal_punctuation_is_cleaned_for_commands(transcript, intent, command, entities):
    result = IntentEngine().parse(transcript)
    assert result.intent == intent
    assert result.response["action"] == "route_command"
    assert result.response["command"] == command
    for key, value in entities.items():
        assert result.entities[key] == value


def test_whisper_comma_after_free_text_keyword_preserves_payload_commas():
    lit = IntentEngine().parse("Literal, red bowl, small spoon.")
    assert lit.intent == "literal"
    assert lit.entities["text"] == "red bowl, small spoon"
    dic = IntentEngine().parse("Dictate, holds a cup, places it down.")
    assert dic.intent == "dictate"
    assert dic.entities["text"] == "holds a cup, places it down"


@pytest.mark.parametrize("text,hand", [("Right then", "right"), ("left and", "left")])
def test_bare_hand_then_and_repairs_for_moonshine(text, hand):
    res = IntentEngine().parse(text)
    assert res.intent == "hand_dictation"
    assert res.entities["hand"] == hand
    assert res.response["command"].lower() == f"{hand} hand"


@pytest.mark.parametrize(
    "text,intent,command",
    [
        ("re-move left hand", "hand_edit", "remove left hand"),
        ("removed left hand", "hand_edit", "remove left hand"),
        ("removed blue cup", "delete_text", "remove blue cup"),
        ("remo right hand", "hand_edit", "remove right hand"),
    ],
)
def test_remove_asr_variants_are_repaired_without_touching_literal(text, intent, command):
    res = IntentEngine().parse(text)
    assert res.intent == intent
    assert res.response == {"action": "route_command", "command": command}
    lit = IntentEngine().parse(f"literal {text}")
    assert lit.intent == "literal"
    assert lit.entities["text"] == text
