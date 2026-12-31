// ==UserScript==
// @name         Labour Voice - Interactive Tutorial
// @namespace    labour-keyboard
// @version      1.0.0
// @description  Optional practice quests for the Labour Voice annotation userscript.
// @match        http://120.79.192.226/workspace/label*
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @run-at       document-idle
// ==/UserScript==

(() => {
    'use strict';

    // Install alongside TargetJS.v1.1.6.js. The host supplies the live command
    // grammar, keyboard mappings and microphone without a second audio stream.
    const TUTORIAL_REVISION = 1;
    const TUTORIAL_STORAGE_KEY = 'labour.voice.tutorial.completedRev.v1';

    const style = document.createElement('style');
    style.id = 'labour-practice-style';
    style.textContent = `
        /* --- Interactive Game Tutorial Mode (v1.0) --- */
        .la-tut-root {
            position: fixed; inset: 0; z-index: 2147483640;
            pointer-events: auto; font: 500 13px/1.45 system-ui, -apple-system, sans-serif;
            color: #f8fafc;
        }
        .la-tut-root[hidden] { display: none !important; }
        .la-tut-backdrop {
            position: fixed; inset: 0;
            background: radial-gradient(circle at 50% 42%, rgb(15 23 42 / 72%), rgb(2 6 23 / 88%));
            backdrop-filter: blur(3px);
        }
        .la-tut-spotlight {
            position: fixed; z-index: 2147483641; pointer-events: none;
            border-radius: 10px; border: 2px solid #38bdf8;
            box-shadow: 0 0 0 4px rgb(56 189 248 / 28%), 0 0 26px rgb(56 189 248 / 75%);
            animation: la-tut-glow 1.5s ease-in-out infinite;
            transition: top 220ms ease, left 220ms ease, width 220ms ease, height 220ms ease;
        }
        .la-tut-spotlight[hidden] { display: none !important; }
        .la-tut-spotlight-tag {
            position: absolute; top: calc(100% + 8px); left: 50%; transform: translateX(-50%);
            padding: 2px 9px; border-radius: 999px; white-space: nowrap;
            background: #0284c7; color: #fff; font: 700 11px/1.3 system-ui, sans-serif;
            box-shadow: 0 4px 12px rgb(0 0 0 / 45%);
        }
        @keyframes la-tut-glow {
            0%, 100% { box-shadow: 0 0 0 3px rgb(56 189 248 / 28%), 0 0 18px rgb(56 189 248 / 65%); }
            50% { box-shadow: 0 0 0 7px rgb(56 189 248 / 42%), 0 0 32px rgb(56 189 248 / 95%); }
        }
        .la-tut-card {
            position: fixed; z-index: 2147483642;
            left: 50%; top: 52%; transform: translate(-50%, -50%);
            width: min(740px, calc(100vw - 24px)); max-height: calc(100vh - 36px);
            display: flex; flex-direction: column; overflow: hidden;
            border-radius: 16px; border: 1px solid rgb(56 189 248 / 45%);
            background: linear-gradient(165deg, #0f172a 0%, #111827 58%, #0b1324 100%);
            box-shadow: 0 24px 64px rgb(0 0 0 / 72%), inset 0 1px 0 rgb(255 255 255 / 8%);
        }
        .la-tut-top {
            display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
            padding: 11px 15px; border-bottom: 1px solid rgb(148 163 184 / 18%);
            background: rgb(15 23 42 / 92%);
        }
        .la-tut-level-pill {
            padding: 3px 10px; border-radius: 999px;
            background: linear-gradient(90deg, #0284c7, #6366f1);
            color: #fff; font: 800 11px/1.3 system-ui, sans-serif; letter-spacing: .04em; text-transform: uppercase;
        }
        .la-tut-xp-wrap {
            flex: 1 1 160px; display: flex; align-items: center; gap: 8px; min-width: 150px;
        }
        .la-tut-xp-bar {
            flex: 1; height: 8px; border-radius: 999px; overflow: hidden;
            background: rgb(51 65 85 / 85%); border: 1px solid rgb(148 163 184 / 22%);
        }
        .la-tut-xp-fill {
            height: 100%; width: 0%; border-radius: 999px;
            background: linear-gradient(90deg, #38bdf8, #34d399, #fbbf24);
            transition: width 320ms cubic-bezier(.22, 1, .36, 1);
        }
        .la-tut-xp-label {
            font: 700 11.5px/1 system-ui, sans-serif; color: #fde68a; white-space: nowrap;
            font-variant-numeric: tabular-nums;
        }
        .la-tut-streak {
            padding: 2px 8px; border-radius: 999px; font: 700 11px/1.3 system-ui, sans-serif;
            background: rgb(245 158 11 / 18%); border: 1px solid rgb(251 191 36 / 45%); color: #fde68a;
        }
        .la-tut-close {
            margin-left: auto; width: 28px; height: 28px; border-radius: 8px;
            border: 1px solid #475569; background: #1e293b; color: #e2e8f0;
            font: 700 16px/1 system-ui, sans-serif; cursor: pointer;
        }
        .la-tut-close:hover { background: #334155; color: #fff; }
        .la-tut-map {
            display: flex; align-items: center; justify-content: center; gap: 6px; flex-wrap: wrap;
            padding: 8px 14px; background: rgb(2 6 23 / 42%);
            border-bottom: 1px solid rgb(148 163 184 / 12%);
        }
        .la-tut-node {
            width: 24px; height: 24px; border-radius: 999px; padding: 0;
            display: inline-flex; align-items: center; justify-content: center;
            border: 1px solid #475569; background: #1e293b; color: #94a3b8;
            font: 700 11px/1 system-ui, sans-serif; cursor: pointer;
            transition: transform 120ms ease, background-color 140ms ease, border-color 140ms ease;
        }
        .la-tut-node:hover { transform: scale(1.1); border-color: #7dd3fc; color: #fff; }
        .la-tut-node[data-state="active"] {
            background: #0284c7; border-color: #7dd3fc; color: #fff;
            box-shadow: 0 0 12px rgb(56 189 248 / 65%); transform: scale(1.12);
        }
        .la-tut-node[data-core="true"] {
            border-color: #fbbf24; color: #fde68a;
        }
        .la-tut-node[data-state="done"] {
            background: #059669; border-color: #34d399; color: #ecfdf5;
        }
        .la-tut-core-pill {
            padding: 3px 9px; border-radius: 999px;
            background: rgb(245 158 11 / 20%); border: 1px solid #fbbf24;
            color: #fde68a; font: 800 10.5px/1.3 system-ui, sans-serif;
            letter-spacing: .04em; text-transform: uppercase;
        }
        .la-tut-body {
            padding: 14px 18px 12px; overflow-y: auto; flex: 1; min-height: 0;
            display: flex; flex-direction: column; gap: 11px;
        }
        .la-tut-hero {
            display: flex; align-items: flex-start; gap: 12px;
        }
        .la-tut-icon {
            width: 44px; height: 44px; border-radius: 12px; flex: 0 0 auto;
            display: inline-flex; align-items: center; justify-content: center;
            font-size: 22px; background: rgb(56 189 248 / 14%);
            border: 1px solid rgb(56 189 248 / 38%);
        }
        .la-tut-hero h2 {
            margin: 0 0 3px; font: 800 17px/1.25 system-ui, sans-serif; color: #f8fafc;
        }
        .la-tut-hero p {
            margin: 0; font-size: 13px; color: #cbd5e1;
        }
        .la-tut-cards {
            display: grid; grid-template-columns: repeat(auto-fit, minmax(215px, 1fr)); gap: 7px;
        }
        .la-tut-mini {
            padding: 7px 9px; border-radius: 9px; display: flex; flex-direction: column; gap: 4px;
            background: rgb(30 41 59 / 62%); border: 1px solid rgb(148 163 184 / 22%);
            transition: border-color 140ms ease, background-color 140ms ease;
        }
        .la-tut-mini[data-tried="true"] {
            border-color: rgb(52 211 153 / 60%); background: rgb(6 78 59 / 26%);
        }
        .la-tut-mini-top {
            display: flex; align-items: flex-start; justify-content: space-between; gap: 6px;
        }
        .la-tut-mini code {
            display: inline-block; padding: 1px 6px; border-radius: 5px;
            background: rgb(14 116 144 / 38%); border: 1px solid rgb(56 189 248 / 35%);
            color: #e0f2fe; font: 700 11px/1.35 ui-monospace, SFMono-Regular, Menlo, monospace;
        }
        .la-tut-try-chip {
            flex: 0 0 auto; padding: 1px 7px; min-height: 20px; border-radius: 999px;
            border: 1px solid rgb(56 189 248 / 55%); background: rgb(2 132 199 / 30%);
            color: #e0f2fe; font: 700 10.5px/1.2 system-ui, sans-serif; cursor: pointer;
        }
        .la-tut-try-chip:hover { background: #0284c7; color: #fff; }
        .la-tut-mini[data-tried="true"] .la-tut-try-chip {
            border-color: #34d399; background: rgb(5 150 105 / 40%); color: #d1fae5;
        }
        .la-tut-mini div { font-size: 11.5px; color: #cbd5e1; }
        .la-tut-stage {
            border-radius: 10px; padding: 8px 10px;
            background: linear-gradient(135deg, #0b1120 0%, #172554 100%);
            border: 1px solid rgb(56 189 248 / 35%); display: flex; flex-direction: column; gap: 7px;
        }
        .la-tut-stage[data-fs="true"] {
            border-color: #34d399; box-shadow: inset 0 0 0 2px rgb(52 211 153 / 40%);
        }
        .la-tut-stage-top {
            display: flex; align-items: center; justify-content: space-between; gap: 6px; flex-wrap: wrap;
            font-size: 11px; color: #bae6fd;
        }
        .la-tut-stage-screen {
            position: relative; padding: 10px 10px 8px; border-radius: 8px;
            background: rgb(2 6 23 / 72%); border: 1px solid rgb(148 163 184 / 22%);
            display: flex; flex-direction: column; gap: 6px;
        }
        .la-tut-stage-caption {
            text-align: center; font: 700 12px/1.35 Arial, sans-serif; color: #fff;
            padding: 3px 7px; border-radius: 5px; background: rgb(0 0 0 / 48%);
        }
        .la-tut-stage-caption[data-hidden="true"] {
            opacity: .38; text-decoration: line-through;
        }
        .la-tut-stage-panels {
            display: flex; flex-wrap: wrap; gap: 5px; justify-content: center;
        }
        .la-tut-panel-chip {
            padding: 2px 8px; border-radius: 6px; font: 700 10.5px/1.3 system-ui, sans-serif;
            background: rgb(30 41 59 / 85%); border: 1px solid #475569; color: #94a3b8;
        }
        .la-tut-panel-chip[data-open="true"] {
            background: rgb(14 165 233 / 28%); border-color: #38bdf8; color: #e0f2fe;
        }
        .la-tut-scale {
            display: grid; grid-template-columns: repeat(5, 1fr); gap: 4px;
        }
        .la-tut-scale[data-hidden="true"] { opacity: .28; }
        .la-tut-seg {
            padding: 3px 4px; border-radius: 4px; text-align: center;
            font: 700 10px/1.2 system-ui, sans-serif;
            background: rgb(148 163 184 / 22%); border: 1px solid #64748b; color: #e2e8f0;
        }
        .la-tut-seg[data-current="true"] {
            border-color: #38bdf8; background: rgb(2 132 199 / 45%); color: #fff;
            box-shadow: 0 0 8px rgb(56 189 248 / 55%);
        }
        .la-tut-seg[data-done="true"] { border-color: #34d399; background: rgb(16 185 129 / 32%); }
        .la-tut-seg[data-flagged="true"] {
            border-color: #fb7185; color: #ffe4e6;
            background-image: repeating-linear-gradient(135deg, rgba(251,113,133,.45) 0 3px, transparent 3px 6px);
        }
        .la-tut-diff {
            font-size: 11px; color: #94a3b8; padding: 4px 8px; border-radius: 6px;
            background: rgb(15 23 42 / 78%); border-left: 3px solid #34d399;
        }
        .la-tut-diff del { color: #fca5a5; text-decoration: line-through; }
        .la-tut-diff ins { color: #6ee7b7; text-decoration: none; font-weight: 700; }
        .la-tut-arena {
            padding: 11px 12px; border-radius: 12px;
            background: rgb(2 6 23 / 68%); border: 1px solid rgb(56 189 248 / 30%);
            display: flex; flex-direction: column; gap: 9px;
        }
        .la-tut-arena-bar {
            display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
        }
        .la-tut-arena-badges {
            display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
        }
        .la-tut-badge {
            padding: 2px 8px; border-radius: 999px; font: 700 11px/1.3 system-ui, sans-serif;
            background: #1e293b; border: 1px solid #475569; color: #e2e8f0;
        }
        .la-tut-badge[data-mode="COMMAND"] { background: #0369a1; border-color: #38bdf8; color: #fff; }
        .la-tut-badge[data-mode="DICTATE"] { background: #b91c1c; border-color: #fca5a5; color: #fff; }
        .la-tut-badge[data-mode="AWAITING_ERROR"] { background: #b45309; border-color: #fcd34d; color: #fff; }
        .la-tut-badge[data-active="true"] { background: #075985; border-color: #38bdf8; color: #fff; }
        .la-tut-caption-box {
            padding: 10px 12px; border-radius: 9px; min-height: 46px;
            background: rgb(15 23 42 / 92%); border: 1px solid rgb(125 211 252 / 35%);
            font: 600 13.5px/1.55 Arial, system-ui, sans-serif; color: #f8fafc;
            white-space: pre-wrap; overflow-wrap: anywhere;
            transition: border-color 180ms ease, box-shadow 180ms ease;
        }
        .la-tut-caption-box[data-flash="ok"] {
            border-color: #34d399; box-shadow: 0 0 18px rgb(52 211 153 / 35%);
        }
        .la-tut-sel {
            background: rgb(56 189 248 / 38%); color: #fff;
            border-bottom: 2px solid #38bdf8; border-radius: 3px; padding: 1px 2px;
        }
        .la-tut-caret {
            display: inline-block; width: 2px; height: 1.15em; vertical-align: text-bottom;
            background: #38bdf8; animation: la-tut-blink 1s step-end infinite;
        }
        @keyframes la-tut-blink { 50% { opacity: 0; } }
        .la-tut-meter-row {
            display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
            padding: 7px 10px; border-radius: 9px;
            background: rgb(15 23 42 / 80%); border: 1px solid rgb(148 163 184 / 20%);
        }
        .la-tut-meter-track {
            position: relative; flex: 1 1 180px; height: 12px; border-radius: 999px;
            background: rgb(51 65 85 / 85%); overflow: hidden;
        }
        .la-tut-meter-fill {
            position: absolute; inset: 0 auto 0 0; width: 0%; border-radius: 999px;
            background: #22c55e; transition: width 45ms linear, background-color 80ms linear;
        }
        .la-tut-meter-limit {
            position: absolute; top: 0; bottom: 0; width: 2.5px; background: #fff;
            box-shadow: 0 0 6px #fff;
        }
        .la-tut-meter-readout {
            font: 700 12px/1 ui-monospace, monospace; color: #e2e8f0; min-width: 84px; text-align: right;
        }
        .la-tut-quest {
            padding: 9px 11px; border-radius: 10px;
            background: rgb(30 41 59 / 55%); border: 1px solid rgb(251 191 36 / 35%);
            display: flex; flex-direction: column; gap: 7px;
        }
        .la-tut-quest[data-cleared="true"] {
            background: rgb(6 78 59 / 45%); border-color: #34d399;
        }
        .la-tut-quest-title {
            font: 800 12px/1.3 system-ui, sans-serif; color: #fde68a; letter-spacing: .03em; text-transform: uppercase;
        }
        .la-tut-quest[data-cleared="true"] .la-tut-quest-title { color: #6ee7b7; }
        .la-tut-steps { display: flex; flex-direction: column; gap: 4px; }
        .la-tut-step {
            font-size: 12.5px; color: #e2e8f0; display: flex; align-items: center; gap: 6px;
        }
        .la-tut-step[data-done="true"] { color: #6ee7b7; text-decoration: line-through; opacity: .9; }
        .la-tut-actions {
            display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 2px;
        }
        .la-tut-btn {
            min-height: 30px; padding: 4px 11px; border-radius: 8px; cursor: pointer;
            border: 1px solid #475569; background: #1e293b; color: #f8fafc;
            font: 600 12px/1.25 system-ui, sans-serif; transition: transform 80ms ease, background-color 120ms ease;
        }
        .la-tut-btn:hover { background: #334155; }
        .la-tut-btn:active { transform: scale(.97); }
        .la-tut-btn-mic {
            background: linear-gradient(90deg, #0284c7, #2563eb); border-color: #7dd3fc; color: #fff;
        }
        .la-tut-btn-mic[data-listening="true"] {
            background: linear-gradient(90deg, #dc2626, #ea580c); border-color: #fca5a5;
        }
        .la-tut-btn-sim {
            background: rgb(56 189 248 / 14%); border-color: rgb(56 189 248 / 45%); color: #bae6fd;
        }
        .la-tut-btn-sim:hover { background: rgb(56 189 248 / 28%); color: #fff; }
        .la-tut-btn-primary {
            background: linear-gradient(90deg, #059669, #0284c7); border-color: #34d399; color: #fff;
            font-weight: 700;
        }
        .la-tut-btn-primary:hover { filter: brightness(1.08); }
        .la-tut-feedback {
            min-height: 18px; font-size: 12px; color: #7dd3fc;
        }
        .la-tut-feedback[data-kind="success"] { color: #6ee7b7; font-weight: 700; }
        .la-tut-feedback[data-kind="warn"] { color: #fca5a5; font-weight: 700; }
        .la-tut-trophy {
            text-align: center; padding: 14px 12px; border-radius: 12px;
            background: linear-gradient(135deg, rgb(6 78 59 / 55%), rgb(3 105 161 / 45%));
            border: 1px solid #34d399;
        }
        .la-tut-trophy-emoji { font-size: 42px; line-height: 1.1; }
        .la-tut-trophy h3 { margin: 6px 0 4px; font: 800 18px/1.25 system-ui, sans-serif; color: #ecfdf5; }
        .la-tut-trophy p { margin: 0; font-size: 13px; color: #cbd5e1; }
        .la-tut-footer {
            display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
            padding: 10px 15px; border-top: 1px solid rgb(148 163 184 / 18%);
            background: rgb(15 23 42 / 94%);
        }
        .la-tut-footer-left, .la-tut-footer-right { display: flex; align-items: center; gap: 6px; }
    `;

    function setTutorialCompletedRev(rev) {
        const val = Number(rev) || 0;
        try { if (typeof GM_setValue === 'function') GM_setValue(TUTORIAL_STORAGE_KEY, val); } catch { }
        try { localStorage.setItem(TUTORIAL_STORAGE_KEY, String(val)); } catch { }
    }

    const TUTORIAL_LEVELS = [
        {
            id: 'workspace-keys',
            icon: '⌨️',
            xp: 100,
            title: 'Level 1 · Fast Keyboard & Fullscreen Basics',
            desc: 'Welcome to Labour Voice annotation script! Master the overlay hotkeys first so your hands stay on the keyboard instead of hunting for buttons.',
            spotlight: '[data-action="fullscreen"]',
            spotlightLabel: 'Fullscreen (F) & Overlay Toolbar',
            visualMode: 'player',
            cards: [
                { cmd: 'F  /  Space  /  /', desc: 'Fullscreen · Play/Pause · Replay current clip', try: { kind: 'key', value: 'Space' } },
                { cmd: '← / →  &  O', desc: 'Previous/Next clip · Toggle Loop playback', try: { kind: 'key', value: 'ArrowRight' } },
                { cmd: '- / =  &  , / .', desc: 'Slower/Faster speed · Step back/forward 0.15s', try: { kind: 'key', value: '=' } },
                { cmd: 'E  /  Enter  /  X', desc: 'Edit caption · Check & next · Swap left/right hands', try: { kind: 'key', value: 'E' } },
                { cmd: 'C / T / J / K / G / ?', desc: 'Captions · Scale · Suggestions · Descriptions · Marked · Shortcuts', try: { kind: 'key', value: 'J' } }
            ],
            sandboxCaption: 'Left hand: The left hand holds a metal bowl on the wooden table.',
            questTitle: 'Mission: Try any 2 workspace shortcuts (press Space / E / → on your keyboard, or click ▶ Try on the cards above)',
            steps: [
                { id: 'k1', label: 'Trigger 1st workspace shortcut' },
                { id: 'k2', label: 'Trigger a 2nd workspace shortcut' }
            ],
            allowMic: false
        },
        {
            id: 'ptt-vs-auto',
            icon: '🎙',
            xp: 100,
            title: 'Level 2 · Push-to-Talk (`) vs. Hands-Free Auto (V)',
            desc: 'Two voice modes: hold backtick (`) for instant precision commands, or toggle Auto (V) to stay hands-free across clips AND new videos after Submit.',
            spotlight: '[data-action="voice-ptt"]',
            spotlightLabel: 'Hold ` (PTT) or V (Auto)',
            visualMode: 'player',
            cards: [
                { cmd: 'Hold ` (Cmd) · Hold PageDown (Insert)', desc: 'Hold ` for voice commands · Hold PageDown (or 🎙 Insert) to dictate directly at cursor/selection!', try: { kind: 'voice', value: 'Next clip' } },
                { cmd: 'V  or  Auto button', desc: 'Always-on hands-free mode · stitches pauses & stays ON across new videos', try: { kind: 'voice', value: 'Replay' } },
                { cmd: 'command mode / cancel', desc: 'Immediately returns from Dictate or Error mode back to Command mode', try: { kind: 'voice', value: 'Cancel' } },
                { cmd: 'stop listening / mic off', desc: 'Turns off continuous Auto listening cleanly by voice', try: { kind: 'voice', value: 'Stop listening' } }
            ],
            sandboxCaption: 'Left hand: The left hand holds a brown cup on the table.',
            questTitle: 'Mission: Hold ` (or click 🎙 Hold to Speak) and say "Next clip", then try "Stop listening" or "Cancel"',
            steps: [
                { id: 'v-nav', label: 'Run "Next clip" or "Replay" by voice or ▶ Try' },
                { id: 'v-ctrl', label: 'Test a voice control: "Cancel" or "Stop listening"' }
            ],
            allowMic: true
        },
        {
            id: 'db-guard',
            icon: '🔇',
            xp: 100,
            title: 'Level 3 · Office Quiet-Voice Decibel Guard',
            desc: 'To keep the office quiet for everyone, the script measures your mic volume live and blocks loud utterances before they run.',
            spotlight: '[data-action="voice"]',
            spotlightLabel: 'Live dB Guard protects office quiet',
            showMeter: true,
            cards: [
                { cmd: '🟢 Green / Amber Zone', desc: 'Soft, close-to-mic voice — commands execute smoothly', try: { kind: 'soft', value: 'Confirm' } },
                { cmd: '🔴 Red Zone (> Max dB)', desc: 'Too loud! Command is blocked and discarded until you speak softer', try: { kind: 'loud', value: 'Confirm' } },
                { cmd: 'dB Badge on Voice HUD', desc: 'Click to cycle Whisper (-26), Quiet (-22), Low (-18), Moderate (-15), Normal (-12), Off', try: { kind: 'soft', value: 'Next clip' } },
                { cmd: 'Best Technique', desc: 'Position headset mic close to your chin & speak at a calm library level', try: { kind: 'soft', value: 'Replay' } }
            ],
            sandboxCaption: 'Left hand: The left hand holds a ceramic mug.',
            questTitle: 'Mission: See how loud speech gets blocked, then speak "Confirm" softly in the green zone',
            steps: [
                { id: 'saw-loud', label: 'Demo 🔴 Too Loud (-10 dB) to see the block warning' },
                { id: 'did-soft', label: 'Speak "Confirm" softly below the white limit line (or click 🟢 ▶ Try)' }
            ],
            allowMic: true
        },
        {
            id: 'nav-playback',
            icon: '🎬',
            xp: 150,
            title: 'Level 4 · Clip Navigation & Video Playback by Voice',
            desc: 'Watch the live mini-player below! Jump to any clip by number or ordinal, control playback, loop, speed, and nudge frame-by-frame hands-free.',
            spotlight: '[data-action="play"]',
            spotlightLabel: 'Playback & Clip Navigation',
            visualMode: 'player',
            cards: [
                { cmd: 'next clip / previous clip', desc: 'Move forward or backward one clip (also "next" / "prev" / "back")', try: { kind: 'voice', value: 'Next clip' } },
                { cmd: 'clip 4 / fourth clip', desc: 'Jump straight to any clip by number ("go to clip 4" or "fourth clip")', try: { kind: 'voice', value: 'Fourth clip' } },
                { cmd: 'play / pause / replay', desc: 'Toggle playback or restart the current clip from its start frame', try: { kind: 'voice', value: 'Replay' } },
                { cmd: 'loop / toggle loop', desc: 'Toggle automatic clip looping ON or OFF', try: { kind: 'voice', value: 'Toggle loop' } },
                { cmd: 'faster / slower / speed 1.5', desc: 'Step playback speed or set exact speed (0.5, 0.75, 1, 1.25, 1.5, 2)', try: { kind: 'voice', value: 'Speed 1.5' } },
                { cmd: 'step forward / step back', desc: 'Pause and nudge the video frame forward or backward by 0.15s', try: { kind: 'voice', value: 'Step forward' } }
            ],
            sandboxCaption: 'Left hand: The left hand picks up a glass jar from the shelf.',
            questTitle: 'Mission: Jump to Clip 4, change speed, and step a frame in the mini-player!',
            steps: [
                { id: 'jump4', label: 'Jump to Clip 4 (say "Clip 4" or "Fourth clip")' },
                { id: 'spd', label: 'Change speed (say "Faster" or "Speed 1.5")' },
                { id: 'step', label: 'Nudge video (say "Step forward", "Replay", or "Toggle loop")' }
            ],
            allowMic: true
        },
        {
            id: 'panels-ui',
            icon: '🖥️',
            xp: 100,
            title: 'Level 5 · Overlay Panels & Fullscreen by Voice',
            desc: 'Control every overlay panel without touching your mouse! Watch the mini-viewport react as you toggle Fullscreen, Captions, Scale, Suggestions, Descriptions, and Cmds.',
            spotlight: '[data-action="suggestions"]',
            spotlightLabel: 'Overlay Panels & Cheat Sheets',
            visualMode: 'panels',
            cards: [
                { cmd: 'fullscreen / exit fullscreen', desc: 'Enter or exit persistent overlay fullscreen mode', try: { kind: 'voice', value: 'Full screen' } },
                { cmd: 'hide / show / toggle captions', desc: 'Hide or show the in-video caption overlay to inspect hands clearly', try: { kind: 'voice', value: 'Hide captions' } },
                { cmd: 'hide / show / toggle scale', desc: 'Hide or show the bottom clip timeline scale in fullscreen', try: { kind: 'voice', value: 'Hide scale' } },
                { cmd: 'open suggestions · objects tab · suggestion [N]', desc: 'Open Suggestions, switch tabs & insert numbered suggestions by voice!', try: { kind: 'voice', value: 'Insert object 1 at the end' } },
                { cmd: 'replace right hand description with one before it', desc: 'Copy Left / Right / Both hands from previous clip (or insert at start/end)!', try: { kind: 'voice', value: 'Replace right hand description with one before it' } },
                { cmd: 'show / hide commands', desc: 'Open or close the searchable Voice Cmds reference sheet anytime', try: { kind: 'voice', value: 'Show commands' } }
            ],
            sandboxCaption: 'Right hand: The right hand wipes the metal countertop with a blue cloth.',
            questTitle: 'Mission: Toggle Fullscreen, hide/show Captions or Scale, and open Suggestions or Descriptions',
            steps: [
                { id: 'p-fs', label: 'Toggle Fullscreen (say "Full screen")' },
                { id: 'p-vis', label: 'Toggle Captions or Scale (say "Hide captions" or "Hide scale")' },
                { id: 'p-side', label: 'Open a panel (say "Open suggestions", "Open descriptions", or "Show commands")' }
            ],
            allowMic: true
        },
        {
            id: 'main-hand-control',
            icon: '✋',
            xp: 150,
            core: true,
            title: 'Level 6 · MAIN EDITING: Select, Remove, Add & Swap Hands',
            desc: 'Core action #1! Know how to select the hand button, remove an unneeded Left/Right hand section cleanly, add a missing hand in canonical order (Left ALWAYS above Right), or swap them.',
            spotlight: null,
            visualMode: 'fields',
            cards: [
                { cmd: 'select left hand / right hand / both hands', desc: 'Clicks the native Hand selector button (also "select on left hand")', try: { kind: 'voice', value: 'Select left hand' } },
                { cmd: 'remove left hand / cut right hand', desc: 'Deletes that entire hand line & auto-switches selector to the remaining hand!', try: { kind: 'voice', value: 'Remove left hand' } },
                { cmd: 'add left hand [optional text]', desc: 'Inserts "Left hand: The left hand" ABOVE Right hand & selects Both Hands', try: { kind: 'voice', value: 'Add left hand steadies the cup' } },
                { cmd: 'add right hand [optional text]', desc: 'Inserts "Right hand: The right hand" BELOW Left hand & updates selector', try: { kind: 'voice', value: 'Add right hand opens the lid' } },
                { cmd: 'left hand [action] / right hand [action]', desc: 'Direct shortcut: adds or appends that hand action in canonical order', try: { kind: 'voice', value: 'Right hand pours water from a kettle' } },
                { cmd: 'swap hands  (or X key)', desc: 'Swaps Left & Right action bodies and flips hand references automatically', try: { kind: 'voice', value: 'Swap hands' } }
            ],
            sandboxCaption: 'Left hand: The left hand holds a strainer.\nRight hand: The right hand pours water from a kettle.',
            questTitle: 'Main Mission: Select Left Hand, Remove Left Hand (watch badge auto-switch!), Add it back above Right Hand & Swap!',
            steps: [
                { id: 'mh-sel', label: 'Select native hand button (say "Select left hand" or "Select on left hand")' },
                { id: 'mh-rem', label: 'Remove the left hand (say "Remove left hand" — watch line vanish & selector become Right Hand)' },
                { id: 'mh-add', label: 'Add left hand back (say "Add left hand steadies the cup" — inserted ABOVE Right hand)' },
                { id: 'mh-swap', label: 'Swap hands (say "Swap hands")' }
            ],
            allowMic: true
        },
        {
            id: 'main-partial-update',
            icon: '⚡',
            xp: 200,
            core: true,
            title: 'Level 7 · MAIN EDITING: Shorten, Full & Partial Hand Updates',
            desc: 'Core action #2! When a description needs no change, say "shorten left/right/both hands" to strip redundant "the left/right hand". Or do a full rewrite ("update left hand") or a PARTIAL update inside ONLY one hand!',
            spotlight: null,
            cards: [
                { cmd: 'shorten left hand / right hand / both hands', desc: 'Strips redundant "The left/right hand" when no other description change is needed!', try: { kind: 'voice', value: 'Shorten both hands' } },
                { cmd: 'update left hand  (2-step full rewrite)', desc: 'Highlights ONLY the left-hand action body & waits for your replacement', try: { kind: 'voice', value: 'Update left hand' } },
                { cmd: 'update right [new action]  (1-shot)', desc: 'Rewrites the right-hand action body in a single breath', try: { kind: 'voice', value: 'Update right wipes the ceramic jar' } },
                { cmd: 'in left hand replace [X] with [Y]', desc: 'PARTIAL update: changes X → Y ONLY inside Left Hand (even if Right Hand has X!)', try: { kind: 'voice', value: 'In left hand replace white paper with blue cloth' } },
                { cmd: 'select [word] on left hand', desc: 'PARTIAL select: highlights ONLY that word inside Left Hand — Hold ` to replace it', try: { kind: 'voice', value: 'Select bowl on left hand' } },
                { cmd: 'in left hand remove [X] / append to left hand', desc: 'PARTIAL cut or extend inside Left Hand while keeping the rest intact', try: { kind: 'voice', value: 'In left hand remove on the table' } },
                { cmd: 'reverse right hand action', desc: 'Reverse the action with R, or Alt+R while typing. Try folding and unfolding the paper.', try: { kind: 'voice', value: 'Reverse right hand action' } }
            ],
            sandboxCaption: 'Left hand: The left hand holds a white paper over a bowl on the table.\nRight hand: The right hand folds a white paper.',
            questTitle: 'Main Mission: Shorten the redundant "the left/right hand", do a partial replace ONLY on Left Hand, and test Full Update!',
            steps: [
                { id: 'mp-short', label: 'Shorten redundant prefix: say "Shorten left hand" or "Shorten both hands"' },
                { id: 'mp-rep', label: 'Partial replace ONLY on Left Hand: say "In left hand replace white paper with blue cloth"' },
                { id: 'mp-sel', label: 'Select/Cut on Left Hand: say "Select bowl on left hand" or "In left hand remove on the table"' },
                { id: 'mp-full', label: 'Full rewrite: say "Update left hand" (or 1-shot "Update right wipes the ceramic jar")' }
            ],
            allowMic: true
        },
        {
            id: 'main-specific-pos',
            icon: '🎯',
            xp: 150,
            core: true,
            title: 'Level 8 · MAIN EDITING: Go to a Specific Position & Insert',
            desc: 'Core action #3! Jump the blinking cursor straight to any exact spot — start/end of Left Hand, before/after any word (even scoped to one hand), or 1-shot insert without moving your mouse.',
            spotlight: null,
            cards: [
                { cmd: 'go to left hand / append to left hand', desc: 'Jumps blinking cursor to the exact END of the Left Hand line (ready to dictate)', try: { kind: 'voice', value: 'Go to left hand' } },
                { cmd: 'start of left hand / end of right hand', desc: 'Jumps cursor to the exact START or END of that hand\'s action body', try: { kind: 'voice', value: 'Start of left hand' } },
                { cmd: 'before [word]  /  after [word]', desc: 'Places cursor right before or after a specific word (also "before bottle in right hand")', try: { kind: 'voice', value: 'Before bottle in right hand' } },
                { cmd: 'insert [X] before/after [Y] · at start/end', desc: 'Insert anywhere — appending after a full stop automatically moves "." to the end!', try: { kind: 'voice', value: 'Insert carefully at the end of right hand' } },
                { cmd: 'go to start  /  go to end', desc: 'Jumps cursor to the very beginning or very end of the entire caption', try: { kind: 'voice', value: 'Go to start' } },
                { cmd: 'next word  /  previous word', desc: 'Steps the blinking cursor forward or backward one word at a time', try: { kind: 'voice', value: 'Next word' } }
            ],
            sandboxCaption: 'Left hand: The left hand steadies a bottle on the tray.\nRight hand: The right hand picks up a bottle from the counter.',
            questTitle: 'Main Mission: Jump to a specific hand position, place cursor before a word in Right Hand, and do a 1-shot Insert!',
            steps: [
                { id: 'pos-hand', label: 'Jump to hand edge: say "Go to left hand" or "Start of left hand"' },
                { id: 'pos-word', label: 'Jump to exact word: say "Before bottle in right hand" or "Next word"' },
                { id: 'pos-ins', label: '1-shot insert: say "Insert green before bottle"' }
            ],
            allowMic: true
        },
        {
            id: 'replace-ops',
            icon: '✏️',
            xp: 150,
            title: 'Level 9 · Word, Replace-All & Multi-Word Range Replace',
            desc: 'Fix one word, replace every duplicate across the caption at once, or swap an entire multi-word slice from A to B. Pro tip: "change" and "fix" are super crisp for speech recognition!',
            spotlight: null,
            cards: [
                { cmd: 'replace / change / fix [X] with [Y]', desc: 'Replaces phrase X with Y (fuzzy-matches minor slips & "two" ↔ "2")', try: { kind: 'voice', value: 'Replace brown with white' } },
                { cmd: 'replace all [X] with [Y]', desc: 'Replaces EVERY occurrence of word X across the entire caption', try: { kind: 'voice', value: 'Replace all table with counter' } },
                { cmd: 'replace from [A] to [B] with [C]', desc: '1-shot range replace: swaps everything from A through B with C', try: { kind: 'voice', value: 'Replace from cake to table with metal bowl' } },
                { cmd: 'replace from [A] to [B]', desc: '2-step range replace: highlights A…B in DICTATE mode for your next phrase', try: { kind: 'voice', value: 'Replace from white to table' } }
            ],
            sandboxCaption: 'Left hand: The left hand holds a brown cake on the wooden table beside another table.',
            questTitle: 'Mission: Replace a single word, use "replace all", and try a range replace!',
            steps: [
                { id: 'r-one', label: 'Single replace: "Replace brown with white"' },
                { id: 'r-all', label: 'Global replace: "Replace all table with counter"' },
                { id: 'r-rng', label: 'Range replace: "Replace from cake to counter with metal bowl" (or Reset & try)' }
            ],
            allowMic: true
        },
        {
            id: 'delete-undo',
            icon: '✂️',
            xp: 150,
            title: 'Level 10 · Cut, Range Delete, Clear & 25-Step Undo',
            desc: 'Trim filler words or whole ranges with automatic space/punctuation cleanup — and never worry about mistakes because every clip keeps a 25-step voice Undo stack.',
            spotlight: null,
            cards: [
                { cmd: 'cut / delete / remove [word]', desc: 'Deletes a specific word or phrase cleanly', try: { kind: 'voice', value: 'Cut plastic' } },
                { cmd: 'remove from [A] to [B]', desc: 'Deletes everything from word A through word B ("from" is optional)', try: { kind: 'voice', value: 'Remove from over to table' } },
                { cmd: 'undo  /  remove last', desc: 'Restores the previous caption state instantly (25 levels per clip)', try: { kind: 'voice', value: 'Undo' } },
                { cmd: 'clear caption', desc: 'Clears the entire caption cleanly (also fully undoable!)', try: { kind: 'voice', value: 'Clear caption' } }
            ],
            sandboxCaption: 'Left hand: The left hand holds a metal strainer over a plastic bowl on the wooden table.',
            questTitle: 'Mission: Cut a word or range, try "Clear caption", and restore with "Undo"!',
            steps: [
                { id: 'd-cut', label: 'Cut text (say "Cut plastic" or "Remove from over to table")' },
                { id: 'd-clr', label: 'Wipe caption (say "Clear caption")' },
                { id: 'd-undo', label: 'Restore it (say "Undo")' }
            ],
            allowMic: true
        },
        {
            id: 'select-cycle',
            icon: '🔍',
            xp: 150,
            title: 'Level 11 · Precision Selection & Duplicate Cycling',
            desc: 'Highlight any word or range (by voice OR mouse!). When text is highlighted, holding ` automatically enters Dictate mode if no command is triggered — so you can speak the replacement right away!',
            spotlight: null,
            cards: [
                { cmd: 'select / pick / find [word]', desc: 'Highlights word(s) in DICTATE mode — repeat to cycle 1/2 → 2/2!', try: { kind: 'voice', value: 'Select white' } },
                { cmd: 'select from [A] to [B]', desc: 'Highlights the entire segment from word A through word B', try: { kind: 'voice', value: 'Select from paper to bowl' } },
                { cmd: 'delete  (while selected)', desc: 'Deletes whatever text is currently highlighted', try: { kind: 'voice', value: 'Delete' } },
                { cmd: 'Speak replacement (or replace with X)', desc: 'Overwrites the highlighted span cleanly', try: { kind: 'voice', value: 'green' } }
            ],
            sandboxCaption: 'Left hand: The left hand uses white paper to wipe a white ceramic bowl.',
            questTitle: 'Mission: Select "white" (try it twice to see 1/2 → 2/2!), then replace or delete the selection',
            steps: [
                { id: 's-sel', label: 'Highlight a word or range (say "Select white" or "Select from paper to bowl")' },
                { id: 's-act', label: 'Act on the selection (say "green" to replace, or "Delete" to remove it)' }
            ],
            allowMic: true
        },
        {
            id: 'dictate-append',
            icon: '🗣️',
            xp: 100,
            title: 'Level 12 · Free Dictation, Appending & Exiting Dictate Mode',
            desc: 'Need to add words at the end or speak freely? Use "append [text]" for one-shot adding, or say "dictate" to stay in continuous DICTATE mode until you say "stop dictate".',
            spotlight: null,
            cards: [
                { cmd: 'append [words]', desc: 'One-shot: immediately appends words at the cursor without changing mode', try: { kind: 'voice', value: 'Append on the wooden table' } },
                { cmd: 'insert [words]', desc: 'Same one-shot insert right at your current cursor position', try: { kind: 'voice', value: 'Insert carefully' } },
                { cmd: 'dictate  /  start typing', desc: 'Enters persistent DICTATE mode (badge turns RED) for multi-sentence typing', try: { kind: 'voice', value: 'Dictate' } },
                { cmd: 'stop dictate / command mode', desc: 'Exits DICTATE mode and returns to BLUE COMMAND mode immediately', try: { kind: 'voice', value: 'Stop dictate' } }
            ],
            sandboxCaption: 'Left hand: The left hand holds a white ceramic bowl',
            questTitle: 'Mission: One-shot append text, then enter DICTATE mode and exit back to COMMAND mode',
            steps: [
                { id: 'did-append', label: 'One-shot append (say "Append on the wooden table")' },
                { id: 'did-mode', label: 'Enter DICTATE mode (say "Dictate") and exit (say "Stop dictate")' }
            ],
            allowMic: true
        },
        {
            id: 'errors-metadata',
            icon: '⚠️',
            xp: 150,
            title: 'Level 13 · All Error Flows & Clip Metadata Fields',
            desc: 'Fill every standard error caption in one shot (or 2-step "Error" → choice), trigger the native Return dialog, and set Hand / Movement / Multiple / Scene fields by voice!',
            spotlight: null,
            visualMode: 'fields',
            cards: [
                { cmd: 'error  →  [type]', desc: '2-step: say "Error" to enter amber AWAITING_ERROR mode, then name the type', try: { kind: 'voice', value: 'Error' } },
                { cmd: 'error idle / no valid action', desc: 'Fills "Both hands: remain idle"', try: { kind: 'voice', value: 'Error idle' } },
                { cmd: 'error out of frame / unclear / image quality', desc: 'Fills exact standard unidentifiable-hand-action sentence', try: { kind: 'voice', value: 'Error out of frame' } },
                { cmd: 'error multiple actions  /  error other', desc: 'Toggles Multiple actions or enters DICTATE for custom error text', try: { kind: 'voice', value: 'Error multiple actions' } },
                { cmd: 'native error / return clip', desc: 'Exits fullscreen & opens the native LABOUR clip error dialog', try: { kind: 'voice', value: 'Native error' } },
                { cmd: 'small / large · scene [description]', desc: 'Clicks Small/Large movement & fills the native Scene input', try: { kind: 'voice', value: 'Scene kitchen counter' } }
            ],
            sandboxCaption: 'Left hand: The left hand moves toward the counter.',
            questTitle: 'Mission: Fill a standard error template, set Movement or Scene metadata, and test "Native error" or "Error multiple actions"',
            steps: [
                { id: 'e-tpl', label: 'Fill an error template (say "Error out of frame" or "Error idle")' },
                { id: 'e-meta', label: 'Set a field (say "Large", "Select right hand", or "Scene kitchen counter")' },
                { id: 'e-adv', label: 'Try "Error multiple actions" or "Native error"' }
            ],
            allowMic: true
        },
        {
            id: 'workflow-boss',
            icon: '🏆',
            xp: 200,
            title: 'Level 14 · Final Boss: Confirm, Unlock, Rework & Submit',
            desc: 'Complete the real annotator loop! Jump to red auditor-marked wrong clips, unlock confirmed clips, save drafts, confirm clips, and submit the completed batch!',
            spotlight: '[data-action="voice-help"]',
            spotlightLabel: 'Searchable Voice Cmds Sheet (Cmds)',
            visualMode: 'rework',
            cards: [
                { cmd: 'next marked / previous marked (G)', desc: 'Jump directly between red-striped ⚑ auditor-marked wrong clips', try: { kind: 'voice', value: 'Next marked' } },
                { cmd: 'cancel confirm / unlock clip', desc: 'Unlocks an already-confirmed clip so you can edit it again', try: { kind: 'voice', value: 'Cancel confirm' } },
                { cmd: 'save draft / save', desc: 'Clicks LABOUR native Save draft (also Alt+S while typing)', try: { kind: 'voice', value: 'Save draft' } },
                { cmd: 'confirm / confirmed', desc: 'Confirms the current clip & automatically advances to the next unchecked clip', try: { kind: 'voice', value: 'Confirm' } },
                { cmd: 'submit / submit task', desc: 'Confirm the current clip, or explicitly submit the completed batch & load the next video', try: { kind: 'voice', value: 'Submit task' } }
            ],
            sandboxCaption: 'Left hand: The left hand holds a metal bowl.\nRight hand: The right hand stirs the batter with a spoon.',
            questTitle: 'Final Boss Mission: Jump to a marked clip, unlock/confirm it, and Submit the task to earn your Pilot Badge!',
            steps: [
                { id: 'b-mark', label: 'Jump to auditor-marked clip (say "Next marked")' },
                { id: 'b-conf', label: 'Confirm the clip (say "Confirm" — try "Cancel confirm" or "Save draft" too!)' },
                { id: 'b-sub', label: 'Submit the batch (say "Submit task")' }
            ],
            allowMic: true
        }
    ];

    class TutorialManager {
        constructor() {
            this.active = false;
            this.annotator = null;
            this.levelIndex = 0;
            this.completedLevels = new Set();
            this.stepDone = new Set();
            this.triedCards = new Set();
            this.xp = 0;
            this.streak = 0;
            this.finished = false;
            this.sandbox = null;
            this.root = null;
            this.spotlightEl = null;
            this.cardEl = null;
            this.resizeHandler = () => this._positionSpotlight();
            this.keyHandler = event => this._onKey(event);
        }

        open(annotator, { startAt = 0 } = {}) {
            if (this.active || !annotator?.ui?.isConnected) return;
            this.annotator = annotator;
            this.annotator.pause();
            this.annotator.showPanel(null, { restoreFocus: false });
            this.active = true;
            this.finished = false;
            this.levelIndex = Math.max(0, Math.min(TUTORIAL_LEVELS.length - 1, startAt));
            this._mount();
            this._loadLevel(this.levelIndex);
            voiceController.invalidateVoiceInput();
            window.addEventListener('resize', this.resizeHandler);
            document.addEventListener('keydown', this.keyHandler, true);
            this.root.hidden = false;
            this._positionSpotlight();
        }

        close({ markDone = false } = {}) {
            if (!this.active) return;
            this.active = false;
            // Pending practice audio must never reach an annotation after closing.
            voiceController.invalidateVoiceInput();
            if (markDone) setTutorialCompletedRev(TUTORIAL_REVISION);
            if (this.root) this.root.hidden = true;
            if (this.spotlightEl) this.spotlightEl.hidden = true;
            window.removeEventListener('resize', this.resizeHandler);
            document.removeEventListener('keydown', this.keyHandler, true);
            if (markDone) {
                this.annotator?.message('Tutorial completed! Click "🎮 Tutorial" anytime to replay.');
            }
        }

        _mount() {
            if (this.root && this.root.isConnected) return;
            const root = document.createElement('div');
            root.className = 'la-tut-root';
            root.setAttribute('role', 'dialog');
            root.setAttribute('aria-modal', 'true');
            root.setAttribute('aria-label', 'Labour Voice annotation script — Interactive Tutorial');
            root.innerHTML = `
                <div class="la-tut-backdrop"></div>
                <div class="la-tut-spotlight" hidden><span class="la-tut-spotlight-tag"></span></div>
                <div class="la-tut-card">
                    <div class="la-tut-top">
                        <span class="la-tut-level-pill"></span>
                        <span class="la-tut-core-pill" hidden>⭐ Main Editing</span>
                        <div class="la-tut-xp-wrap">
                            <div class="la-tut-xp-bar"><div class="la-tut-xp-fill"></div></div>
                            <span class="la-tut-xp-label"></span>
                        </div>
                        <span class="la-tut-streak" hidden></span>
                        <button type="button" class="la-tut-close" data-tut-close title="Close tutorial (Esc)" aria-label="Close tutorial">×</button>
                    </div>
                    <div class="la-tut-map"></div>
                    <div class="la-tut-body"></div>
                    <div class="la-tut-footer">
                        <div class="la-tut-footer-left">
                            <button type="button" class="la-tut-btn" data-tut-prev>← Back</button>
                            <button type="button" class="la-tut-btn" data-tut-skip>Exit practice</button>
                        </div>
                        <div class="la-tut-footer-right">
                            <button type="button" class="la-tut-btn la-tut-btn-primary" data-tut-next>Next Quest →</button>
                        </div>
                    </div>
                </div>
            `;
            document.body.append(root);
            this.root = root;
            this.spotlightEl = root.querySelector('.la-tut-spotlight');
            this.cardEl = root.querySelector('.la-tut-card');

            root.addEventListener('pointerdown', event => {
                const micBtn = event.target.closest('[data-tut-mic]');
                if (micBtn && event.button === 0 && !micBtn.disabled) {
                    event.preventDefault();
                    event.stopPropagation();
                    try { micBtn.setPointerCapture(event.pointerId); } catch { }
                    voiceController.startPushToTalk('button');
                    this.onMicStateChange();
                    return;
                }
                event.stopPropagation();
            });
            for (const evType of ['pointerup', 'pointercancel', 'lostpointercapture']) {
                root.addEventListener(evType, event => {
                    if (event.target.closest('[data-tut-mic]')) {
                        voiceController.endPushToTalk('button');
                        this.onMicStateChange();
                    }
                });
            }
            root.addEventListener('click', event => {
                event.stopPropagation();
                if (event.target.closest('[data-tut-close]')) { this.close({ markDone: false }); return; }
                if (event.target.closest('[data-tut-skip]')) { this.close(); return; }
                if (event.target.closest('[data-tut-finish]')) { this.close({ markDone: true }); return; }
                if (event.target.closest('[data-tut-replay]')) {
                    this.completedLevels.clear();
                    this.triedCards.clear();
                    this.xp = 0;
                    this.streak = 0;
                    this.finished = false;
                    this._loadLevel(0);
                    return;
                }
                if (event.target.closest('[data-tut-prev]')) {
                    if (this.finished) { this.finished = false; this._loadLevel(TUTORIAL_LEVELS.length - 1); }
                    else if (this.levelIndex > 0) this._loadLevel(this.levelIndex - 1);
                    return;
                }
                if (event.target.closest('[data-tut-next]')) {
                    if (this.finished) { this.close({ markDone: true }); return; }
                    if (this.levelIndex < TUTORIAL_LEVELS.length - 1) this._loadLevel(this.levelIndex + 1);
                    else { this.finished = true; setTutorialCompletedRev(TUTORIAL_REVISION); this._render(); }
                    return;
                }
                const nodeBtn = event.target.closest('[data-tut-jump]');
                if (nodeBtn) {
                    this.finished = false;
                    this._loadLevel(Number(nodeBtn.dataset.tutJump));
                    return;
                }
                if (event.target.closest('[data-tut-reset]')) {
                    this._resetSandbox();
                    this._render();
                    return;
                }
                const cardTryBtn = event.target.closest('[data-tut-card-try]');
                if (cardTryBtn) {
                    const idx = Number(cardTryBtn.dataset.tutCardTry);
                    const lvl = TUTORIAL_LEVELS[this.levelIndex];
                    const card = lvl?.cards?.[idx];
                    if (card?.try) {
                        this.triedCards.add(`${lvl.id}:${idx}`);
                        this._runSimulation(card.try);
                    }
                }
            });
        }

        _loadLevel(index) {
            this.levelIndex = Math.max(0, Math.min(TUTORIAL_LEVELS.length - 1, index));
            this.stepDone.clear();
            this._resetSandbox();
            this._render();
            this._positionSpotlight();
        }

        _resetSandbox() {
            const lvl = TUTORIAL_LEVELS[this.levelIndex];
            this.sandbox = {
                caption: lvl.sandboxCaption || '',
                prevCaption: null,
                selection: null,
                mode: 'COMMAND',
                undoStack: [],
                handField: 'Both Hands',
                motionField: 'Small',
                multipleActions: false,
                scene: '',
                clipNumber: 2,
                mockClipCaptions: {
                    1: 'Left hand: The left hand holds a metal bowl.\nRight hand: The right hand pours water from a kettle.',
                    2: lvl.sandboxCaption || '',
                    3: 'Left hand: The left hand wipes the counter with a blue cloth.\nRight hand: The right hand closes the green lid.'
                },
                mockSuggestions: {
                    actions: [{ text: 'holds' }, { text: 'picks up' }, { text: 'wipes' }, { text: 'pours' }],
                    objects: [{ text: 'metal bowl' }, { text: 'wooden table' }, { text: 'blue cloth' }, { text: 'green bottle' }],
                    templates: [...ERROR_TEXTS, ...HAND_TEXTS]
                },
                suggestionCategory: 'actions',
                suggestionSelected: 0,
                flaggedClips: [2, 4],
                confirmedClips: new Set(lvl.id === 'workflow-boss' ? [1, 3, 5] : []),
                speed: 1,
                playing: true,
                loop: true,
                mediaTime: 4.2,
                fullscreen: false,
                captionVisible: true,
                scaleVisible: true,
                suggestionsOpen: false,
                descriptionsOpen: false,
                commandsOpen: false,
                nativeErrorOpened: false,
                draftSaved: false,
                taskSubmitted: false,
                micStopped: false,
                enteredDictate: false,
                exitedDictate: false,
                keysTried: new Set(),
                lastStatus: 'Click ▶ Try on any command card above, or hold ` / 🎙 Hold to Speak!',
                lastStatusKind: 'info',
                flashOk: false,
                lastAction: null,
                lastTranscript: '',
                didDelete: false,
                didClear: false,
                didUndo: false,
                didReplaceAll: false,
                didReplaceRange: false,
                didReplaceSingle: false,
                didSelect: false,
                didRelInsert: false,
                didCursorJump: false
            };
        }

        getSandboxCaption() {
            return this.sandbox ? this.sandbox.caption : '';
        }

        getSandboxMode() {
            return this.sandbox ? this.sandbox.mode : 'COMMAND';
        }

        _createSandboxBridge() {
            const sb = this.sandbox;
            const bridge = {
                get mode() { return sb.mode; },
                set mode(v) { sb.mode = v; },
                annotator: {
                    clips: [1, 2, 3, 4, 5].map(n => ({ number: n, auditorWrong: sb.flaggedClips.includes(n) })),
                    get captionVisible() { return sb.captionVisible; },
                    get scaleVisible() { return sb.scaleVisible; },
                    get typingExpanded() { return sb.suggestionsOpen; },
                    ui: {
                        querySelector: sel => sel === '#la-description-copy' ? { hidden: !sb.descriptionsOpen } : null
                    },
                    updateField: name => {
                        if (['Left Hand', 'Right Hand', 'Both Hands'].includes(name)) sb.handField = name;
                        else if (['Small', 'Large'].includes(name)) sb.motionField = name;
                        else if (name === 'multiple') sb.multipleActions = !sb.multipleActions;
                        sb.lastAction = `field:${name}`;
                        sb.flashOk = true;
                    },
                    action: name => {
                        sb.lastAction = name;
                        sb.flashOk = true;
                        if (name === 'next') sb.clipNumber = Math.min(5, sb.clipNumber + 1);
                        else if (name === 'previous') sb.clipNumber = Math.max(1, sb.clipNumber - 1);
                        else if (name === 'next-flagged') {
                            const nextF = sb.flaggedClips.find(n => n > sb.clipNumber) || sb.flaggedClips[0];
                            sb.clipNumber = nextF;
                        } else if (name === 'previous-flagged') {
                            const prevF = [...sb.flaggedClips].reverse().find(n => n < sb.clipNumber) || sb.flaggedClips.at(-1);
                            sb.clipNumber = prevF;
                        } else if (name === 'play') sb.playing = !sb.playing;
                        else if (name === 'replay') { sb.playing = true; sb.mediaTime = 0.0; }
                        else if (name === 'loop') sb.loop = !sb.loop;
                        else if (name === 'faster') sb.speed = SPEEDS[Math.min(SPEEDS.length - 1, SPEEDS.indexOf(sb.speed) + 1)];
                        else if (name === 'slower') sb.speed = SPEEDS[Math.max(0, SPEEDS.indexOf(sb.speed) - 1)];
                        else if (name === 'step') { sb.playing = false; sb.mediaTime = +(sb.mediaTime + 0.15).toFixed(2); }
                        else if (name === 'backstep') { sb.playing = false; sb.mediaTime = Math.max(0, +(sb.mediaTime - 0.15).toFixed(2)); }
                        else if (name === 'fullscreen') sb.fullscreen = !sb.fullscreen;
                        else if (name === 'captions') sb.captionVisible = !sb.captionVisible;
                        else if (name === 'scale') sb.scaleVisible = !sb.scaleVisible;
                        else if (name === 'suggestions') { sb.suggestionsOpen = !sb.suggestionsOpen; if (sb.suggestionsOpen) sb.descriptionsOpen = false; }
                        else if (name === 'descriptions') { sb.descriptionsOpen = !sb.descriptionsOpen; if (sb.descriptionsOpen) sb.suggestionsOpen = false; }
                        else if (name === 'save') { sb.draftSaved = true; }
                        else if (name === 'cancel-confirm') { sb.confirmedClips.delete(sb.clipNumber); }
                        else if (name === 'error') { sb.nativeErrorOpened = true; }
                        else if (name === 'swap-hands') {
                            const swapped = swapCaptionHands(sb.caption);
                            if (swapped) {
                                sb.prevCaption = sb.caption;
                                sb.undoStack.push(sb.caption);
                                sb.caption = swapped;
                                sb.selection = null;
                            }
                        } else if (name === 'advance') {
                            sb.confirmedClips.add(sb.clipNumber);
                        }
                    },
                    select: num => { sb.clipNumber = num; sb.lastAction = `clip:${num}`; sb.flashOk = true; },
                    setRate: rate => { sb.speed = rate; sb.lastAction = `speed:${rate}`; sb.flashOk = true; },
                    showPanel: panel => {
                        sb.commandsOpen = panel === 'voice-help';
                        sb.lastAction = `panel:${panel || 'none'}`;
                        sb.flashOk = true;
                    }
                },
                setMode: nextMode => {
                    const prev = sb.mode;
                    sb.mode = nextMode;
                    if (nextMode === 'DICTATE') sb.enteredDictate = true;
                    if (prev === 'DICTATE' && nextMode === 'COMMAND') sb.exitedDictate = true;
                },
                stop: () => { sb.micStopped = true; sb.lastAction = 'stop'; sb.lastStatus = 'Auto listening turned OFF'; sb.flashOk = true; },
                status: msg => { sb.lastStatus = String(msg || ''); },
                getCaptionText: () => sb.caption,
                getSelection: () => sb.selection || { start: sb.caption.length, end: sb.caption.length },
                focusSelection: (start, end) => {
                    const s = Math.max(0, Math.min(sb.caption.length, start));
                    const e = Math.max(s, Math.min(sb.caption.length, end));
                    sb.selection = { start: s, end: e };
                    if (e > s) sb.didSelect = true;
                    else sb.didCursorJump = true;
                    return true;
                },
                deleteCurrentSelection: () => {
                    if (!sb.selection || sb.selection.start === sb.selection.end) return false;
                    const res = VoiceCaptionOps.deleteSpan(sb.caption, sb.selection.start, sb.selection.end);
                    if (!res) return false;
                    bridge.applyCaptionText(res.text, { caret: res.caret });
                    sb.didDelete = true;
                    sb.lastStatus = `Deleted "${res.matched}"`;
                    return true;
                },
                applyCaptionText: (nextText, { recordUndo = true, caret = null } = {}) => {
                    if (recordUndo && nextText !== sb.caption) {
                        sb.prevCaption = sb.caption;
                        sb.undoStack.push(sb.caption);
                        if (!nextText) sb.didClear = true;
                        else if (nextText.length < sb.caption.length) sb.didDelete = true;
                    }
                    sb.caption = nextText;
                    const pos = caret === null ? nextText.length : Math.max(0, Math.min(nextText.length, caret));
                    sb.selection = { start: pos, end: pos };
                    sb.flashOk = true;
                    return true;
                },
                dictateText: spoken => {
                    const res = VoiceCaptionOps.applyDictatedText(sb.caption, bridge.getSelection(), spoken);
                    bridge.applyCaptionText(res.text, { caret: res.caret });
                    if (sb.mode === 'DICTATE') {
                        sb.mode = 'COMMAND';
                        sb.exitedDictate = true;
                    }
                    sb.lastAction = 'dictated';
                    sb.lastStatus = `Dictated: "${spoken}"`;
                },
                undo: () => {
                    if (!sb.undoStack.length) return false;
                    sb.prevCaption = sb.caption;
                    sb.caption = sb.undoStack.pop();
                    sb.selection = null;
                    sb.didUndo = true;
                    sb.flashOk = true;
                    return true;
                },
                setScene: val => { sb.scene = val; sb.lastAction = 'scene'; sb.flashOk = true; },
                confirmCurrentClip: () => {
                    sb.confirmedClips.add(sb.clipNumber);
                    sb.lastAction = 'confirm';
                    sb.flashOk = true;
                    sb.lastStatus = `Confirmed Clip ${sb.clipNumber} ✓`;
                },
                submitOrConfirm: () => {
                    sb.confirmedClips.add(sb.clipNumber);
                    sb.lastAction = 'confirm';
                    sb.flashOk = true;
                    sb.lastStatus = 'Clip confirmed — say Submit task';
                },
                submitTask: () => {
                    sb.taskSubmitted = true;
                    sb.lastAction = 'submit';
                    sb.flashOk = true;
                    sb.lastStatus = '🚀 Task Submitted! Auto mode stays ON for next video!';
                },
                resolveDescriptionSource: raw => {
                    const s = VoiceCaptionOps.cleanCommand(raw).toLowerCase().replace(/^the\s+/, '').trim();
                    if (/^(?:(?:one|clip|description)\s+(?:from\s+)?before(?:\s+it)?|from\s+before|previous|prev|last|above|default|selected)/.test(s)) {
                        const prevNum = Math.max(1, sb.clipNumber - 1);
                        const txt = sb.mockClipCaptions[prevNum] || sb.mockClipCaptions[1];
                        return { ok: true, clipNumber: prevNum, text: txt, label: `Clip ${prevNum}` };
                    }
                    const nm = s.match(/(?:clip|description)\s+([a-z0-9]+)/);
                    if (nm) {
                        const n = VoiceCaptionOps.parseSpokenNumber(nm[1]);
                        if (sb.mockClipCaptions[n]) return { ok: true, clipNumber: n, text: sb.mockClipCaptions[n], label: `Clip ${n}` };
                    }
                    return { ok: false, error: `No mock description for "${raw}"` };
                },
                controlDescriptions: (action, arg) => {
                    sb.descriptionsOpen = true;
                    sb.lastAction = `desc:${action}`;
                    sb.flashOk = true;
                    return { number: 1, title: 'Clip 1' };
                },
                controlSuggestions: (action, arg) => {
                    sb.suggestionsOpen = true;
                    if (action === 'category') sb.suggestionCategory = arg;
                    if (action === 'step') {
                        const list = sb.mockSuggestions[sb.suggestionCategory] || [];
                        if (list.length) sb.suggestionSelected = (sb.suggestionSelected + arg + list.length) % list.length;
                    }
                    sb.lastAction = `sugg:${action}`;
                    sb.flashOk = true;
                    return (sb.mockSuggestions[sb.suggestionCategory] || [])[sb.suggestionSelected] || null;
                },
                getSuggestionItem: ({ category = null, index = null } = {}) => {
                    const cat = category || sb.suggestionCategory || 'actions';
                    const list = sb.mockSuggestions[cat] || [];
                    const idx = Number.isInteger(index) ? index - 1 : sb.suggestionSelected;
                    return list[idx] || null;
                }
            };
            return bridge;
        }

        _runSimulation(sim) {
            if (sim.kind === 'key') {
                this._handlePracticeKey(sim.value);
                return;
            }
            if (sim.kind === 'loud') {
                const maxDb = voiceController.volumeGuard.maxDb ?? VOICE_MAX_DB_DEFAULT;
                this.onMeterLevel(-10, maxDb, true);
                this.onVoiceUtterance({ text: sim.value, wasTooLoud: true, peakDb: -10, maxDb });
                return;
            }
            if (sim.kind === 'soft') {
                const maxDb = voiceController.volumeGuard.maxDb ?? VOICE_MAX_DB_DEFAULT;
                this.onMeterLevel(Math.min(-26, maxDb - 6), maxDb, false);
                this.onVoiceUtterance({ text: sim.value, wasTooLoud: false, peakDb: Math.min(-26, maxDb - 6), maxDb });
                return;
            }
            if (sim.kind === 'voice') {
                this.onVoiceUtterance({ text: sim.value, wasTooLoud: false, peakDb: -26, maxDb: voiceController.volumeGuard.maxDb });
            }
        }

        _handlePracticeKey(keyName) {
            const lvl = TUTORIAL_LEVELS[this.levelIndex];
            if (!lvl || lvl.id !== 'workspace-keys') return;
            const sb = this.sandbox;
            if (keyName === 'Space') sb.playing = !sb.playing;
            else if (keyName === 'ArrowRight') sb.clipNumber = Math.min(5, sb.clipNumber + 1);
            else if (keyName === 'ArrowLeft') sb.clipNumber = Math.max(1, sb.clipNumber - 1);
            else if (keyName === 'F') sb.fullscreen = !sb.fullscreen;
            else if (keyName === '=') sb.speed = SPEEDS[Math.min(SPEEDS.length - 1, SPEEDS.indexOf(sb.speed) + 1)];
            else if (keyName === 'J') sb.suggestionsOpen = !sb.suggestionsOpen;
            else if (keyName === 'E') sb.selection = { start: 0, end: 0 };
            sb.keysTried.add(keyName);
            sb.lastStatus = `⌨️ Key "${keyName}" executed in practice arena!`;
            sb.lastStatusKind = 'success';
            sb.flashOk = true;
            if (sb.keysTried.size >= 1) this._completeStep('k1');
            if (sb.keysTried.size >= 2) this._completeStep('k2');
            this._render();
        }

        onMicStateChange() {
            if (!this.active || !this.root) return;
            const btn = this.root.querySelector('[data-tut-mic]');
            if (!btn) return;
            const live = voiceController.listenType === 'ptt' && voiceController.pttHeld;
            btn.dataset.listening = String(live);
            setText(btn, live ? '🔴 Speaking… (release to run)' : '🎙 Hold to Speak (or hold `)');
        }

        onVoiceInterim(preview) {
            if (!this.active || !this.root) return;
            const fb = this.root.querySelector('.la-tut-feedback');
            if (fb) {
                fb.dataset.kind = 'info';
                setText(fb, `Hearing: "… ${preview}"`);
            }
        }

        onMeterLevel(db, maxDb, tripped) {
            if (!this.active || !this.root) return;
            const fill = this.root.querySelector('.la-tut-meter-fill');
            const limit = this.root.querySelector('.la-tut-meter-limit');
            const readout = this.root.querySelector('.la-tut-meter-readout');
            if (!fill) return;
            const pct = Math.max(0, Math.min(100, ((db + 60) / 60) * 100));
            fill.style.width = `${pct.toFixed(1)}%`;
            const over = maxDb !== null && (tripped || db > maxDb);
            const near = maxDb !== null && !over && db > maxDb - 5;
            fill.style.backgroundColor = over ? '#ef4444' : near ? '#f59e0b' : '#22c55e';
            if (limit && maxDb !== null) {
                limit.style.left = `${Math.max(0, Math.min(100, ((maxDb + 60) / 60) * 100)).toFixed(1)}%`;
            }
            if (readout) {
                setText(readout, maxDb === null ? `${Math.round(db)} dB` : `${Math.round(db)} / ${maxDb} dB`);
            }
        }

        onVoiceUtterance({ text, wasTooLoud, directInsert = false, peakDb, maxDb }) {
            if (!this.active) return;
            const lvl = TUTORIAL_LEVELS[this.levelIndex];
            const sb = this.sandbox;
            sb.lastTranscript = text;
            sb.flashOk = false;

            if (wasTooLoud) {
                sb.lastStatus = `🔇 Too loud (${peakDb} dB > max ${maxDb} dB) — Blocked! Speak softer to keep the office quiet.`;
                sb.lastStatusKind = 'warn';
                if (lvl.id === 'db-guard') this._completeStep('saw-loud');
                this._render();
                return;
            }

            if (!text) return;

            const cleanLower = VoiceCaptionOps.cleanCommand(text).toLowerCase();
            if (/^(?:next\s+(?:quest|level|step)|continue\s+tutorial)$/.test(cleanLower)) {
                if (this.finished) { this.close({ markDone: true }); return; }
                if (this.levelIndex < TUTORIAL_LEVELS.length - 1) this._loadLevel(this.levelIndex + 1);
                else { this.finished = true; setTutorialCompletedRev(TUTORIAL_REVISION); this._render(); }
                return;
            }
            if (/^(?:(?:previous|prev)\s+(?:quest|level))$/.test(cleanLower)) {
                if (this.finished) { this.finished = false; this._loadLevel(TUTORIAL_LEVELS.length - 1); }
                else if (this.levelIndex > 0) this._loadLevel(this.levelIndex - 1);
                return;
            }
            if (/^reset\s+sandbox$/.test(cleanLower)) {
                this._resetSandbox();
                this._render();
                return;
            }
            if (this.finished) return;

            const prevCaption = sb.caption;
            const prevMode = sb.mode;
            const prevClip = sb.clipNumber;
            const prevSpeed = sb.speed;
            const bridge = this._createSandboxBridge();
            let ok = true;
            if (directInsert) {
                const special = VoiceSpelling.apply(text, bridge);
                if (special === null) {
                    bridge.dictateText(text);
                    sb.lastStatus = `Direct inserted: "${text}"`;
                } else ok = special;
            } else {
                ok = VoiceCommandRouter.route(text, bridge);
            }
            sb.lastStatusKind = ok ? 'success' : 'warn';

            if (/\breplace\s+all\b/i.test(cleanLower) && sb.caption !== prevCaption) sb.didReplaceAll = true;
            else if (/\b(?:replace|change|fix)\s+from\b/i.test(cleanLower) && (sb.caption !== prevCaption || sb.mode === 'DICTATE')) sb.didReplaceRange = true;
            else if (/\b(?:replace|change|fix)\b/i.test(cleanLower) && sb.caption !== prevCaption) sb.didReplaceSingle = true;
            if (/^(?:(?:in|on)\s+(?:the\s+)?(?:left|right|both)\s+hands?\s+)?(?:insert|add)\s+.+\s+(?:before|after|at\s+(?:the\s+)?(?:start|beginning|end))\b/i.test(cleanLower) && sb.caption !== prevCaption) sb.didRelInsert = true;

            if (lvl.id === 'ptt-vs-auto') {
                if (sb.clipNumber !== prevClip || sb.lastAction === 'next' || sb.lastAction === 'replay') this._completeStep('v-nav');
                if (sb.micStopped || /^(?:cancel|command\s+mode|stop\s+listening|mic\s+off)$/i.test(cleanLower)) this._completeStep('v-ctrl');
            } else if (lvl.id === 'db-guard') {
                if (ok) this._completeStep('did-soft');
            } else if (lvl.id === 'nav-playback') {
                if (sb.clipNumber === 4) this._completeStep('jump4');
                if (sb.speed !== prevSpeed || String(sb.lastAction || '').startsWith('speed:') || ['faster', 'slower'].includes(sb.lastAction)) this._completeStep('spd');
                if (['step', 'backstep', 'replay', 'loop', 'play'].includes(sb.lastAction)) this._completeStep('step');
            } else if (lvl.id === 'panels-ui') {
                if (sb.lastAction === 'fullscreen') this._completeStep('p-fs');
                if (['captions', 'scale'].includes(sb.lastAction)) this._completeStep('p-vis');
                if (['suggestions', 'descriptions'].includes(sb.lastAction) || String(sb.lastAction || '').startsWith('panel:') || String(sb.lastAction || '').startsWith('sugg:') || String(sb.lastAction || '').startsWith('desc:') || sb.caption !== prevCaption) this._completeStep('p-side');
            } else if (lvl.id === 'main-hand-control') {
                if (['field:Left Hand', 'field:Right Hand', 'field:Both Hands'].includes(sb.lastAction)) this._completeStep('mh-sel');
                if (sb.caption !== prevCaption && /\b(?:remove|delete|cut|drop)\s+(?:the\s+)?(?:left|right)\s+hand\b/i.test(cleanLower)) this._completeStep('mh-rem');
                if (sb.caption !== prevCaption && /\b(?:add\s+(?:the\s+)?(?:left|right|both)\s+hands?|^(?:left|right)\s+hand\s+)/i.test(cleanLower)) this._completeStep('mh-add');
                if (sb.lastAction === 'swap-hands') this._completeStep('mh-swap');
            } else if (lvl.id === 'main-partial-update') {
                if (sb.caption !== prevCaption && /\bshorten\b/i.test(cleanLower)) this._completeStep('mp-short');
                if (sb.caption !== prevCaption && /\b(?:replace|change|fix)\b/i.test(cleanLower)) this._completeStep('mp-rep');
                if (sb.didSelect || (sb.caption !== prevCaption && /\b(?:remove|delete|cut|drop)\b/i.test(cleanLower)) || sb.didCursorJump) this._completeStep('mp-sel');
                if ((sb.mode === 'DICTATE' && /^(?:update|edit|rewrite)\s+(?:the\s+)?(?:left|right|both)/i.test(cleanLower)) ||
                    (prevMode === 'DICTATE' && sb.caption !== prevCaption) ||
                    (prevMode === 'COMMAND' && /^(?:update|edit|rewrite)\s+(?:the\s+)?(?:left|right|both)\s+.+/i.test(cleanLower) && sb.caption !== prevCaption)) {
                    this._completeStep('mp-full');
                }
            } else if (lvl.id === 'main-specific-pos') {
                if (sb.didCursorJump && /\b(?:left|right|both)\s+hands?\b/i.test(cleanLower) && !/\b(?:before|after)\b/i.test(cleanLower)) this._completeStep('pos-hand');
                if (sb.didCursorJump && /\b(?:before|after|next\s+word|previous\s+word|prev\s+word|go\s+to\s+start|go\s+to\s+end)\b/i.test(cleanLower)) this._completeStep('pos-word');
                if (sb.didRelInsert) this._completeStep('pos-ins');
            } else if (lvl.id === 'replace-ops') {
                if (sb.didReplaceSingle) this._completeStep('r-one');
                if (sb.didReplaceAll) this._completeStep('r-all');
                if (sb.didReplaceRange) this._completeStep('r-rng');
            } else if (lvl.id === 'delete-undo') {
                if (sb.didDelete) this._completeStep('d-cut');
                if (sb.didClear) this._completeStep('d-clr');
                if (sb.didUndo) this._completeStep('d-undo');
            } else if (lvl.id === 'select-cycle') {
                if (sb.didSelect) this._completeStep('s-sel');
                if (sb.didSelect && (sb.didDelete || sb.caption !== prevCaption)) this._completeStep('s-act');
            } else if (lvl.id === 'dictate-append') {
                if (sb.caption !== prevCaption && sb.lastAction === 'dictated') this._completeStep('did-append');
                if (sb.enteredDictate && (sb.exitedDictate || sb.mode === 'COMMAND')) this._completeStep('did-mode');
            } else if (lvl.id === 'errors-metadata') {
                if (sb.caption !== prevCaption && /remain idle|cannot be identified/i.test(sb.caption)) this._completeStep('e-tpl');
                if (sb.lastAction === 'scene' || (String(sb.lastAction || '').startsWith('field:') && sb.lastAction !== 'field:multiple')) this._completeStep('e-meta');
                if (sb.nativeErrorOpened || sb.multipleActions || sb.mode === 'AWAITING_ERROR') this._completeStep('e-adv');
            } else if (lvl.id === 'workflow-boss') {
                if (['next-flagged', 'previous-flagged'].includes(sb.lastAction)) this._completeStep('b-mark');
                if (sb.lastAction === 'confirm' || sb.lastAction === 'cancel-confirm' || sb.draftSaved) this._completeStep('b-conf');
                if (sb.taskSubmitted) this._completeStep('b-sub');
            }

            this._render();
        }

        _completeStep(stepId) {
            const lvl = TUTORIAL_LEVELS[this.levelIndex];
            if (!lvl) return;
            this.stepDone.add(stepId);
            const allCleared = lvl.steps.every(s => this.stepDone.has(s.id));
            if (allCleared && !this.completedLevels.has(lvl.id)) {
                this.completedLevels.add(lvl.id);
                this.xp += lvl.xp;
                this.streak++;
                this.sandbox.lastStatus = `🎉 Quest Cleared! +${lvl.xp} XP — say "Next quest" or click Next →`;
                this.sandbox.lastStatusKind = 'success';
                if (this.completedLevels.size === TUTORIAL_LEVELS.length) {
                    setTutorialCompletedRev(TUTORIAL_REVISION);
                }
            }
        }

        _onKey(event) {
            if (!this.active) return;
            const chord = shortcutKey(event);
            const action = shortcutAction(chord, false);
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopImmediatePropagation();
                if (!event.repeat) this.close({ markDone: false });
                return;
            }
            if (isVoiceHoldAction(action)) {
                event.preventDefault();
                event.stopImmediatePropagation();
                if (!event.repeat) {
                    voiceController.startPushToTalk('key', {
                        code: event.code, key: event.key, altKey: event.altKey, ctrlKey: event.ctrlKey, metaKey: event.metaKey, shiftKey: event.shiftKey
                    }, { directInsert: action === 'voice-dictate' });
                    this.onMicStateChange();
                }
                return;
            }
            const lvl = TUTORIAL_LEVELS[this.levelIndex];
            if (!this.finished && lvl.id === 'main-partial-update' && action === 'reverse-action') {
                event.preventDefault();
                event.stopImmediatePropagation();
                if (!event.repeat) this.onVoiceUtterance({ text: 'reverse right hand action' });
                return;
            }
            if (!this.finished && lvl?.id === 'workspace-keys' && !event.repeat &&
                [' ', 'e', 'E', 'f', 'F', 'j', 'J', '=', '-', 'ArrowRight', 'ArrowLeft'].includes(event.key)) {
                event.preventDefault();
                event.stopImmediatePropagation();
                this._handlePracticeKey(event.key === ' ' ? 'Space' : event.key.toUpperCase());
                return;
            }
            if (!event.target.closest?.('input, textarea')) {
                event.stopImmediatePropagation();
            }
        }

        _positionSpotlight() {
            if (!this.active || !this.spotlightEl) return;
            const lvl = this.finished ? null : TUTORIAL_LEVELS[this.levelIndex];
            const ui = this.annotator?.ui;
            const target = lvl?.spotlight && ui ? ui.querySelector(lvl.spotlight) : null;
            if (!target || !target.isConnected) {
                this.spotlightEl.hidden = true;
                return;
            }
            if (ui && ui.dataset.laToolbar === 'idle') ui.dataset.laToolbar = 'awake';
            const rect = target.getBoundingClientRect();
            if (!rect.width || !rect.height) {
                this.spotlightEl.hidden = true;
                return;
            }
            const pad = 5;
            this.spotlightEl.hidden = false;
            this.spotlightEl.style.top = `${Math.max(2, rect.top - pad)}px`;
            this.spotlightEl.style.left = `${Math.max(2, rect.left - pad)}px`;
            this.spotlightEl.style.width = `${rect.width + pad * 2}px`;
            this.spotlightEl.style.height = `${rect.height + pad * 2}px`;
            setText(this.spotlightEl.querySelector('.la-tut-spotlight-tag'), lvl.spotlightLabel || 'Look here');
        }

        _renderCaptionHTML(text, selection) {
            const esc = s => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
            if (!text) return '<em style="color:#64748b">(empty caption)</em>';
            if (!selection) return esc(text);
            const s = Math.max(0, Math.min(text.length, selection.start));
            const e = Math.max(s, Math.min(text.length, selection.end));
            if (s === e) {
                return `${esc(text.slice(0, s))}<span class="la-tut-caret"></span>${esc(text.slice(s))}`;
            }
            return `${esc(text.slice(0, s))}<mark class="la-tut-sel">${esc(text.slice(s, e))}</mark>${esc(text.slice(e))}`;
        }

        _renderVisualStage(lvl, sb) {
            if (!lvl.visualMode) return '';
            const esc = s => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
            if (lvl.visualMode === 'player' || lvl.visualMode === 'panels' || lvl.visualMode === 'rework') {
                const segs = [1, 2, 3, 4, 5].map(n => {
                    const isCur = sb.clipNumber === n;
                    const isFlag = lvl.visualMode === 'rework' && sb.flaggedClips.includes(n);
                    const isDone = sb.confirmedClips.has(n);
                    return `<div class="la-tut-seg" data-current="${isCur}" data-flagged="${isFlag}" data-done="${isDone}">Clip ${n}${isFlag ? ' ⚑' : isDone ? ' ✓' : ''}</div>`;
                }).join('');
                return `
                    <div class="la-tut-stage" data-fs="${sb.fullscreen}">
                        <div class="la-tut-stage-top">
                            <span>${sb.playing ? '▶ Playing' : '⏸ Paused'} · Clip ${sb.clipNumber}/5 · ${sb.mediaTime.toFixed(2)}s</span>
                            <span>Loop: <strong>${sb.loop ? 'ON' : 'OFF'}</strong> · Speed: <strong>${sb.speed}×</strong> · FS: <strong>${sb.fullscreen ? 'ON' : 'OFF'}</strong>${sb.draftSaved ? ' · 💾 Saved' : ''}${sb.taskSubmitted ? ' · 🚀 Submitted' : ''}</span>
                        </div>
                        <div class="la-tut-stage-screen">
                            <div class="la-tut-stage-panels">
                                <span class="la-tut-panel-chip" data-open="${sb.suggestionsOpen}">💡 Suggestions: ${sb.suggestionsOpen ? 'OPEN' : 'Off'}</span>
                                <span class="la-tut-panel-chip" data-open="${sb.descriptionsOpen}">📋 Descriptions: ${sb.descriptionsOpen ? 'OPEN' : 'Off'}</span>
                                <span class="la-tut-panel-chip" data-open="${sb.commandsOpen}">📖 Voice Cmds: ${sb.commandsOpen ? 'OPEN' : 'Off'}</span>
                                ${sb.nativeErrorOpened ? '<span class="la-tut-panel-chip" data-open="true">⚠️ Native Error Dialog OPEN</span>' : ''}
                            </div>
                            <div class="la-tut-stage-caption" data-hidden="${!sb.captionVisible}">${sb.captionVisible ? esc(sb.caption || '(empty)') : 'Captions Hidden (press C or say "Show captions")'}</div>
                        </div>
                        <div class="la-tut-scale" data-hidden="${!sb.scaleVisible}">${segs}</div>
                    </div>
                `;
            }
            if (lvl.visualMode === 'fields') {
                const hands = ['Left Hand', 'Right Hand', 'Both Hands'].map(h =>
                    `<span class="la-tut-panel-chip" data-open="${sb.handField === h}">${h}</span>`
                ).join('');
                const moves = ['Small', 'Large'].map(m =>
                    `<span class="la-tut-panel-chip" data-open="${sb.motionField === m}">${m}</span>`
                ).join('');
                return `
                    <div class="la-tut-stage">
                        <div class="la-tut-stage-top"><span>Live Mock Clip Action Rail</span><span>${sb.nativeErrorOpened ? '⚠️ Native Return Modal Triggered!' : 'Native Controls Sync Live'}</span></div>
                        <div class="la-tut-stage-panels">
                            ${hands}
                            ${moves}
                            <span class="la-tut-panel-chip" data-open="${sb.multipleActions}">Multiple Actions: ${sb.multipleActions ? 'ON' : 'Off'}</span>
                            <span class="la-tut-panel-chip" data-open="${Boolean(sb.scene)}">Scene: ${sb.scene ? esc(sb.scene) : '(empty)'}</span>
                        </div>
                    </div>
                `;
            }
            return '';
        }

        _render() {
            if (!this.root) return;
            const totalXp = TUTORIAL_LEVELS.reduce((acc, l) => acc + l.xp, 0);
            const pct = Math.round((this.xp / totalXp) * 100);
            const lvl = TUTORIAL_LEVELS[this.levelIndex];
            const sb = this.sandbox;
            const esc = s => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

            setText(
                this.root.querySelector('.la-tut-level-pill'),
                this.finished ? '🏆 TRAINING COMPLETE' : `🎮 LEVEL ${this.levelIndex + 1} / ${TUTORIAL_LEVELS.length}`
            );
            const corePill = this.root.querySelector('.la-tut-core-pill');
            if (corePill) corePill.hidden = this.finished || !lvl.core;

            this.root.querySelector('.la-tut-xp-fill').style.width = `${pct}%`;
            setText(this.root.querySelector('.la-tut-xp-label'), `⭐ ${this.xp} / ${totalXp} XP`);
            const streakEl = this.root.querySelector('.la-tut-streak');
            streakEl.hidden = this.streak < 2;
            if (this.streak >= 2) setText(streakEl, `🔥 ${this.streak}x Streak`);

            const mapEl = this.root.querySelector('.la-tut-map');
            mapEl.innerHTML = TUTORIAL_LEVELS.map((item, idx) => {
                const done = this.completedLevels.has(item.id);
                const state = !this.finished && idx === this.levelIndex ? 'active' : done ? 'done' : 'todo';
                return `<button type="button" class="la-tut-node" data-tut-jump="${idx}" data-state="${state}" data-core="${Boolean(item.core)}" title="${esc(item.title)}">${done ? '✓' : (item.core ? '★' : idx + 1)}</button>`;
            }).join('');

            const body = this.root.querySelector('.la-tut-body');
            const prevBtn = this.root.querySelector('[data-tut-prev]');
            const nextBtn = this.root.querySelector('[data-tut-next]');
            const skipBtn = this.root.querySelector('[data-tut-skip]');

            if (this.finished) {
                prevBtn.disabled = false;
                skipBtn.hidden = true;
                setText(nextBtn, '🚀 Start Annotating');
                body.innerHTML = `
                    <div class="la-tut-trophy">
                        <div class="la-tut-trophy-emoji">🏆</div>
                        <h3>Certified Labour Voice Annotation Pilot!</h3>
                        <p>You cleared <strong>${this.completedLevels.size} / ${TUTORIAL_LEVELS.length}</strong> quests and earned <strong>${this.xp} / ${totalXp} XP</strong>.</p>
                        <p style="margin-top:6px;font-size:12px;color:#94a3b8;">Replay anytime via <strong>🎮 Tutorial</strong> or by saying <code>start tutorial</code>.</p>
                        <div style="margin-top:12px;display:flex;justify-content:center;gap:8px;flex-wrap:wrap;">
                            <button type="button" class="la-tut-btn" data-tut-replay>↺ Replay All 14 Quests</button>
                            <button type="button" class="la-tut-btn la-tut-btn-primary" data-tut-finish>🚀 Start Working</button>
                        </div>
                    </div>
                    <div class="la-tut-cards">
                        <div class="la-tut-mini"><code>select / remove / add left hand</code><div>Select button · delete line &amp; switch hand · add above Right hand</div></div>
                        <div class="la-tut-mini"><code>shorten left / right / both · update left</code><div>Strip redundant "the left/right hand" or rewrite that hand body</div></div>
                        <div class="la-tut-mini"><code>in left hand replace X with Y</code><div>Partial update or <code>select [word] on left hand</code> without touching Right hand</div></div>
                        <div class="la-tut-mini"><code>go to / start of left hand · before [Y]</code><div>Jump cursor to exact position or <code>insert [X] before [Y]</code></div></div>
                        <div class="la-tut-mini"><code>cut / remove from A to B · undo</code><div>Clean range cut + <code>clear caption</code> + 25-step <code>undo</code></div></div>
                        <div class="la-tut-mini"><code>Hold &#96; / V · error … · confirm / submit</code><div>PTT or Auto (persists on Submit) · error templates · <code>Cmds</code></div></div>
                    </div>
                `;
                this._positionSpotlight();
                return;
            }

            skipBtn.hidden = false;
            prevBtn.disabled = this.levelIndex === 0;
            const cleared = this.completedLevels.has(lvl.id);
            setText(nextBtn, this.levelIndex === TUTORIAL_LEVELS.length - 1 ? 'Finish & Claim Trophy 🏆' : (cleared ? 'Next Quest →' : 'Next →'));

            const cardsHtml = lvl.cards.map((card, idx) => {
                const tried = this.triedCards.has(`${lvl.id}:${idx}`);
                return `
                    <div class="la-tut-mini" data-tried="${tried}">
                        <div class="la-tut-mini-top">
                            <code>${esc(card.cmd)}</code>
                            <button type="button" class="la-tut-try-chip" data-tut-card-try="${idx}">${tried ? '✓ Tried' : '▶ Try'}</button>
                        </div>
                        <div>${esc(card.desc)}</div>
                    </div>
                `;
            }).join('');

            const stepsHtml = lvl.steps.map(st => {
                const done = this.stepDone.has(st.id) || cleared;
                return `<div class="la-tut-step" data-done="${done}"><span>${done ? '✅' : '⬜'}</span><span>${esc(st.label)}</span></div>`;
            }).join('');

            const maxDb = voiceController.volumeGuard.maxDb;
            const limitPct = maxDb === null ? 80 : Math.max(0, Math.min(100, ((maxDb + 60) / 60) * 100));
            const meterHtml = (lvl.showMeter || lvl.allowMic) ? `
                <div class="la-tut-meter-row" ${lvl.showMeter ? '' : 'style="padding:5px 9px;"'}>
                    <span style="font-size:11.5px;color:#cbd5e1;font-weight:700;">🎚 Live Mic dB:</span>
                    <div class="la-tut-meter-track">
                        <div class="la-tut-meter-fill"></div>
                        <div class="la-tut-meter-limit" style="left:${limitPct.toFixed(1)}%" ${maxDb === null ? 'hidden' : ''}></div>
                    </div>
                    <span class="la-tut-meter-readout">${maxDb === null ? 'Limit Off' : `Max ${maxDb} dB`}</span>
                </div>
            ` : '';

            const diffHtml = (sb.prevCaption !== null && sb.prevCaption !== sb.caption) ? `
                <div class="la-tut-diff"><strong>Changed:</strong> <del>${esc(sb.prevCaption || '(empty)')}</del> → <ins>${esc(sb.caption || '(empty)')}</ins></div>
            ` : '';

            body.innerHTML = `
                <div class="la-tut-hero">
                    <div class="la-tut-icon">${lvl.icon}</div>
                    <div>
                        <h2>${esc(lvl.title)}</h2>
                        <p>${esc(lvl.desc)}</p>
                    </div>
                </div>
                <div class="la-tut-cards">${cardsHtml}</div>
                <div class="la-tut-arena">
                    <div class="la-tut-arena-bar">
                        <div class="la-tut-arena-badges">
                            <span class="la-tut-badge" data-mode="${sb.mode}">Mode: ${sb.mode}</span>
                            <span class="la-tut-badge" data-active="true">Clip ${sb.clipNumber}${sb.confirmedClips.has(sb.clipNumber) ? ' ✓ Confirmed' : ''}</span>
                            <span class="la-tut-badge">${esc(sb.handField)}</span>
                            <span class="la-tut-badge">${esc(sb.motionField)}</span>
                            ${sb.speed !== 1 ? `<span class="la-tut-badge">${sb.speed}×</span>` : ''}
                            ${sb.scene ? `<span class="la-tut-badge">Scene: ${esc(sb.scene)}</span>` : ''}
                        </div>
                        <button type="button" class="la-tut-btn" data-tut-reset style="min-height:24px;padding:2px 8px;font-size:11px;">↺ Reset Sandbox</button>
                    </div>
                    ${this._renderVisualStage(lvl, sb)}
                    <div class="la-tut-caption-box" data-flash="${sb.flashOk ? 'ok' : ''}">${this._renderCaptionHTML(sb.caption, sb.selection)}</div>
                    ${diffHtml}
                    ${meterHtml}
                    <div class="la-tut-quest" data-cleared="${cleared}">
                        <div class="la-tut-quest-title">${cleared ? `✅ QUEST CLEARED (+${lvl.xp} XP)` : `🎯 ${esc(lvl.questTitle)}`}</div>
                        <div class="la-tut-steps">${stepsHtml}</div>
                        <div class="la-tut-actions">
                            ${lvl.allowMic ? `<button type="button" class="la-tut-btn la-tut-btn-mic" data-tut-mic ${voiceController.supported ? '' : 'disabled'}>🎙 Hold to Speak (or hold &#96;)</button>` : ''}
                            <span style="font-size:11px;color:#94a3b8;">Tip: click <strong>▶ Try</strong> on any card above to watch it live, or say <code>"next quest"</code> to advance!</span>
                        </div>
                        <div class="la-tut-feedback" data-kind="${sb.lastStatusKind}">${esc(sb.lastStatus)}</div>
                    </div>
                </div>
            `;
            this.onMicStateChange();
            this._positionSpotlight();
        }
    }

    const tutorialManager = new TutorialManager();
    let host;
    let voiceController, VoiceCommandRouter, VoiceCaptionOps, VoiceSpelling;
    let SPEEDS, ERROR_TEXTS, HAND_TEXTS, VOICE_MAX_DB_DEFAULT;
    let shortcutKey, shortcutAction, isVoiceHoldAction, swapCaptionHands, setText;

    function launch() {
        const annotator = host?.workspace();
        if (!annotator) {
            window.alert('Open a labeling workspace with TargetJS.v1.1.6.js enabled to start the tutorial.');
            return;
        }
        tutorialManager.open(annotator);
    }

    function addLauncher(container) {
        if (!container || container.querySelector('[data-practice-launcher]')) return;
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.practiceLauncher = '';
        button.textContent = '🎮 Tutorial';
        button.title = 'Launch interactive game tutorial';
        button.addEventListener('click', event => {
            event.stopPropagation();
            launch();
        });
        container.append(button);
    }

    // Either userscript may load first. The handshake happens once per page.
    function connect(event) {
        if (host || typeof event.detail !== 'function') return;
        const api = event.detail(tutorialManager);
        if (!api) return;
        host = api;
        ({ voiceController, VoiceCommandRouter, VoiceCaptionOps, VoiceSpelling,
            SPEEDS, ERROR_TEXTS, HAND_TEXTS, VOICE_MAX_DB_DEFAULT,
            shortcutKey, shortcutAction, isVoiceHoldAction, swapCaptionHands, setText } = host);
        document.removeEventListener('labour:practice-host', connect);
        document.head.append(style);
        const ui = host.workspace()?.ui;
        addLauncher(ui?.querySelector('.la-toolbar'));
        addLauncher(ui?.querySelector('.la-voice-help .la-shortcut-header'));
    }

    tutorialManager.addLauncher = addLauncher;
    tutorialManager.launch = launch;
    tutorialManager.commandGroup = {
        title: 'Practice',
        items: [['start tutorial / open tutorial', 'Launch the interactive game tutorial anytime']]
    };
    tutorialManager.matchesCommand = text => /^(?:start|open|show|replay|run)\s+tutorial$/i.test(text);
    document.addEventListener('labour:practice-host', connect);
    document.dispatchEvent(new CustomEvent('labour:practice-ready'));
    if (typeof GM_registerMenuCommand === 'function') GM_registerMenuCommand('Open Labour Voice tutorial', launch);

})();
