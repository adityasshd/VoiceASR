# Clip vocabulary hints (userscript 1.1.1)

The userscript sends a bounded vocabulary to the local server during the
handshake, mode/clip changes and speech-start refresh. Active caption text is
read from the current editor, falling back to its caption cache. Other terms
come only from non-error clips in the current video. Personal terms come from
the existing account-specific correction store: only corrections confirmed on
at least two distinct clips, with no negative evidence, qualify. A person's
history is never added to another person's vocabulary.

The server deduplicates case-insensitively and assigns priority scores:

| Source | Score | Browser term cap |
| --- | ---: | ---: |
| Active clip | 10 | 24 |
| Other captions in the video | 3 | 12 |
| Confirmed personal corrections | 1 | 8 |

The strongest source wins for duplicates. The server builds at most 800
characters of contextual hotwords, in priority order, then adds its ordinary
command/action vocabulary from `pipeline/vocabulary.py`, followed by optional
`.env` additions, up to a combined 1600-character bound. Terms are deduplicated
case-insensitively and never truncated inside a word. Browser terms are
short English words; common hand headings and function words are excluded.
Server validation also bounds list counts and term lengths.

Whisper receives these hotwords for each transcription call. Shared model
settings are not mutated. With nonempty context, the fast command recognizer
is bypassed because it cannot consume these hints. This can increase latency
for short commands that previously used Moonshine. Clients without vocabulary
retain the original fast-command behavior. The optional streaming backend does
not support these Whisper hints.

These scores control ordering and the hint budget. They are **not numerical
logit boosts or calibrated probabilities**: Whisper's hotword mechanism provides
a soft vocabulary bias, and may still recognize "possess" instead of "pushes".
There is no automatic possess-to-pushes replacement and no restriction to known
caption words; new dictated words remain possible. Command grammar and caption
target checks still determine whether an edit can execute.

`LOCAL_RESULT` includes `context_terms` with term, source and priority score,
along with the actual decoder transcript and returned command. This makes it
possible to verify that "pushes" was supplied as an active-clip hint. Actual
accuracy improvement needs comparison on identical labeled microphone audio.

Restart VoiceProcessor and install userscript 1.1.1 together. Protocol v2 remains
backward compatible for older clients; `/health` advertises
`voice_context_version: 1` so the new script can detect an outdated server.

## Command-word variants (userscript 1.1.2)

The server now accepts additional command forms already supported by the DOM
router. The decoder's syntax hints include these related command words alongside
the configured vocabulary, independently of clip-specific terms.

| Forms | Behavior |
| --- | --- |
| select / highlight / pick / find | Select text or a range |
| replace / change / fix / update … with … | Replace text |
| delete / remove / cut / drop | Delete text or a range |
| edit / update / rewrite left or right hand | Edit that hand section |
| undo last / delete last / cut last | Undo the preceding edit |
| clear all | Clear the caption |
| swap / swap hand / switch hand | Swap hand sections |
| done typing / end dictation / exit dictation | Return to command mode |
| voice off | Stop listening |
| jump to / move to / cursor at [text] | Move to matching caption text |
| replace [text] with | Select the target, then request replacement dictation |

Known prefix repairs also cover exact forms such as "it left hand", "add it out
of frame", "replace cup withholds", and "move to beforehand". Repair rules are
bounded by command grammar and leave literal/dictation/scene payloads alone.
Repeated-word cleanup is now limited to leading command stutters in both server
and browser: "replace replace cup with very very small bowl" preserves both
instances of "very" in the replacement. Arbitrary caption targets are not
rewritten using these command-word aliases.
