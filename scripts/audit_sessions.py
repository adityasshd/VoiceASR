"""Summarize saved voice-lab events without treating expected_phrase as ground truth."""

import argparse
import json
from collections import Counter
from pathlib import Path
from statistics import median


def summarize(path: Path) -> dict:
    rows = json.loads(path.read_text(encoding="utf-8"))
    events = [row["result"] for row in rows]
    finals = [event for event in events if event["type"] == "final_result"]
    rejected = [event for event in events if event["type"] == "rejected"]

    def span(values):
        return {"min": min(values), "median": median(values), "max": max(values)} if values else None

    return {
        "file": str(path),
        "events": len(events),
        "types": dict(Counter(event["type"] for event in events)),
        "rejections": dict(Counter(event.get("detail", "unspecified") for event in rejected)),
        "final_intents": dict(Counter(event["intent"] for event in finals)),
        "final_similarity": span(
            [event["similarity"] for event in finals if event.get("similarity") is not None]
        ),
        "final_metrics": {
            key: span([event["metrics"][key] for event in finals])
            for key in ("stt_ms", "rss_mb", "buffered_audio_ms")
        },
        "comparisons_present": sum(row.get("comparison") is not None for row in rows),
        "contexts": list({json.dumps(row.get("context", {}), sort_keys=True) for row in rows}),
        "finals": [
            {key: event.get(key) for key in ("transcript", "intent", "similarity", "audio_signal", "metrics")}
            for event in finals
        ],
        "rejected_signals": [
            {
                key: event.get(key)
                for key in ("detail", "similarity", "speech_ms", "speech_rms_dbfs", "metrics")
            }
            for event in rejected
        ],
        "limitation": "No recorded audio or verified speaker/transcript labels; this is not an accuracy benchmark.",
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("files", nargs="+", type=Path)
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    reports = [summarize(path) for path in args.files]
    if args.report:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps(reports, indent=2), encoding="utf-8")
    for report in reports:
        print(
            json.dumps(
                {
                    key: value
                    for key, value in report.items()
                    if key not in ("finals", "contexts", "rejected_signals")
                },
                indent=2,
            )
        )


if __name__ == "__main__":
    main()
