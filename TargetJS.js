// ==UserScript==
// @name         Labour Voice annotation script
// @namespace    labour-keyboard
// @version      1.1.5
// @description  Keyboard-first clip review, fixed-speed looping, in-video caption editing, push-to-talk/auto voice assistant, and interactive game tutorial.
// @match        http://120.79.192.226/workspace/label*
// @match        http://120.79.192.226/tasks/assigned*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        unsafeWindow
// @connect      sshdannotatorcolector.onrender.com
// @connect      127.0.0.1
// @connect      localhost
// @run-at       document-idle
// ==/UserScript==

(() => {
    'use strict';

    const ROOT = '.task-caption-workspace';
    const CARD = '.action-card';
    const SEGMENT = '.timeline-segment';
    const MEDIA_WATCHDOG_MS = 350;
    const MEDIA_RETRY_MS = 200;
    const MEDIA_LOAD_TIMEOUT_MS = 30000;
    const FALLBACK_FRAME_DURATION = 1 / 24;
    const MEDIA_CLOCK_PRECISION = 0.000001; // HTML media times can be quantized to microseconds.
    const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
    // Office quiet-voice policy (measured in dBFS: -60 = silence, 0 = loudest).
    // Calibrate VOICE_MAX_DB_DEFAULT on your team's headsets, then set VOICE_DB_LOCKED = true to enforce uniformly.
    const VOICE_MAX_DB_DEFAULT = -15;
    const VOICE_DEBUG = true; // Development diagnostics; speech transcripts appear locally in DevTools.
    // Local, silent pronunciation learning; no panel, audio capture, telemetry,
    // or new network service. Set false to disable this layer entirely.
    const VOICE_PERSONAL_LEARNING = true;
    const VOICE_DB_LOCKED = false;
    const VOICE_DB_SUSTAIN_MS = 140;
    const VOICE_PTT_TAIL_MS = 260; // Keep mic alive briefly after keyup so final syllable isn't clipped.
    const VOICE_AUTO_DICTATE_IDLE_MS = 10000;
    const VOICE_AUTO_SESSION_KEY = 'labour.annotator.voice.auto.session';
    const VOICE_DB_STORAGE_KEY = 'labour.voice.maxDb.v2';
    const VOICE_LOCAL_PROTOCOL_VERSION = 2;
    const VOICE_LOCAL_URL = 'http://127.0.0.1:8001';
    const VOICE_LOCAL_WS_URL = 'ws://127.0.0.1:8001/ws/stream';
    const VOICE_LOCAL_USER_KEY = 'labour.voice.localUser.v1';
    const VOICE_LOCAL_FILTER_KEY = 'labour.voice.localFilter.v1';
    const VOICE_DB_PRESETS = [
        { label: 'Whisper', db: -26 },
        { label: 'Quiet', db: -22 },
        { label: 'Low', db: -18 },
        { label: 'Moderate', db: -15 },
        { label: 'Normal', db: -12 },
        { label: 'Off', db: null },
    ];
    // Interactive Game Tutorial config:
    // Automatically runs once per PC the first time an annotator opens the workspace,
    // then stays OFF until you increment TUTORIAL_REVISION (e.g. 1 -> 2) in a future version
    // or someone clicks the "Tutorial" button in the toolbar.
    const TUTORIAL_REVISION = 1;
    const TUTORIAL_AUTO_RUN = true;
    const TUTORIAL_STORAGE_KEY = 'labour.voice.tutorial.completedRev.v1';
    const STYLE_ID = 'labour-annotator-overlay-style';
    const nativeSetValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    let workspace;
    let syncFrame;

    if (document.getElementById(STYLE_ID)) return;
    document.getElementById('labour-v20-counter')?.remove();

    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
        .labour-workbench .playback-rate { display: none !important; }
        .labour-workbench .video-frame { isolation: isolate; scroll-margin: 18px; }
        .labour-workbench [data-labour-clip="active"] {
            outline: 2px solid #38bdf8 !important; outline-offset: -2px;
        }
        .labour-workbench .action-card[data-labour-clip="active"] { outline-offset: -2px; }
        .labour-workbench .timeline-segment[data-labour-clip="checked"] {
            box-shadow: inset 0 -3px #34d399;
        }
        @media (min-width: 880px) {
            .labour-workbench .caption-layout {
                display: grid; grid-template-columns: minmax(0, 2fr) minmax(240px, 1fr);
                align-items: start;
            }
            .labour-workbench .caption-left { min-width: 0; }
            .labour-workbench .action-list {
                min-width: 0; max-height: min(760px, 83vh);
                overflow-y: auto; overscroll-behavior-y: contain;
            }
        }
        .labour-annotator-ui {
            position: absolute; inset: 0; z-index: 20; pointer-events: none;
            color: #f8fafc; font: 500 13px/1.4 system-ui, sans-serif;
            text-align: left; user-select: none;
        }
        .labour-annotator-ui [hidden] { display: none !important; }
        .labour-annotator-ui .la-progress {
            position: absolute; top: 10px; left: 10px; margin: 0;
            max-width: calc(100% - 20px); padding: 4px 9px; border-radius: 6px;
            background: #111827e8; font-size: 12px; pointer-events: none;
        }
        .labour-annotator-ui .la-controls {
            position: absolute; top: 40px; left: 10px; right: 10px;
            bottom: 10px; display: flex; flex-direction: column; align-items: flex-start;
            gap: 4px; pointer-events: none;
        }
        .labour-annotator-ui .la-toolbar {
            box-sizing: border-box; width: fit-content; max-width: 100%;
            display: flex; flex-wrap: wrap; gap: 4px;
            align-items: center; padding: 4px; border-radius: 8px;
            background: #111827f2; opacity: 0;
            transition: opacity 100ms ease;
        }
        .video-frame:hover .la-toolbar, .video-frame:is(:fullscreen, .la-persistent-fullscreen) .la-toolbar,
        .labour-annotator-ui:focus-within .la-toolbar,
        .labour-annotator-ui[data-panel] .la-toolbar { opacity: 1; }
        .video-frame:hover .la-toolbar :is(button, select),
        .video-frame:is(:fullscreen, .la-persistent-fullscreen) .la-toolbar :is(button, select),
        .labour-annotator-ui:focus-within .la-toolbar :is(button, select),
        .labour-annotator-ui[data-panel] .la-toolbar :is(button, select) {
            pointer-events: auto;
        }
        .labour-annotator-ui :is(button, select, input, textarea) { font: inherit; }
        .labour-annotator-ui :is(button, select) {
            min-height: 29px; padding: 3px 8px; border: 1px solid #475569;
            border-radius: 5px; color: #f8fafc; background: #1e293b;
            cursor: pointer;
        }
        .labour-annotator-ui button:hover { background: #334155; }
        .labour-annotator-ui :is(button, select, textarea):focus-visible {
            outline: 2px solid #38bdf8; outline-offset: 1px;
        }
        .labour-annotator-ui button[aria-pressed="true"] { background: #075985; }
        .labour-annotator-ui button:disabled { opacity: .48; cursor: default; }
        .labour-annotator-ui :is(.la-caption, .la-editor textarea) {
            color: #fff;
            font: 700 clamp(14px, 1.7vw, 18px)/1.3 Arial, "Liberation Sans", system-ui, sans-serif;
            text-shadow:
                -1px -1px 0 #141414, 0 -1px 0 #141414, 1px -1px 0 #141414,
                -1px  0   0 #141414,                     1px  0   0 #141414,
                -1px  1px 0 #141414, 0  1px 0 #141414, 1px  1px 0 #141414;
        }
        .labour-annotator-ui :is(.la-caption, .la-editor) {
            position: absolute; inset-inline: 0; bottom: 10px;
            width: min(94%, 740px); margin-inline: auto;
        }
        .labour-annotator-ui .la-caption {
            display: grid; gap: 3px; max-height: 30%; overflow: hidden;
            text-align: center; overflow-wrap: anywhere; pointer-events: none;
        }
        .labour-annotator-ui .la-caption span {
            padding: 1px 5px; border-radius: 3px;
            background: rgb(0 0 0 / 14%); white-space: pre-wrap;
            -webkit-box-decoration-break: clone; box-decoration-break: clone;
        }
        @media (max-width: 640px) {
            .labour-annotator-ui .la-caption { max-height: 55%; }
        }
        .labour-annotator-ui .la-editor textarea {
            display: block; box-sizing: border-box; width: 100%; resize: none;
            height: clamp(50px, 11vh, 90px); max-height: min(110px, 23vh);
            min-height: 3.1em; padding: 4px 7px;
            border: 1px solid #7dd3fc; border-radius: 5px;
            background: rgb(0 0 0 / 24%); caret-color: #fff; pointer-events: auto;
        }
        @supports (field-sizing: content) {
            .labour-annotator-ui .la-editor textarea { field-sizing: content; height: auto; }
        }
        .labour-annotator-ui .la-buffering-indicator { display:none; color:#bae6fd; padding:2px 4px; }
        .labour-annotator-ui[data-media-waiting="true"] .la-buffering-indicator { display:inline; }
        /* Same translucent surface as the clip-descriptions rail. */
        .labour-annotator-ui .la-typing-assist {
            position:absolute;left:4px;right:auto;top:78px;z-index:2;
            display:flex;flex-direction:column;gap:4px;box-sizing:border-box;
            width:calc(var(--la-rail) - 8px);max-width:none;
            height:min(370px,64%,calc(100% - 120px));min-height:82px;
            padding:5px 6px;background:rgb(0 0 0 / 16%);
            border:1px solid rgb(255 255 255 / 38%);border-radius:7px;
            color:white;text-shadow:-1px 0 #141414,1px 0 #141414,0 -1px #141414,0 1px #141414;
            font:600 12px/1.3 Arial,"Liberation Sans",system-ui,sans-serif;pointer-events:auto;
        }
        .labour-annotator-ui[data-la-narrow] .la-typing-assist {width:min(230px,42%);}
        .labour-annotator-ui .la-typing-head {display:flex;align-items:center;gap:4px;}
        .labour-annotator-ui .la-typing-head strong {flex:1;}
        .labour-annotator-ui :is(.la-typing-count,.la-typing-instructions) {font-size:10px;color:white;}
        .labour-annotator-ui .la-typing-tabs {display:flex;flex-wrap:wrap;gap:3px;}
        .labour-annotator-ui .la-chip-list {
            display:flex;flex-direction:column;align-items:stretch;gap:3px;
            min-height:0;flex:1;overflow:auto;overscroll-behavior:contain;
        }
        .labour-annotator-ui .la-typing-assist button {
            min-width:0;min-height:22px!important;padding:2px 5px!important;
            font:500 11px/1.25 system-ui,sans-serif!important;white-space:normal;text-align:left;
            border:1px solid rgb(255 255 255 / 34%);background:rgb(0 0 0 / 25%);color:white;
            pointer-events:auto;border-radius:5px;text-shadow:inherit;
        }
        .labour-annotator-ui .la-typing-assist [data-chip-category][aria-pressed="true"],
        .labour-annotator-ui .la-typing-assist [role="option"][aria-selected="true"] {
            background:rgb(56 189 248 / 13%);outline:1px solid rgb(125 211 252 / 76%);outline-offset:-1px;
        }
        .labour-annotator-ui .la-typing-assist [role="option"][data-match="true"] {border-color:rgb(103 232 249 / 75%);}
        .labour-annotator-ui .la-typing-assist .la-chip-idx {
            display:inline-block; min-width:15px; margin-right:4px; padding:0 3px; border-radius:3px;
            background:rgb(56 189 248 / 24%); color:#bae6fd; text-align:center;
            font:700 10px/1.35 ui-monospace, SFMono-Regular, Menlo, monospace;
        }
        .labour-annotator-ui .la-typing-assist .la-chip-empty {padding:3px;overflow-wrap:anywhere;}
        .labour-annotator-ui .la-typing-assist .la-chip-list:focus-visible {outline:1px solid rgba(125,211,252,.85);}
        .labour-annotator-ui .la-audit-nav {padding:4px;border:1px solid #fb7185;border-radius:5px;background:rgb(0 0 0 / 16%);color:#fecdd3;}
        .labour-annotator-ui .la-audit-count {display:block;margin-bottom:4px;font-weight:650;overflow-wrap:anywhere;}
        .labour-annotator-ui .la-audit-buttons {display:flex;gap:3px;}
        .labour-annotator-ui .la-audit-buttons button {flex:1;min-width:0;}
        .labour-annotator-ui[data-auditor-wrong="true"] .la-progress {border-color:#fb7185!important;}
        @media(max-height:420px){.labour-annotator-ui .la-typing-assist {top:50px;height:min(230px,calc(100% - 90px));}}
        .labour-annotator-ui .la-editor-footer {
            display: flex; flex-wrap: wrap; align-items: center; gap: 6px;
            margin-top: 4px; color: #f8fafc; font-size: 11px;
        }
        .labour-annotator-ui .la-editor-footer button { pointer-events: auto; }
        .labour-annotator-ui .la-editor-footer span {
            padding: 2px 5px; border-radius: 4px; background: rgb(0 0 0 / 56%);
        }
        .labour-annotator-ui .la-panel {
            padding: 8px; width: min(330px, 100%); min-height: 0;
            overflow: auto; box-sizing: border-box; background: #111827fa;
            border: 1px solid #475569; border-radius: 7px; pointer-events: auto;
        }
        .labour-annotator-ui .la-panel p { margin: 0 0 7px; }
        .labour-annotator-ui .la-shortcut-header, .labour-annotator-ui .la-shortcut-row {
            display: flex; align-items: center; justify-content: space-between; gap: 8px;
        }
        .labour-annotator-ui .la-shortcut-row { margin: 3px 0; }
        .labour-annotator-ui .la-shortcut-row button { min-width: 82px; }
        .labour-annotator-ui .la-shortcut-group { margin-top: 10px; }
        .labour-annotator-ui .la-shortcut-feedback { margin-top: 5px; color: #bae6fd; }
        .labour-annotator-ui .la-controls:has(:is(.la-help, .la-voice-help):not([hidden])) { z-index: 23; }
        .labour-annotator-ui .la-voice-help {
            width: min(460px, 100%); max-height: min(72vh, 540px);
        }
        .labour-annotator-ui .la-voice-help-group { margin-top: 9px; }
        .labour-annotator-ui .la-voice-help-group > strong {
            display: block; margin-bottom: 4px; color: #7dd3fc; font-size: 12px;
        }
        .labour-annotator-ui .la-voice-cmd-row {
            display: grid; grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr);
            gap: 8px; align-items: baseline; padding: 3px 0;
            border-bottom: 1px solid rgb(148 163 184 / 16%); font-size: 11.5px;
        }
        .labour-annotator-ui .la-voice-cmd-row code {
            color: #e0f2fe; background: rgb(30 41 59 / 85%);
            padding: 1px 5px; border-radius: 4px;
            font: 600 11px/1.35 ui-monospace, SFMono-Regular, Menlo, monospace;
            overflow-wrap: anywhere;
        }
        .labour-annotator-ui .la-voice-cmd-row span { color: #cbd5e1; }
        .labour-annotator-ui .la-voice-help-filter {
            box-sizing: border-box; width: 100%; margin: 6px 0 4px; padding: 4px 7px;
            color: #f8fafc; background: #0f172a; border: 1px solid #64748b; border-radius: 5px;
            font-size: 12px;
        }
        .labour-annotator-ui .la-panel .la-options { display: flex; flex-wrap: wrap; gap: 4px; }
        .labour-annotator-ui .la-scene { display: grid; gap: 3px; margin: 7px 0; }
        .labour-annotator-ui .la-scene input {
            box-sizing: border-box; width: 100%; padding: 4px 6px;
            color: #f8fafc; background: #0f172a; border: 1px solid #64748b; border-radius: 4px;
        }
        .labour-annotator-ui .la-panel kbd { color: #bae6fd; font: 600 12px system-ui; }
        .labour-annotator-ui .la-status {
            position: absolute; top: 10px; right: 10px; max-width: 45%; margin: 0;
            padding: 4px 9px; border-radius: 6px; background: #111827ed; text-align: right;
        }
        .labour-annotator-ui .la-status:empty { display: none; }
        .labour-workbench .video-frame:is(:fullscreen, .la-persistent-fullscreen) {
            width: 100% !important; height: 100% !important;
            max-width: none !important; max-height: none !important;
            padding: 0 !important; border: 0 !important; border-radius: 0 !important;
            background: #05070b;
        }
        .labour-workbench .video-frame:is(:fullscreen, .la-persistent-fullscreen) > video {
            position: absolute !important; inset: 0 !important;
            width: 100% !important; height: 100% !important;
            max-width: none !important; max-height: none !important;
            object-fit: contain !important; transform: none !important;
        }
        .video-frame:is(:fullscreen, .la-persistent-fullscreen) .la-toolbar {
            background: rgb(17 24 39 / 82%); gap: 3px;
        }
        .video-frame:is(:fullscreen, .la-persistent-fullscreen) .la-toolbar :is(button, select) {
            min-height: 26px; padding: 2px 7px; font-size: 12px;
        }
        .video-frame:is(:fullscreen, .la-persistent-fullscreen) :is(.la-caption, .la-editor) {
            bottom: clamp(10px, 2.5vh, 28px);
        }
        html.la-fullscreen-active, html.la-fullscreen-active body { overflow: hidden !important; }
        .labour-workbench .video-frame.la-persistent-fullscreen {
            position: fixed !important; inset: 0 !important; margin: 0 !important;
            width: 100vw !important; height: 100vh !important;
            z-index: 2147483000 !important; box-sizing: border-box !important;
        }
        .labour-annotator-ui .la-daily {
            position: absolute; top: 10px; left: 50%; transform: translateX(-50%);
            max-width: min(420px, 55%); pointer-events: auto; color: #f8fafc;
            background: rgb(17 24 39 / 68%); border: 1px solid #64748b;
            border-radius: 6px; padding: 3px 7px; font-size: 12px;
        }
        .la-daily summary { cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .la-daily form { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 5px; }
        .la-daily input { flex: 1 1 110px; min-width: 0; padding: 4px; color: #f8fafc; background: #0f172a; border: 1px solid #64748b; border-radius: 4px; }
        .la-daily small { display: block; margin-top: 4px; color: #cbd5e1; }
        .labour-annotator-ui .la-toolbar button[data-action="voice-ptt"][aria-pressed="true"],
        .labour-annotator-ui .la-toolbar button[data-action="voice"][aria-pressed="true"] {
            background: #0369a1; border-color: #38bdf8; color: #fff;
        }
        .labour-annotator-ui .la-toolbar button[data-action="voice-dictate"][aria-pressed="true"],
        .labour-annotator-ui[data-voice-mode="DICTATE"] .la-toolbar button[data-action="voice-ptt"][aria-pressed="true"],
        .labour-annotator-ui[data-voice-mode="DICTATE"] .la-toolbar button[data-action="voice"][aria-pressed="true"] {
            background: #b91c1c; border-color: #fca5a5; color: #fff;
        }
        .labour-annotator-ui[data-voice-mode="AWAITING_ERROR"] .la-toolbar button[data-action="voice-ptt"][aria-pressed="true"],
        .labour-annotator-ui[data-voice-mode="AWAITING_ERROR"] .la-toolbar button[data-action="voice"][aria-pressed="true"] {
            background: #b45309; border-color: #fcd34d;
        }
        .labour-annotator-ui .la-voice-hud {
            position: absolute; top: 44px; left: 50%; transform: translateX(-50%);
            z-index: 24; max-width: min(680px, calc(100% - 24px));
            display: inline-flex; align-items: center; gap: 6px;
            padding: 4px 8px; border-radius: 999px;
            background: rgb(15 23 42 / 90%); border: 1px solid #38bdf8;
            color: #f8fafc; font-size: 12px; line-height: 1.25;
            box-shadow: 0 4px 14px rgb(0 0 0 / 35%); pointer-events: auto;
        }
        .labour-annotator-ui .la-voice-local-pill {
            padding: 2px 7px; border-radius: 999px; font-size: 10px; font-weight: 600;
            border: 1px solid #475569; background: #1e293b; color: #e2e8f0; cursor: pointer;
            white-space: nowrap;
        }
        .labour-annotator-ui .la-voice-local-pill[data-backend="local"] {
            border-color: #10b981; color: #6ee7b7; background: #064e3b;
        }
        .labour-annotator-ui .la-voice-local-pill[data-backend="offline"] {
            border-color: #f59e0b; color: #fde68a; background: #451a03;
        }
        .labour-annotator-ui .la-local-voice-box {
            margin: 8px 0 10px; padding: 9px 10px; border-radius: 6px;
            border: 1px solid #334155; background: #0f172a; font-size: 11px; color: #e2e8f0;
        }
        .labour-annotator-ui .la-local-voice-row {
            display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 6px;
        }
        .labour-annotator-ui .la-local-voice-box input[type="text"] {
            flex: 1 1 120px; min-width: 100px; padding: 4px 7px; border-radius: 4px;
            border: 1px solid #475569; background: #1e293b; color: #f8fafc; font-size: 11px;
        }
        .labour-annotator-ui .la-local-voice-box label {
            display: inline-flex; align-items: center; gap: 4px; font-size: 11px; cursor: pointer;
        }
        .labour-annotator-ui .la-local-voice-status {
            display: block; margin-top: 5px; font-size: 10px; color: #94a3b8;
        }
        .labour-annotator-ui[data-voice-active="false"] .la-voice-hud {
            border-style: dashed; opacity: .92;
        }
        .labour-annotator-ui[data-voice-mode="DICTATE"] .la-voice-hud { border-color: #f87171; }
        .labour-annotator-ui[data-voice-mode="AWAITING_ERROR"] .la-voice-hud { border-color: #fbbf24; }
        .labour-annotator-ui .la-voice-dot {
            width: 8px; height: 8px; border-radius: 50%; flex: 0 0 auto;
            background: #38bdf8; animation: la-voice-pulse 1.4s ease-in-out infinite;
        }
        .labour-annotator-ui[data-voice-active="false"] .la-voice-dot {
            background: #64748b; animation: none;
        }
        .labour-annotator-ui[data-voice-active="true"][data-voice-mode="DICTATE"] .la-voice-dot { background: #ef4444; }
        .labour-annotator-ui[data-voice-active="true"][data-voice-mode="AWAITING_ERROR"] .la-voice-dot { background: #f59e0b; }
        @keyframes la-voice-pulse {
            0%, 100% { opacity: 1; transform: scale(1); }
            50% { opacity: .45; transform: scale(.82); }
        }
        .labour-annotator-ui .la-voice-hud button {
            min-height: 21px; padding: 1px 6px; font-size: 11px; border-radius: 999px;
            background: #1e293b; border: 1px solid #475569; color: #f8fafc;
        }
        .labour-annotator-ui .la-voice-mode {
            font-weight: 700; letter-spacing: .03em; text-transform: uppercase;
        }
        .labour-annotator-ui .la-voice-text {
            overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
            max-width: 320px; color: #e2e8f0;
        }
        .labour-annotator-ui .la-voice-meter-wrap {
            display: inline-flex; align-items: center; gap: 5px; flex: 0 0 auto;
        }
        .labour-annotator-ui .la-voice-meter {
            position: relative; width: 54px; height: 7px; border-radius: 999px;
            background: rgb(51 65 85 / 85%); overflow: hidden;
        }
        .labour-annotator-ui .la-voice-meter-fill {
            position: absolute; inset: 0 auto 0 0; width: 0%;
            background: #22c55e; border-radius: 999px;
            transition: width 45ms linear, background-color 80ms linear;
        }
        .labour-annotator-ui .la-voice-meter-limit {
            position: absolute; top: -1px; bottom: -1px; width: 2px;
            background: #f8fafc; opacity: .9; pointer-events: none;
        }
        .labour-annotator-ui .la-voice-db-btn {
            font-variant-numeric: tabular-nums; white-space: nowrap;
        }
        .labour-annotator-ui[data-voice-loud="true"] .la-voice-hud {
            border-color: #ef4444 !important; background: rgb(127 29 29 / 94%) !important;
        }
        .labour-annotator-ui[data-voice-loud="true"] .la-voice-dot {
            background: #ef4444 !important;
        }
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

        @media (prefers-reduced-motion: reduce) {
            .labour-annotator-ui .la-toolbar { transition: none; }
            .labour-annotator-ui .la-voice-dot { animation: none; }
        }
    `;
    document.head.append(style);

    function storage(key, value) {
        try {
            if (value === undefined) return localStorage.getItem(key);
            localStorage.setItem(key, String(value));
            return true;
        } catch {
            // Playback preferences remain usable when browser storage is disabled.
        }
        return null;
    }

    function tutorialCompletedRev() {
        let gm = 0;
        try { if (typeof GM_getValue === 'function') gm = Number(GM_getValue(TUTORIAL_STORAGE_KEY, 0)) || 0; } catch {}
        const ls = Number(storage(TUTORIAL_STORAGE_KEY) || 0) || 0;
        return Math.max(gm, ls);
    }

    function setTutorialCompletedRev(rev) {
        const val = Number(rev) || 0;
        try { if (typeof GM_setValue === 'function') GM_setValue(TUTORIAL_STORAGE_KEY, val); } catch {}
        storage(TUTORIAL_STORAGE_KEY, String(val));
    }

    const SHORTCUT_STORAGE = 'labour.annotator.shortcuts.v1';
    const SHORTCUTS = [
        ['previous', 'Previous clip', 'ArrowLeft'],
        ['next', 'Next clip', 'ArrowRight'],
        ['play', 'Play / pause', 'Space'],
        ['replay', 'Replay clip', '/'],
        ['loop', 'Toggle loop', 'O'],
        ['fullscreen', 'Toggle fullscreen', 'F'],
        ['edit', 'Edit caption', 'E'],
        ['advance', 'Check & next / submit', 'Enter'],
        ['captions', 'Toggle caption', 'C'],
        ['details', 'Focus clip actions', 'A'],
        ['scale', 'Toggle timeline scale', 'T'],
        ['help', 'Toggle shortcut manager', '?'],
        ['slower', 'Decrease playback speed', '-'],
        ['faster', 'Increase playback speed', '='],
        ['backstep', 'Step backward', ','],
        ['step', 'Step forward', '.'],
        ['field:Left Hand', 'Left hand', '['],
        ['field:Right Hand', 'Right hand', ']'],
        ['field:Both Hands', 'Both hands', '\\'],
        ['field:Small', 'Small movement', '1'],
        ['field:Large', 'Large movement', '2'],
        ['suggestions', 'Toggle suggestions panel', 'J'],
        ['descriptions', 'Clip descriptions', 'K'],
        ['next-flagged', 'Next auditor-marked clip', 'G'],
        ['previous-flagged', 'Previous auditor-marked clip', 'Shift+G'],
        ['play', 'Play / pause', 'Alt+P', 'typing'],
        ['replay', 'Replay clip', 'Alt+/', 'typing'],
        ['advance', 'Check & next', 'Ctrl+Enter', 'typing'],
        ['details', 'Focus clip actions', 'Alt+A', 'typing'],
        ['scale', 'Toggle timeline scale', 'Alt+T', 'typing'],
        ['save', 'Save draft', 'Alt+S', 'typing'],
        ['field:Left Hand', 'Left hand', 'Alt+[', 'typing'],
        ['field:Right Hand', 'Right hand', 'Alt+]', 'typing'],
        ['field:Both Hands', 'Both hands', 'Alt+\\', 'typing'],
        ['field:Small', 'Small movement', 'Alt+1', 'typing'],
        ['field:Large', 'Large movement', 'Alt+2', 'typing'],
        ['suggestions', 'Toggle suggestions panel', 'Alt+J', 'typing'],
        ['focus-suggestions', 'Focus suggestions', 'Alt+ArrowDown', 'typing'],
        ['descriptions', 'Clip descriptions', 'Alt+K', 'typing'],
        ['next-flagged', 'Next auditor-marked clip', 'Alt+G', 'typing'],
        ['previous-flagged', 'Previous auditor-marked clip', 'Alt+Shift+G', 'typing'],
        ['swap-hands', 'Swap left/right hand actions', 'X'],
        ['swap-hands', 'Swap left/right hand actions', 'Alt+X', 'typing'],
        ['voice-ptt', 'Push to talk (hold)', '`'],
        ['voice-ptt', 'Push to talk (hold)', 'Alt+`', 'typing'],
        ['voice-dictate', 'Direct insert / dictate (hold)', 'PageDown'],
        ['voice-dictate', 'Direct insert / dictate (hold)', 'Alt+PageDown', 'typing'],
        ['voice', 'Toggle continuous voice', 'V'],
        ['voice', 'Toggle continuous voice', 'Alt+V', 'typing'],
    ].map(([action, label, key, context = 'workspace']) => ({ action, label, key, context, id: context + ':' + action }));
    const ALT_KEYS = { BracketLeft: '[', BracketRight: ']', Backslash: '\\', Slash: '/', Backquote: '`' };
    const isVoiceHoldAction = action => action === 'voice-ptt' || action === 'voice-dictate';
    const isTypingSafeHoldKey = key => typeof key === 'string' &&
        /^(?:(?:Ctrl|Alt|Meta)\+.+|`|~|Shift\+~|F(?:[1-9]|1[0-2])|PageUp|PageDown|Insert|Pause|ScrollLock|Home|End|Shift\+(?:F(?:[1-9]|1[0-2])|PageUp|PageDown|Insert|Pause|ScrollLock|Home|End|Space))$/.test(key);

    function shortcutKey(event) {
        let key = event.key;
        if (event.getModifierState?.('AltGraph')) return null;
        if (event.altKey && !event.ctrlKey && !event.metaKey) {
            key = ALT_KEYS[event.code] || key;
            if (key.length === 1 && !/^[!-~ ]$/.test(key) && /^Key[A-Z]$/.test(event.code)) key = event.code.slice(3);
        }
        if (key === 'Dead' && event.code === 'Backquote') key = event.shiftKey ? '~' : '`';
        if (key === ' ') key = 'Space';
        if (key.length === 1) key = key.toUpperCase();
        if (!/^(?:[^\s]|Arrow(?:Up|Down|Left|Right)|F(?:[1-9]|1[0-2])|Backspace|Delete|Insert|Pause|ScrollLock|Home|End|PageUp|PageDown|Enter|Space)$/.test(key)) return null;
        return [
            event.ctrlKey && 'Ctrl', event.altKey && 'Alt', event.metaKey && 'Meta',
            event.shiftKey && (key.length > 1 || /^[A-Z0-9]$/.test(key)) && 'Shift', key,
        ].filter(Boolean).join('+');
    }

    function validBinding(shortcut, key) {
        if (typeof key !== 'string' || !key || key.length > 50) return false;
        // Typing bindings also work on the workspace. Require a modifier so
        // captions still receive ordinary text, punctuation and navigation
        // (except non-text hold keys for voice-ptt / voice-dictate).
        if (shortcut.context === 'typing' && !/^(?:Ctrl|Alt|Meta)\+/.test(key) &&
            !(isVoiceHoldAction(shortcut.action) && isTypingSafeHoldKey(key))) return false;
        if (/^(?:ArrowUp|ArrowDown)$/.test(key)) return false;
        return true;
    }

    function loadBindings() {
        let saved;
        try { saved = JSON.parse(storage(SHORTCUT_STORAGE) || '{}'); } catch { saved = {}; }
        const edits = Object.create(null);
        for (const shortcut of SHORTCUTS) {
            const key = saved?.[shortcut.id];
            if (validBinding(shortcut, key)) edits[shortcut.id] = key;
        }
        const newActions=new Set(['suggestions','focus-suggestions','next-flagged','previous-flagged','swap-hands','voice-ptt','voice-dictate','voice']);
        const oldBindings=SHORTCUTS.filter(x=>!newActions.has(x.action));
        const keys=oldBindings.map(x=>edits[x.id]||x.key);
        if(new Set(keys).size!==keys.length)return Object.create(null);
        const used=new Set(keys);
        for(const shortcut of SHORTCUTS.filter(x=>newActions.has(x.action))){
            const preferred=edits[shortcut.id]||shortcut.key;
            // A prior custom binding can already own a newly introduced
            // default. Keep it, and assign only the new action a free key.
            const alternatives=shortcut.context==='typing' ?
                ['Alt+PageDown','Ctrl+Alt+PageDown','Alt+Insert','Alt+D','Alt+`','Ctrl+Alt+`','Alt+M','Alt+B','Alt+V','Ctrl+Alt+V','Alt+H','Alt+U','Alt+N','Alt+Shift+N','Ctrl+Alt+J','Ctrl+Alt+G','Ctrl+Alt+ArrowDown','Alt+J','Alt+G','Alt+Shift+G','Alt+ArrowDown'] :
                ['PageDown','Insert','Pause','PageUp','`','F2','F4','F8','F9','V','Shift+V','H','U','N','Shift+N','B','M','Shift+M','J','G','Shift+G'];
            const chosen=[preferred,shortcut.key,...alternatives].find(k=>validBinding(shortcut,k)&&!used.has(k));
            if(!chosen)return Object.create(null);
            used.add(chosen);
            if(chosen===shortcut.key)delete edits[shortcut.id];else edits[shortcut.id]=chosen;
        }
        return edits;
    }

    let shortcutBindings = loadBindings();
    const bindingKey = shortcut => shortcutBindings[shortcut.id] || shortcut.key;
    function shortcutAction(key, editing) {
        if (!key) return null;
        const binding = SHORTCUTS.find(shortcut => (!editing || shortcut.context === 'typing') && bindingKey(shortcut) === key);
        if (binding) return binding.action;
        const defaultBinding = action => SHORTCUTS.find(shortcut => shortcut.action === action && shortcut.context === (editing ? 'typing' : 'workspace'));
        for (const holdAction of ['voice-ptt', 'voice-dictate']) {
            const ws = SHORTCUTS.find(shortcut => shortcut.action === holdAction && shortcut.context === 'workspace');
            const wsKey = ws && bindingKey(ws);
            if (!wsKey) continue;
            if (wsKey === '`' && (key === '~' || key === 'Shift+~')) return holdAction;
            if (editing && key === wsKey && isTypingSafeHoldKey(wsKey)) return holdAction;
        }
        if (editing) {
            if (key === 'Meta+Enter' && bindingKey(defaultBinding('advance')) === 'Ctrl+Enter') return 'advance';
        } else if (key === '+' && bindingKey(defaultBinding('faster')) === '=') {
            return 'faster';
        }
        return null;
    }

    // Keep the actual browser fullscreen target alive across Vue task remounts.
    // Session preference also restores the viewport layout after a full page reload.
    const FULLSCREEN_KEY = 'labour.annotator.fullscreen.session';
    function session(key, value) {
        try {
            if (value === undefined) return sessionStorage.getItem(key);
            if (value === null) sessionStorage.removeItem(key);
            else sessionStorage.setItem(key, value);
        } catch { /* session storage may be unavailable */ }
        return null;
    }
    let fullscreenWanted = session(FULLSCREEN_KEY) === 'true';
    let ownsBrowserFullscreen = false;
    function setFullscreenWanted(value) {
        fullscreenWanted = value;
        session(FULLSCREEN_KEY, String(value));
        document.documentElement.classList.toggle('la-fullscreen-active', value && Boolean(workspace?.frame?.isConnected));
    }
    document.addEventListener('fullscreenchange', () => {
        if (ownsBrowserFullscreen && document.fullscreenElement !== document.documentElement) {
            ownsBrowserFullscreen = false;
            setFullscreenWanted(false);
        }
        workspace?.renderFullscreen();
    });

    // Append-only, origin-local ledger of confirmed submissions.
    const NAME_KEY = 'labour.annotator.username.v1';
    const RECORD_PREFIX = 'labour.annotator.submission.v1.';
    const PENDING_KEY = 'labour.annotator.pending.v1';
    const PENDING_TTL = 5 * 60 * 1000;
    let pendingSubmission = null;
    let ledgerWarning = '';
    let transitionCandidate = null;
    let transitionTimer = null;
    try { pendingSubmission = JSON.parse(session(PENDING_KEY) || 'null'); } catch { /* ignore malformed data */ }
    function localDay(date = new Date()) {
        const pad = n => String(n).padStart(2, '0');
        return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    }
    function storedName() { return storage(NAME_KEY) || ''; }
    function setName(value) {
        const name = String(value).trim().slice(0, 100);
        if (!name) return false;
        storage(NAME_KEY, name);
        return storedName() === name;
    }
    function hashText(value) {
        // Local fallback identifier, not a cryptographic hash or a backend ID.
        let a = 2166136261, b = 2246822519;
        for (let i = 0; i < value.length; i++) {
            a = Math.imul(a ^ value.charCodeAt(i), 16777619);
            b = Math.imul(b ^ value.charCodeAt(i), 3266489917);
        }
        return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0');
    }
    function explicitId(value) {
        return (typeof value === 'string' || typeof value === 'number') && String(value).trim() && String(value).length <= 200 ? String(value).trim() : null;
    }
    function platformAccount() {
        const label = document.querySelector('[aria-label^="Profile · "]')?.getAttribute('aria-label') || '';
        return label.replace(/^Profile\s*·\s*/, '').trim() || null;
    }
    function taskDescriptor(instance) {
        const root = instance.root;
        const title = root.querySelector('.caption-left .input-inline');
        const label = title?.value || title?.defaultValue || '';
        const query = new URLSearchParams(location.search);
        const taskId = explicitId(root.dataset.taskId || query.get('task_id') || query.get('taskId'));
        const batchId = explicitId(root.dataset.batchId || query.get('batch_id') || query.get('batchId'));
        const videoId = explicitId(instance.video.dataset.videoId || root.dataset.videoId || query.get('video_id') || query.get('videoId'));
        let sourcePath = '';
        try { const url = new URL(mediaSource(instance.video), location.href); if (mediaSource(instance.video) && ['http:', 'https:'].includes(url.protocol)) sourcePath = url.origin + url.pathname; } catch {}
        const fallback = hashText(JSON.stringify([location.pathname, label, videoId, sourcePath]));
        const assignedId = assignedTaskId(), account = platformAccount();
        return { platform_account: account, task_id: taskId, assigned_task_id: assignedId, title_identity: label ? hashText(label) : null, batch_id: batchId || batchForTask(assignedId, batchCache(), account)?.id || null, video_id: videoId, local_task_id: fallback,
            key: assignedId ? `assigned:${assignedId}` : taskId ? `task:${taskId}` : `local:${fallback}`, ready: Boolean(assignedId || taskId || label || videoId || sourcePath),
            source_ready: Boolean(sourcePath || videoId || instance.video.readyState >= 1) };
    }
    const COVERAGE_PREFIX = 'labour.annotator.coverage.v1.';
    const RETURN_PREFIX = 'labour.annotator.coverage-return.v1.';
    const BATCH_CACHE = 'labour.annotator.batch-cache.v1';
    const COVERAGE_WARNING = 'Insufficient edit coverage. Please carefully review and revise all original descriptions.';
    function readJSON(key, fallback) {
        try { return JSON.parse(storage(key) || 'null') ?? fallback; } catch { return fallback; }
    }
    function assignedTaskId() {
        if (typeof document === 'undefined') return null;
        const text = document.body?.innerText || '';
        return text.match(/Current task\s*[·:]\s*([\w-]+_task_\d+)\b/i)?.[1] || null;
    }
    function normalizeCaption(value) { return String(value).replace(/\s+/g, ' ').trim(); }
    function coverageClipKey(clip) {
        const id = explicitId(clip.card?.dataset.clipId || clip.segment?.dataset.clipId || clip.card?.dataset.actionId || clip.segment?.dataset.actionId);
        return id ? `id:${id}` : `number:${clip.number}`;
    }
    function coverageState(instance, clips, allowBaseline = true) {
        const task = taskDescriptor(instance);
        const key = COVERAGE_PREFIX + task.key;
        const currentTask = !instance.mediaIsCurrent || instance.mediaIsCurrent();
        const state = task.ready && currentTask ? readJSON(key, {}) : {};
        const view = instance.clipEditView;
        const shared = currentTask && view?.taskKey === task.key && view.owner === storedName() ? view.confirmed : null;
        if (!currentTask) allowBaseline = false;
        let dirty = false;
        const rows = clips.map(clip => {
            const k = coverageClipKey(clip), field = clip.card?.querySelector('textarea');
            const current = typeof field?.value === 'string' ? hashText(normalizeCaption(field.value)) : null;
            let entry = state[k];
            if (!entry && current !== null && allowBaseline && !clip.approved && !clip.error && clip.editable) {
                entry = state[k] = { baseline: current, current, first_seen: new Date().toISOString() };
                dirty = true;
            }
            if (entry && current !== null && entry.current !== current) { entry.current = current; dirty = true; }
            const locallyModified = entry ? entry.current !== entry.baseline : null;
            const synced = current !== null && shared?.has(clipEditMark(k, current));
            return { clip_number: clip.number, coverage_clip_key: k, caption_hash: current, locally_modified: locallyModified,
                modified: synced ? true : locallyModified,
                error: Boolean(clip.error), reviewed: clipDone(clip, instance.checked || new Set()) };
        });
        if (dirty && task.ready && currentTask) storage(key, JSON.stringify(state));
        return rows;
    }
    function scaleClipState(clip, checked, modified) {
        return clip.error ? 'error' : modified === true ? 'edited' : clipDone(clip, checked) ? 'checked' : 'pending';
    }
    function coverageSummary(rows, hidden = null) {
        const total = rows.length, eligible = rows.filter(r => !r.error), known = eligible.filter(r => r.modified !== null);
        const modified = known.filter(r => r.modified).length;
        return { visible_clips: total, hidden_high_confidence: hidden, eligible_visible: eligible.length,
            modified, unchanged: known.length - modified, unknown: eligible.length - known.length,
            reviewed_unchanged: known.filter(r => r.reviewed && !r.modified).length,
            errors: rows.filter(r => r.error).length, reviewed: rows.filter(r => r.reviewed && !r.error).length,
            pending: rows.filter(r => !r.reviewed).length,
            coverage_percent: eligible.length && known.length === eligible.length ? modified / eligible.length * 100 : null,
            observed_minimum_percent: eligible.length ? modified / eligible.length * 100 : null,
            observed_maximum_percent: eligible.length ? (modified + eligible.length - known.length) / eligible.length * 100 : null };
    }
    function hiddenClipCount(instance) {
        const m = String(instance.root.innerText || '').match(/(\d+)\s+high-confidence clips?\s+(?:are|is) hidden/i);
        return m ? Number(m[1]) : null;
    }
    function batchCache() { return readJSON(BATCH_CACHE, { batches: {} }); }
    function batchForTask(id, cache = batchCache(), account = platformAccount()) {
        if (!id) return null;
        const matches = Object.values(cache.batches || {}).filter(b => Object.hasOwn(b.tasks || {}, id));
        const current = matches.filter(b => account && b.tasks[id].platform_account === account);
        const legacy = matches.filter(b => !b.tasks[id].platform_account);
        return (current.length ? current : legacy).sort((a,b) =>
            (b.tasks[id].observed_ms || 0) - (a.tasks[id].observed_ms || 0))[0] || null;
    }
    function batchProgress(batch) {
        const tasks = Object.values(batch.tasks || {});
        const open = tasks.filter(t => t.actionable === true);
        const unknown = tasks.filter(t => t.actionable == null).length;
        const complete = tasks.length === batch.total && unknown === 0;
        const remaining = { new: 0, rework: 0, unknown: 0 };
        for (const task of open) remaining[workKind(task.status_label || task.status)]++;
        return { total: batch.total, seen: tasks.length, remaining, seconds: open.reduce((n,t) => n + (t.seconds || 0), 0),
            complete, duration_known: complete && open.every(t => Number.isFinite(t.seconds)) };
    }
    function returnEvents() {
        const events = [];
        try { for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i); if (key?.startsWith(RETURN_PREFIX)) { const r = readJSON(key, null); if (r) events.push(r); }
        }} catch {} return events;
    }
    function observeCoverageReturn(taskId, source, version = null) {
        if (!taskId) return;
        // Only associate already observed transitions; no inference from a missing warning.
        const record = ledgerRecords().filter(r => r.task?.assigned_task_id === taskId && r.coverage &&
            Date.parse(r.confirmed_at) <= Date.now()).sort((a,b) => Date.parse(b.confirmed_at)-Date.parse(a.confirmed_at))[0];
        const key = RETURN_PREFIX + hashText(JSON.stringify([taskId, record?.submission_id || 'unmatched', version || '']));
        // An assigned page and the workspace can report the same return. Deduplicate by task/submission.
        const prior = returnEvents().find(e => e.task_id === taskId && e.submission_id === (record?.submission_id || null));
        if (prior || storage(key)) return;
        storage(key, JSON.stringify({ task_id: taskId, submission_id: record?.submission_id || null,
            observed_at: new Date().toISOString(), source, version, warning: COVERAGE_WARNING,
            coverage: record?.coverage || null, association: record ? (record.coverage.warning_present_at_submit ? 'warning_already_present_at_submit_unverified' : 'latest_prior_observed_submission_unverified') : 'unmatched' }));
    }
    function scanAssignedPage() {
        if (!/^\/tasks\/assigned(?:\/|$)/.test(location.pathname)) return;
        const cache = batchCache(); cache.batches ||= {};
        const now = Date.now(), account = platformAccount();
        let batch = null, changed = false, confirmedAssigned = false;
        for (const row of document.querySelectorAll('table tr')) {
            const cells = Array.from(row.querySelectorAll('td')); if (!cells.length) continue;
            const text = row.innerText || row.textContent || '';
            const header = text.match(/(ab_[\w-]+)\s*·\s*Batch\s*#(\d+)\s*(\d+)\s*task\(s\)/i);
            if (header) {
                batch = cache.batches[header[1]] ||= { id: header[1], number: Number(header[2]), total: Number(header[3]), tasks: {} };
                if (batch.total !== Number(header[3])) { batch.tasks = {}; batch.total = Number(header[3]); }
                continue;
            }
            const id = cells[0]?.querySelector('button[title]')?.title || cells[0]?.innerText?.trim();
            if (!id || !/_task_\d+$/.test(id) || cells.length < 5) continue;
            // A paginated continuation without a header is only assigned if already known.
            const owner = batch || batchForTask(id, cache);
            const status = cells[2].innerText || cells[2].textContent || '';
            const warning = status.includes(COVERAGE_WARNING);
            if (warning) observeCoverageReturn(id, 'assigned_page');
            const statusLabel = (cells[2].querySelector('.tag, .status-tag')?.textContent || status).trim();
            if (pendingSubmission?.task.assigned_task_id === id &&
                (!pendingSubmission.task.platform_account || pendingSubmission.task.platform_account === account) && isSubmittedStatus(statusLabel)) {
                confirmedAssigned = true;
            }
            if (!owner) continue;
            const times = range(cells[1].innerText || cells[1].textContent || '');
            const actionable = Array.from(cells[4].querySelectorAll('button')).some(b => /^(caption|label|annotate|rework|continue)$/i.test(b.textContent.trim()) && !b.disabled)
                ? true : isSubmittedStatus(statusLabel) ? false : null;
            const data = { platform_account: account, status: status.trim(), status_label: statusLabel, actionable, seconds: times ? Math.max(0, times[1]-times[0]) : null, observed_ms: now };
            const previous = owner.tasks[id];
            if (!previous || previous.platform_account !== account || previous.status !== data.status || previous.status_label !== data.status_label ||
                previous.actionable !== data.actionable || previous.seconds !== data.seconds || now - previous.observed_ms > 60000) {
                owner.tasks[id] = data; owner.observed_ms = now; changed = true;
            }
        }
        if (changed) storage(BATCH_CACHE, JSON.stringify(cache));
        if (confirmedAssigned) confirmSubmission('observed_assigned_status');
    }
    function renderCoverage(instance, rows) {
        const summary = coverageSummary(rows, hiddenClipCount(instance));
        const percent = summary.coverage_percent === null ? (summary.eligible_visible ? `${summary.observed_minimum_percent.toFixed(1)}–${summary.observed_maximum_percent.toFixed(1)}%` : 'n/a') : `${summary.coverage_percent.toFixed(1)}%`;
        const coverageText = `Edited: ${percent}`;
        const id = taskDescriptor(instance).assigned_task_id, batch = batchForTask(id);
        if (!batch) setText(instance.batchView, 'Batch: open My Tasks to capture progress');
        else {
            const p = batchProgress(batch);
            const mins = Math.floor(p.seconds / 60), secs = p.seconds % 60;
            const oldest = Object.values(batch.tasks).reduce((min,t) => Math.min(min,t.observed_ms || 0), Date.now());
            const age = Math.max(0, Math.floor((Date.now() - oldest) / 60000));
            const minimum = p.complete ? '' : '≥';
            const unclassified = p.remaining.unknown ? ` · ${minimum}${p.remaining.unknown} unclassified` : '';
            setText(instance.batchView, `Batch #${batch.number} · ${minimum}${p.remaining.new} first-pass left · ${minimum}${p.remaining.rework} rework left${unclassified}\n${p.duration_known ? '' : '≥'}${mins}m ${secs}s left · ${p.seen}/${p.total} tasks cached · oldest ${age}m ago${p.complete ? '' : ' · partial'}`);
        }
        setText(instance.coverageView, coverageText);
        instance.coverageView.title = `${summary.modified}/${summary.eligible_visible} eligible visible clips modified · ${summary.unknown} unknown · ${summary.errors} errors excluded. Based on first observed editable descriptions.`;
        const warning = String(instance.root.innerText || '').includes(COVERAGE_WARNING);
        if (warning && instance.lastCoverageWarningTask !== id) {
            instance.lastCoverageWarningTask = id; observeCoverageReturn(id, 'workspace');
        }
    }
    // Sync uses the confirmed local ledger as a persistent outbox; credentials stay in GM storage.
    const SYNC_URL = 'https://sshdannotatorcolector.onrender.com';
    const SYNC_INTERVAL = 300000;
    const SYNC_ACK = 'labour.sync.ack.v1.';
    const syncState = {busy:false, next:0, failures:0, status:'Not connected', remote:null, owner:'', fetched:false, refresh:true, blocked:false};
    function syncToken(name) { return typeof GM_getValue === 'function' ? GM_getValue('labour.sync.token.'+name, '') : ''; }
    function syncDay() { return new Date(Date.now()+19800000).toISOString().slice(0,10); }
    function syncAck(record) { return typeof GM_getValue === 'function' && GM_getValue(SYNC_ACK+record.submission_id, false); }
    function syncRecords(name) { return ledgerRecords().filter(r=>r.username===name && r.sync_event && !syncAck(r)); }
    function syncRequest(path, token, data) {
        return new Promise((resolve,reject)=>{
            if(typeof GM_xmlhttpRequest !== 'function') { reject(new Error('Tampermonkey permission required')); return; }
            GM_xmlhttpRequest({method:data?'POST':'GET',url:SYNC_URL+path,timeout:90000,anonymous:true,
                headers:{Authorization:'Bearer '+token, 'Content-Type':'application/json'},data:data?JSON.stringify(data):undefined,
                onload:r=>{ let body; try{body=JSON.parse(r.responseText);}catch{} resolve({code:r.status,body,retry:r.responseHeaders?.match(/^retry-after:\s*(\d+)/im)?.[1]}); },
                onerror:()=>reject(new Error('Network unavailable')),ontimeout:()=>reject(new Error('Server timeout')),onabort:()=>reject(new Error('Request aborted'))});
        });
    }
    function syncCheck(r) {
        if(r.code===401||r.code===403||r.code===422||r.code===413||r.code===411) { const e=new Error('HTTP '+r.code+' · check token or record'); e.blocked=true; throw e; }
        if(r.code<200||r.code>=300||!r.body||typeof r.body!=='object') { const e=new Error('Server unavailable ('+r.code+')'); e.retry=Number(r.retry)||0; throw e; }
    }

    // Sync evidence for the exact caption currently loaded by LABOUR.
    function clipEditMark(clipKey, captionHash) { return JSON.stringify([clipKey, captionHash]); }

    function stageClipEdits(instance, rows, refresh = false) {
        const task = taskDescriptor(instance), owner = storedName(), token = syncToken(owner);
        if ((!task.assigned_task_id && !task.task_id) || !instance.mediaIsCurrent() || !owner || !token) {
            instance.clipEditView = null;
            return;
        }
        let view = instance.clipEditView;
        if (view?.taskKey !== task.key || view.owner !== owner || view.token !== token) {
            view = instance.clipEditView = {taskKey: task.key, owner, token, confirmed: new Set(), status: ''};
        }
        const clips = [...new Map(rows.filter(row => row.caption_hash && !row.error).map(row => [
            row.coverage_clip_key,
            {clip_key: row.coverage_clip_key, caption_hash: row.caption_hash, edited: row.locally_modified === true}
        ])).values()];
        const signature = JSON.stringify(clips);
        if (!refresh && view.signature === signature) return;
        const firstLoad = view.signature === undefined;
        view.clips = clips;
        view.signature = signature;
        view.dirty = true;
        if (refresh) view.blocked = false;
        if (!view.failures || refresh) view.next = Date.now() + (refresh || firstLoad ? 0 : 2500);
        if (!view.busy && !view.failures && clips.length) {
            view.status = 'Clip edits pending';
            instance.renderDaily();
        }
        if (refresh || firstLoad) drainClipEdits(instance);
    }

    async function drainClipEdits(instance) {
        const view = instance?.clipEditView;
        if (!view?.dirty || view.busy || view.blocked || !view.clips.length || Date.now() < view.next ||
            !instance.mediaIsCurrent() || storedName() !== view.owner || syncToken(view.owner) !== view.token) return;
        const clips = view.clips;
        view.dirty = false;
        view.busy = true;
        view.status = 'Syncing clip edits…';
        instance.renderDaily();
        try {
            for (let i = 0; i < clips.length; i += 100) {
                const chunk = clips.slice(i, i + 100).map(clip => ({
                    ...clip, edited: clip.edited && !view.confirmed.has(clipEditMark(clip.clip_key, clip.caption_hash))
                }));
                const result = await syncRequest('/api/annotator/clip-edits', view.token, {task_key: view.taskKey, clips: chunk});
                if (instance.clipEditView !== view || !instance.mediaIsCurrent() || storedName() !== view.owner ||
                    syncToken(view.owner) !== view.token) return;
                if (result.code === 404) {
                    view.blocked = true;
                    throw new Error('Clip sync unavailable on server');
                }
                syncCheck(result);
                const body = result.body;
                if (body.success !== true || body.username !== view.owner || body.task_key !== view.taskKey || !Array.isArray(body.edited_clip_keys)) {
                    view.blocked = true;
                    throw new Error('Invalid clip sync response');
                }
                const confirmed = new Set(body.edited_clip_keys);
                if (chunk.some(clip => clip.edited && !confirmed.has(clip.clip_key))) throw new Error('Unacknowledged clip edits');
                for (const clip of chunk) {
                    if (confirmed.has(clip.clip_key)) view.confirmed.add(clipEditMark(clip.clip_key, clip.caption_hash));
                }
            }
            view.failures = 0;
            view.status = view.dirty ? 'Clip edits pending' : 'Clip edits synced';
        } catch (error) {
            view.dirty = true;
            view.blocked ||= Boolean(error.blocked);
            view.failures = (view.failures || 0) + 1;
            view.next = Date.now() + Math.max((error.retry || 0) * 1000, Math.min(300000, 15000 * 2 ** Math.min(view.failures - 1, 5)));
            view.status = error.message;
        } finally {
            view.busy = false;
            if (instance.clipEditView === view && instance.mediaIsCurrent() && storedName() === view.owner) {
                instance.renderDaily();
                renderCoverage(instance, coverageState(instance, instance.clips, false));
                instance.renderClipScale();
            }
        }
    }

    function refreshClipEdits(instance) {
        stageClipEdits(instance, coverageState(instance, readClips(instance.root), false), true);
    }

    function syncReset() { syncState.next=0; syncState.failures=0; syncState.blocked=false; syncState.refresh=true; syncState.fetched=false; }
    async function syncRun(force=false) {
        const name=storedName(), token=syncToken(name);
        if(syncState.busy||!name||!token) return;
        if(syncState.owner!==name || syncState.token!==token) { syncState.owner=name; syncState.token=token; syncState.remote=null; syncState.fetched=false; syncReset(); }
        if(syncState.remote?.day && syncState.remote.day!==syncDay()) { syncState.remote=null; syncState.refresh=true; }
        const pending=syncRecords(name);
        if(!force&&(syncState.blocked||Date.now()<syncState.next||(!pending.length&&!syncState.refresh))) return;
        syncState.busy=true; syncState.status='Connecting / syncing'; workspace?.renderDaily();
        try {
            if(!syncState.fetched) {
                const r=await syncRequest('/api/annotator/progress?day='+syncDay(),token); syncCheck(r);
                if(r.body.success!==true||r.body.username!==name||!r.body.totals) {const e=new Error('Token/name mismatch or invalid progress');e.blocked=true;throw e;}
                syncState.remote=r.body; syncState.fetched=true; syncState.refresh=false;
            }
            if(pending.length) {
                const chunk=pending.slice(0,100), events=chunk.map(r=>r.sync_event);
                const response=await syncRequest('/api/annotator/sync',token,{events}); syncCheck(response);
                if(!Array.isArray(response.body.acknowledged_ids)) throw new Error('Missing database acknowledgement');
                const ids=new Set(response.body.acknowledged_ids);
                for(const r of chunk) if(ids.has(r.sync_event.event_id)) GM_setValue(SYNC_ACK+r.submission_id,true);
                if(chunk.some(r=>!ids.has(r.sync_event.event_id))) { const e=new Error('Unacknowledged records · inspect conflicts'); e.blocked=Array.isArray(response.body.conflict_ids)&&response.body.conflict_ids.length>0; throw e; }
                syncState.refresh=true;
            }
            if(syncState.refresh) {
                const r=await syncRequest('/api/annotator/progress?day='+syncDay(),token); syncCheck(r);
                if(r.body.success!==true||r.body.username!==name||!r.body.totals) {const e=new Error('Token/name mismatch or invalid progress');e.blocked=true;throw e;}
                syncState.remote=r.body; syncState.fetched=true; syncState.refresh=false;
            }
            syncState.failures=0; syncState.blocked=false; syncState.status='Synced';
            syncState.next=Date.now()+(syncRecords(name).length?1000:SYNC_INTERVAL+Math.random()*30000);
        } catch(e) {
            syncState.failures++; syncState.blocked=!!e.blocked; syncState.status=e.message;
            syncState.next=Date.now()+Math.max((e.retry||0)*1000,Math.min(300000,15000*2**Math.min(5,syncState.failures-1)))+Math.random()*5000;
        } finally { syncState.busy=false; workspace?.renderDaily(); }
    }
    const OVERVIEW_CACHE = 'labour.annotator.overview-cache.v1';
    const OVERVIEW_TTL_MS = 12 * 60 * 60 * 1000;
    const NEW_LATCH_KEY = 'labour.annotator.new-latch.v1';
    const NEW_LATCH_TTL_MS = 12 * 60 * 60 * 1000;

    function overviewCacheKey(account, taskId) {
        return `${account || ''}|${taskId || ''}`;
    }

    function readOverviewCache() {
        const cache = readJSON(OVERVIEW_CACHE, { tasks: {} });
        return cache && typeof cache.tasks === 'object' && cache.tasks ? cache : { tasks: {} };
    }

    function isOverviewTaskItem(item) {
        return Boolean(item && typeof item === 'object' &&
            (typeof item.prior_return_count === 'number' || typeof item.review_failed === 'boolean'));
    }

    function ingestTaskOverviewPayload(payload, account = platformAccount()) {
        if (!payload || typeof payload !== 'object') return false;
        const candidates = Array.isArray(payload.items) ? payload.items :
            Array.isArray(payload.data?.items) ? payload.data.items :
            [payload, payload.data].filter(isOverviewTaskItem);
        if (!candidates.length) return false;
        const cache = readOverviewCache();
        const now = Date.now();
        let changed = false;
        for (const item of candidates) {
            if (!isOverviewTaskItem(item)) continue;
            const taskId = explicitId(item.task_desensitize_id) ||
                (typeof item.id === 'string' && /_task_\d+$/.test(item.id) ? item.id : null);
            if (!taskId) continue;
            cache.tasks[overviewCacheKey(account, taskId)] = {
                status: String(item.status || '').trim().toLowerCase(),
                prior_return_count: Number(item.prior_return_count || 0),
                review_failed: Boolean(item.review_failed),
                auditor_wrong_action_count: Number(item.auditor_wrong_action_count || 0),
                flagged_actions: Number(item.flagged_actions || 0),
                batch_id: explicitId(item.assignment_batch_id),
                observed_ms: now
            };
            changed = true;
        }
        if (!changed) return false;
        const fresh = Object.entries(cache.tasks)
            .filter(([, entry]) => entry && now - (entry.observed_ms || 0) <= OVERVIEW_TTL_MS)
            .sort((a, b) => (b[1].observed_ms || 0) - (a[1].observed_ms || 0))
            .slice(0, 500);
        storage(OVERVIEW_CACHE, JSON.stringify({ tasks: Object.fromEntries(fresh) }));
        return true;
    }

    function isOverviewApiUrl(rawUrl) {
        try {
            const url = new URL(String(rawUrl || ''), location.href);
            return url.origin === location.origin && /^\/api\/tasks(?:\/|$)/.test(url.pathname);
        } catch {
            return false;
        }
    }

    function installTaskOverviewHooks() {
        const pageWindow = typeof unsafeWindow !== 'undefined' ? unsafeWindow : globalThis;
        if (!pageWindow || pageWindow.__labourOverviewHooked) return;
        pageWindow.__labourOverviewHooked = true;
        const refreshWorkspaceFromOverview = () => {
            if (!workspace) return;
            if (workspace.root?.isConnected && workspace.video) syncClock(workspace);
            workspace.renderDaily?.();
        };
        if (typeof pageWindow.fetch === 'function') {
            const originalFetch = pageWindow.fetch;
            pageWindow.fetch = function(input, init) {
                const reqUrl = typeof input === 'string' ? input : input?.url;
                const promise = originalFetch.apply(this, arguments);
                if (isOverviewApiUrl(reqUrl) && promise && typeof promise.then === 'function') {
                    promise.then(response => {
                        if (!response?.ok) return;
                        const contentType = response.headers?.get?.('content-type') || '';
                        if (contentType && !/json/i.test(contentType)) return;
                        return response.clone().json().then(data => {
                            if (ingestTaskOverviewPayload(data)) refreshWorkspaceFromOverview();
                        });
                    }).catch(() => {});
                }
                return promise;
            };
        }
        const XHR = pageWindow.XMLHttpRequest;
        if (XHR?.prototype?.open && XHR?.prototype?.send) {
            const originalOpen = XHR.prototype.open;
            const originalSend = XHR.prototype.send;
            XHR.prototype.open = function(method, url) {
                this.__labourApiUrl = url;
                return originalOpen.apply(this, arguments);
            };
            XHR.prototype.send = function() {
                if (isOverviewApiUrl(this.__labourApiUrl) && !this.__labourListenerAttached) {
                    this.__labourListenerAttached = true;
                    this.addEventListener('load', () => {
                        if (this.status < 200 || this.status >= 300) return;
                        try {
                            const data = typeof this.response === 'object' && this.response !== null
                                ? this.response
                                : JSON.parse(this.responseText || 'null');
                            if (ingestTaskOverviewPayload(data)) refreshWorkspaceFromOverview();
                        } catch { /* ignore non-JSON XHR payloads */ }
                    });
                }
                return originalSend.apply(this, arguments);
            };
        }
    }

    function overviewTaskEntry(task) {
        const id = task?.assigned_task_id;
        if (!id) return null;
        const account = task.platform_account || platformAccount();
        const tasks = readOverviewCache().tasks;
        const entry = tasks[overviewCacheKey(account, id)] || (!account ? tasks[overviewCacheKey('', id)] : null);
        if (!entry || Date.now() - (entry.observed_ms || 0) > OVERVIEW_TTL_MS) return null;
        if (task.batch_id && entry.batch_id && task.batch_id !== entry.batch_id) return null;
        return entry;
    }

    function readNewLatches() {
        try {
            const parsed = JSON.parse(session(NEW_LATCH_KEY) || '{}');
            return parsed && typeof parsed === 'object' ? parsed : {};
        } catch {
            return {};
        }
    }

    function hasNewLatch(account, taskKey) {
        if (!taskKey) return false;
        const latches = readNewLatches();
        const ts = latches[overviewCacheKey(account, taskKey)] ?? (!account ? latches[overviewCacheKey('', taskKey)] : undefined);
        return typeof ts === 'number' && Date.now() - ts <= NEW_LATCH_TTL_MS;
    }

    function setNewLatch(account, taskKey, active) {
        if (!taskKey) return;
        const latches = readNewLatches();
        const key = overviewCacheKey(account, taskKey);
        const now = Date.now();
        if (active) {
            if (typeof latches[key] === 'number' && now - latches[key] <= NEW_LATCH_TTL_MS) return;
            latches[key] = now;
            const trimmed = Object.entries(latches)
                .filter(([, ts]) => typeof ts === 'number' && now - ts <= NEW_LATCH_TTL_MS)
                .sort((a, b) => b[1] - a[1])
                .slice(0, 100);
            session(NEW_LATCH_KEY, JSON.stringify(Object.fromEntries(trimmed)));
        } else if (key in latches) {
            delete latches[key];
            session(NEW_LATCH_KEY, JSON.stringify(latches));
        }
    }

    function invalidateTaskTracking(task) {
        if (!task) return;
        const account = task.platform_account || platformAccount();
        setNewLatch(account, task.key, false);
        setNewLatch('', task.key, false);
        if (task.assigned_task_id) {
            const cache = readOverviewCache();
            let changed = false;
            for (const key of [overviewCacheKey(account, task.assigned_task_id), overviewCacheKey('', task.assigned_task_id)]) {
                if (key in cache.tasks) {
                    delete cache.tasks[key];
                    changed = true;
                }
            }
            if (changed) storage(OVERVIEW_CACHE, JSON.stringify(cache));
        }
    }

    function workspaceStatus(instance) {
        const scope = instance.root.closest('main') || instance.root;
        return scope.querySelector('.workspace-meta-item .status-tag');
    }
    function workKind(status = '') {
        const label = String(status || '').trim().replace(/\s+/g, ' ').toLowerCase();
        // Both first-pass statuses are used by LABOUR: Label Assigned in My Tasks,
        // then Labeling once the caption workspace opens. Never infer from clip text.
        if (/^(?:label rework|rework|returned|label returned)$/.test(label) ||
            /\binsufficient edit coverage\b/.test(label)) return 'rework';
        if (/^(?:label assigned|labeling|labelling|new|not started|unstarted|pending label(?:ing)?|label pending|ready to label)$/.test(label)) return 'new';
        return 'unknown';
    }
    function isSubmittedStatus(status = '') {
        return /^(?:pending (?:leader|admin) review|in review|(?:label )?(?:approved|completed|submitted))\b/i.test(status.trim());
    }
    function syncTaskEvidence(instance, task) {
        const tag = workspaceStatus(instance);
        const status = tag?.textContent?.trim().replace(/\s+/g, ' ') || '';
        const account = task.platform_account || platformAccount();
        const nativeKind = tag?.classList.contains('status-tag-em-rework') ? 'rework' : workKind(status);
        const overview = overviewTaskEntry(task);
        if (overview) {
            const overviewRework = overview.prior_return_count > 0 || overview.review_failed || overview.auditor_wrong_action_count > 0;
            if (overviewRework) {
                return {
                    kind: 'rework', source: 'overview',
                    status: status || overview.status || 'Label Rework',
                    prior_return_count: overview.prior_return_count,
                    review_failed: overview.review_failed,
                    auditor_wrong_action_count: overview.auditor_wrong_action_count,
                    flagged_actions: overview.flagged_actions,
                    platform_account: account
                };
            }
            // LABOUR's workspace badge can switch to "Label Rework" when the annotator flags
            // a clip on a first-pass task; overview metadata proves prior_return_count === 0.
            if (nativeKind === 'rework' || (!status && nativeKind === 'unknown')) {
                return {
                    kind: 'new', source: 'overview_verified',
                    status: overview.status || status || 'Labeling',
                    native_status: status || undefined,
                    prior_return_count: 0,
                    review_failed: false,
                    flagged_actions: overview.flagged_actions,
                    platform_account: account
                };
            }
        }
        const id = task.assigned_task_id;
        const batch = batchForTask(id, batchCache(), account);
        const cached = batch?.tasks?.[id];
        const freshAssignedNew = Boolean(
            account && cached?.platform_account === account && cached.actionable === true &&
            (!task.batch_id || task.batch_id === batch.id) &&
            Date.now() - cached.observed_ms <= 30 * 60 * 1000 &&
            workKind(cached.status_label || cached.status) === 'new'
        );
        if (status || nativeKind !== 'unknown') {
            if (nativeKind === 'rework' && freshAssignedNew) {
                return {
                    kind: 'new', source: 'assigned_cache_override',
                    status: cached.status_label || cached.status,
                    native_status: status,
                    platform_account: account
                };
            }
            if (nativeKind === 'rework' && hasNewLatch(account, task.key)) {
                return {
                    kind: 'new', source: 'native_latched',
                    status: 'Labeling',
                    native_status: status,
                    platform_account: account
                };
            }
            // A present native status (even if unrecognized) supersedes a stale
            // assigned-page row; completed/review/unknown statuses are not new work.
            return { kind: nativeKind, source: 'native', status, platform_account: account };
        }
        // A missing native status is sometimes a short loading transition.
        // Trust only an actionable, fresh row observed for this exact account/task.
        if (account && cached?.platform_account === account && cached.actionable === true &&
            (!task.batch_id || task.batch_id === batch.id) &&
            Date.now() - cached.observed_ms <= 60000) {
            const label = cached.status_label || cached.status || '';
            return { kind: workKind(label), source: 'assigned_cache', status: label, platform_account: account };
        }
        return { kind: 'unknown', source: 'unavailable', status: '', platform_account: account };
    }
    function syncTaskKind(instance, task) {
        return syncTaskEvidence(instance, task).kind;
    }
    function syncClock(instance, task = taskDescriptor(instance)) {
        const now = Date.now();
        const account = task.platform_account || platformAccount();
        const key = JSON.stringify([account, task.key, instance.identity]);
        if (instance.syncClock?.key !== key) {
            instance.syncClock = {
                key, last: now, seconds: 0, kind: 'unknown', detectedKind: 'unknown',
                manualKind: null, evidence: null, latchedNew: hasNewLatch(account, task.key)
            };
        }
        const clock = instance.syncClock;
        let evidence = syncTaskEvidence(instance, task);
        // Retain the latest native classification across brief DOM removal for
        // the SAME task/account only, never latch a cached guess onto a new task.
        if (evidence.source !== 'native' && evidence.source !== 'native_latched' &&
            evidence.source !== 'overview' && evidence.source !== 'overview_verified' &&
            evidence.source !== 'assigned_cache_override' &&
            clock.evidence?.source === 'native' && clock.evidence.kind !== 'unknown') {
            evidence = clock.evidence;
        }
        if (evidence.source === 'overview' && evidence.kind === 'rework') {
            clock.latchedNew = false;
            setNewLatch(account, task.key, false);
        } else if (evidence.kind === 'new' &&
            (evidence.source === 'native' || evidence.source === 'overview' ||
             evidence.source === 'overview_verified' || evidence.source === 'assigned_cache_override')) {
            clock.latchedNew = true;
            setNewLatch(account, task.key, true);
        } else if (evidence.kind === 'rework' && (clock.latchedNew || hasNewLatch(account, task.key))) {
            evidence = {
                kind: 'new', source: 'native_latched',
                status: 'Labeling', native_status: evidence.status,
                platform_account: account
            };
        }
        clock.detectedKind = evidence.kind;
        if (clock.detectedKind !== 'unknown') clock.manualKind = null;
        const kind = clock.detectedKind !== 'unknown' ? clock.detectedKind : clock.manualKind || 'unknown';
        if (clock.kind !== kind) clock.seconds = 0;
        if (kind === 'rework' && document.visibilityState === 'visible' && document.hasFocus()) {
            clock.seconds += Math.min(2, Math.max(0, (now - clock.last) / 1000));
        }
        clock.kind = kind;
        clock.evidence = evidence;
        clock.last = now;
        return clock;
    }
    function syncEvent(record) {
        const t=record.task, kind=record.sync_kind||'unknown';
        const id=t.assigned_task_id||t.task_id;
        if(!id||!t.batch_id||!record.username) return null;
        return {event_id:record.submission_id,batch_id:t.batch_id,task_id:id,attempt_id:kind==='new'?'initial':record.submission_id,kind,
            clips:record.clips.length,edited_clips:record.clips.filter(c=>c.description_modified===true&&c.status!=='error').length,error_clips:record.clips.filter(c=>c.status==='error').length,
            rework_seconds:kind==='rework'?record.sync_rework_seconds??null:kind==='new'?0:null,video_seconds:record.sync_video_seconds??null,submitted_at:record.confirmed_at};
    }

    function beginSubmission(instance) {
        // The kind is snapshotted before native submission changes the status.
        // Never attribute a click from a transitioning workspace to the next task.
        if (!instance.mediaIsCurrent()) { scheduleSync(); return; }
        if (isSubmittedStatus(workspaceStatus(instance)?.textContent)) return;
        const submissionClips = readClips(instance.root);
        if (!submissionClips.length) return;
        const task = taskDescriptor(instance);
        if (!task.ready) { ledgerWarning = 'Task ID unavailable; submission not tracked.'; return; }
        if (pendingSubmission && Date.now() - pendingSubmission.started_ms < PENDING_TTL && pendingSubmission.task.key === task.key) return;
        const coverageRows = coverageState(instance, submissionClips, false);
        const coverage = coverageSummary(coverageRows, hiddenClipCount(instance));
        coverage.warning_present_at_submit = String(instance.root.innerText || '').includes(COVERAGE_WARNING);
        const started = new Date();
        const id = globalThis.crypto?.randomUUID?.() || `${started.getTime()}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
        const observed = syncClock(instance, task);
        const cachedTask = batchForTask(task.assigned_task_id)?.tasks?.[task.assigned_task_id];
        pendingSubmission = { schema_version: 1, submission_id: id, username: storedName() || null,
            sync_kind: observed?.kind || "unknown",
            sync_kind_evidence: { ...observed.evidence, kind: observed.kind,
                source: observed.manualKind ? 'manual' : observed.evidence.source,
                observed_at: started.toISOString() },
            sync_rework_seconds: observed?.kind === "rework" ? Math.round(observed.seconds) : null, sync_video_seconds: Number.isFinite(cachedTask?.seconds) ? cachedTask.seconds : null,
            day: localDay(started), initiated_at: started.toISOString(), started_ms: started.getTime(), task, coverage,
            clips: submissionClips.map(clip => {
                const actionId = explicitId(clip.card?.dataset.actionId || clip.segment?.dataset.actionId);
                const clipId = explicitId(clip.card?.dataset.clipId || clip.segment?.dataset.clipId);
                return { action_id: actionId, clip_id: clipId, clip_number: clip.number,
                    description_modified: coverageRows.find(r => r.clip_number === clip.number)?.modified ?? null,
                    status: clip.error ? 'error' : clip.approved ? 'approved' : 'pending',
                    local_clip_id: `${task.key}:clip:${clip.number}`,
                    displayed_range_seconds: range(clip.segment?.querySelector('.segment-time')?.textContent || '') || range(clip.card?.querySelector('.action-time')?.textContent || '') || null };
            }) };
        transitionCandidate = null;
        session(PENDING_KEY, JSON.stringify(pendingSubmission));
        instance.renderDaily();
    }
    function clearPending() {
        pendingSubmission = null; transitionCandidate = null;
        clearTimeout(transitionTimer); transitionTimer = null;
        session(PENDING_KEY, null);
    }
    function ledgerRecords() {
        const records = [];
        try {
            for (let i = 0; i < localStorage.length; i++) {
                const key = localStorage.key(i);
                if (!key?.startsWith(RECORD_PREFIX)) continue;
                try {
                    const record = JSON.parse(localStorage.getItem(key));
                    if (record?.schema_version === 1 && Array.isArray(record.clips)) records.push(record);
                } catch { /* skip invalid records */ }
            }
        } catch { ledgerWarning = 'Browser storage unavailable.'; }
        return records;
    }
    function confirmTransition(instance) {
        if (!pendingSubmission) return;
        if (Date.now() - pendingSubmission.started_ms > PENDING_TTL) { clearPending(); return; }
        const next = taskDescriptor(instance);
        const previous = pendingSubmission.task;
        if (previous.platform_account && previous.platform_account !== next.platform_account) {
            transitionCandidate = null; clearTimeout(transitionTimer); transitionTimer = null; return;
        }
        if (previous.key === next.key && isSubmittedStatus(workspaceStatus(instance)?.textContent)) {
            confirmSubmission('observed_workspace_status');
            return;
        }
        if (!next.ready || !next.source_ready || !instance.clips.length || previous.key === next.key ||
            (previous.assigned_task_id && !next.assigned_task_id) || (previous.task_id && !next.task_id) ||
            (previous.assigned_task_id && next.assigned_task_id && previous.title_identity && previous.title_identity === next.title_identity)) {
            transitionCandidate = null; clearTimeout(transitionTimer); transitionTimer = null; return;
        }
        // Require a stable, populated next task, not a transient loading placeholder.
        if (transitionCandidate?.key !== next.key) {
            transitionCandidate = { key: next.key, since: Date.now() };
            clearTimeout(transitionTimer);
            transitionTimer = setTimeout(() => { if (workspace) confirmTransition(workspace); }, 800);
            return;
        }
        if (Date.now() - transitionCandidate.since < 750) return;
        confirmSubmission('observed_next_task');
    }
    function confirmSubmission(confirmation) {
        if (!pendingSubmission) return;
        if (Date.now() - pendingSubmission.started_ms > PENDING_TTL) { clearPending(); return; }
        const { started_ms, ...record } = pendingSubmission;
        record.confirmed_at = new Date().toISOString();
        record.confirmation = confirmation;
        record.clip_count = record.clips.length;
        record.sync_event = syncEvent(record);
        record.sync_version = 1;
        try {
            const key = RECORD_PREFIX + record.submission_id;
            if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(record));
            const cache = batchCache(), batch = batchForTask(record.task.assigned_task_id, cache, record.task.platform_account);
            if (batch) {
                const task = batch.tasks[record.task.assigned_task_id];
                if (task?.actionable === true) {
                    task.actionable = false;
                    task.status = 'Submission observed (awaiting assigned refresh)';
                    task.status_label = task.status;
                    storage(BATCH_CACHE, JSON.stringify(cache));
                }
            }
            invalidateTaskTracking(record.task);
            ledgerWarning = '';
            clearPending();
        } catch { ledgerWarning = 'Could not save submission; storage may be full or blocked.'; }
        workspace?.renderDaily();
    }
    function ledgerTotals(records) {
        const totals = { new: { clips: 0, tasks: 0 }, rework: { clips: 0, tasks: 0 }, unknown: { clips: 0, tasks: 0 } };
        for (const record of records) {
            const kind = record.sync_event?.kind ?? record.sync_kind;
            const bucket = kind === 'new' || kind === 'rework' ? kind : 'unknown';
            totals[bucket].clips += record.clips.length;
            totals[bucket].tasks++;
        }
        return totals;
    }
    function dailyCountText(totals, unit = 'clips') {
        const unknown = totals.unknown?.[unit] || 0;
        return `${totals.new?.[unit] || 0} new ${unit} · ${totals.rework?.[unit] || 0} rework ${unit}${unknown ? ` · ${unknown} unclassified` : ''}`;
    }
    function downloadLedger() {
        const records = ledgerRecords().sort((a, b) => String(a.initiated_at).localeCompare(String(b.initiated_at)));
        const blob = new Blob([JSON.stringify({ schema_version: 1, exported_at: new Date().toISOString(), records, coverage_returns: returnEvents() }, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a'); a.href = url; a.download = `labour-submissions-${localDay()}.json`;
        a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    function clock(text) {
        const parts = text.split(':').map(Number);
        return parts.reduce((seconds, part) => seconds * 60 + part, 0);
    }

    function range(text) {
        const pair = text.match(/(\d+:\d{2}(?::\d{2})?(?:\.\d+)?)\s*[-–—]\s*(\d+:\d{2}(?::\d{2})?(?:\.\d+)?)/);
        return pair && pair.slice(1).map(clock);
    }

    function clipNumber(element) {
        const label = element?.querySelector('.action-title, .segment-label > :first-child:not(.segment-time)');
        const text = label?.textContent || element?.innerText || element?.textContent || '';
        const pattern = /\bClip\s*(\d+)\b(?!:)/i;
        const match = text.match(pattern) ||
            (element?.matches(SEGMENT) ? element.getAttribute('title')?.match(pattern) : null);
        return match ? Number(match[1]) : null;
    }

    function namedButton(container, name) {
        return Array.from(container?.querySelectorAll('button') || [])
            .find(button => button.textContent.trim().replace(/\s+/g, ' ') === name);
    }

    function isEnabled(button) {
        return button && !button.disabled && button.getAttribute('aria-disabled') !== 'true';
    }

    function isBatchSubmit(button) {
        if (!button || button.closest(CARD + ', .labour-annotator-ui')) return false;
        return /^submit(?:\s+labels)?(?:\s*(?:&|and)\s*next)?$/i.test(
            button.textContent.trim().replace(/\s+/g, ' '));
    }

    function clipState(card, segment) {
        const nodes = [card, segment].filter(Boolean);
        // Read status markers, never free-form captions or action button labels.
        const error = nodes.some(node => node.matches('.issue, .issue-locked, [data-status="error"], [data-status="issue"]'));
        // Timeline .locked prevents segment movement; it does not lock caption editing.
        // The native caption field is authoritative for edit permission.
        const field = card?.querySelector('textarea');
        const locked = error || Boolean(field && (field.disabled || field.readOnly)) ||
            Boolean(card?.matches('[aria-disabled="true"]'));
        const approved = !error && (Boolean(card?.querySelector('.approved')) ||
            /\b(?:Approved|Confirmed)\b/i.test(card?.querySelector('.action-card-row-top')?.textContent || '') ||
            Boolean(segment?.matches('.confirmed, .completed, .annotated')));
        const auditorWrong=Boolean(card?.querySelector('.auditor-wrong-badge'));
        return { error, approved, locked, auditorWrong,
            editable: !error && !approved && !locked && Boolean(card) &&
                (field ? !field.disabled && !field.readOnly : Boolean(card.querySelector('.action-card-toggle'))) };
    }

    function readClips(root) {
            const clips = new Map();
            for (const card of root.querySelectorAll(CARD)) {
                const number = clipNumber(card);
                if (number === null) continue;
                clips.set(number, { number, card, ...clipState(card, null) });
            }
            for (const segment of root.querySelectorAll(SEGMENT)) {
                const number = clipNumber(segment);
                if (number === null) continue;
                const clip = clips.get(number) || { number, card: null };
                clip.segment = segment;
                Object.assign(clip, clipState(clip.card, segment));
                clips.set(number, clip);
            }
        return [...clips.values()].sort((a, b) => a.number - b.number);
    }

    function flaggedClipTarget(clips, active, direction) {
        const flagged=clips.filter(c=>c.auditorWrong).sort((a,b)=>a.number-b.number);
        if(!flagged.length)return null;
        return direction>0 ? (flagged.find(c=>active==null||c.number>active)||flagged[0]) :
            (flagged.findLast(c=>active==null||c.number<active)||flagged.at(-1));
    }

    function clipDone(clip, checked) {
        return clip.error || clip.approved || (clip.editable && checked.has(clip.number));
    }

    function clipErrorButton(clip) {
        if (!clip?.card || clip.locked || clip.error || clip.approved) return null;
        const buttons = Array.from(clip.card.querySelectorAll('button')).filter(button =>
            [button.textContent, button.title, button.getAttribute('aria-label')].some(label =>
                /^(?:mark(?: clip)? as error|report(?: clip)? error|clip error|error|return)$/i.test((label || '').trim())));
        return buttons.length === 1 ? buttons[0] : null;
    }

    function cancelConfirmButton(clip) {
        if (!clip?.card || clip.error) return null;
        const buttons = Array.from(clip.card.querySelectorAll('button')).filter(button =>
            /^(?:cancel confirm(?:ation)?|unconfirm)$/i.test(button.textContent.trim().replace(/\s+/g, ' ')));
        return buttons.length === 1 ? buttons[0] : null;
    }

    function setText(element, text) {
        if (element.textContent !== text) element.textContent = text;
    }

    function taskIdentity(root) {
        const title = root.querySelector('.caption-left .input-inline');
        return [location.pathname, location.search, assignedTaskId() || root.dataset.taskId || '', title?.value || title?.defaultValue || ''].join('|');
    }

    function timelinePosition(value) {
        const match = String(value || '').trim().match(/^(-?\d+(?:\.\d+)?)(%|px)$/);
        return match ? { value: Number(match[1]), unit: match[2] } : null;
    }

    function readTimeline(root) {
        const track = root.querySelector('.timeline-track');
        const ticks = Array.from(track?.querySelectorAll('.ruler-tick') || [])
            .map(tick => ({ pos: timelinePosition(tick.style.left),
                t: /^\d+:\d{2}(?::\d{2})?(?:\.\d+)?$/.test(tick.textContent.trim()) ? clock(tick.textContent.trim()) : NaN }))
            .filter(tick => tick.pos && Number.isFinite(tick.t))
            .sort((a, b) => a.pos.value - b.pos.value);
        if (ticks.length < 3 || ticks[0].pos.value !== 0 ||
            ticks.some(tick => tick.pos.unit !== ticks[0].pos.unit)) return null;
        const first = ticks[0], last = ticks.at(-1);
        const secondsPerUnit = (last.t - first.t) / last.pos.value;
        if (!Number.isFinite(secondsPerUnit) || secondsPerUnit <= 0 ||
            ticks.some(tick => Math.abs(tick.pos.value * secondsPerUnit - (tick.t - first.t)) > 0.002)) return null;
        return { track, unit: first.pos.unit, labelOrigin: first.t, secondsPerUnit };
    }

    function segmentPosition(clip, timeline) {
        const left = timelinePosition(clip?.segment?.style.left);
        const width = timelinePosition(clip?.segment?.style.width);
        return timeline && left?.unit === timeline.unit && width?.unit === timeline.unit &&
            left.value >= 0 && width.value > 0 ? { left: left.value, width: width.value } : null;
    }

    // The assigned URL is the requested resource. currentSrc can still be the
    // previously decoded resource while the browser is switching videos.
    function mediaSource(video) {
        const assigned = video.getAttribute?.('src');
        if (assigned) return video.src || new URL(assigned, location.href).href;
        if (assigned === '') return '';
        const child = video.querySelector?.('source[src]');
        return child?.src || (assigned === undefined ? video.src || video.currentSrc : '') || '';
    }

    function mediaKey(source) {
        try {
            const url = new URL(source, location.href);
            // Ignore only authentication parameters, not media selectors.
            for (const key of [...url.searchParams.keys()]) {
                if (/^(signature|expires|ossaccesskeyid|security-token|x-oss-(signature|credential|date|expires|additional-headers|security-token|signature-version)|x-amz-(algorithm|credential|date|expires|signedheaders|signature|security-token))$/i.test(key)) url.searchParams.delete(key);
            }
            url.searchParams.sort();
            return url.href;
        } catch { return source || ''; }
    }

    function mediaReady(video) {
        const assigned = mediaSource(video), loaded = video.currentSrc;
        return !!assigned && !!loaded && assigned === loaded && video.readyState >= 1 && !video.error;
    }

    // Diagnostics exclude signatures, credentials and other query values.
    function mediaPath(source) {
        try { const u = new URL(source); return u.origin + u.pathname; } catch { return ''; }
    }

    function clipBounds(clip, timeline, anchor, video) {
        if (!clip || !Number.isFinite(video.duration) || !anchor || !timeline) return null;
        const pos = segmentPosition(clip, timeline);
        if (!pos) return null;
        const { secondsPerUnit } = timeline;
        const start = anchor.mediaOrigin + pos.left * secondsPerUnit;
        const end = start + pos.width * secondsPerUnit;
        const label = range(clip.segment.querySelector('.segment-time')?.textContent || '') ||
            range(clip.card?.querySelector('.action-time')?.textContent || '') ||
            range(clip.segment.getAttribute('title') || '');
        // LABOUR displays whole seconds. Check that the rendered segment agrees
        // with both labels before treating its CSS width as the clip duration.
        const displayShift = anchor.taskLocal ? anchor.mediaOrigin - timeline.labelOrigin : 0;
        const matchesLabel = (time, displayed) => time - displayShift >= displayed - 0.002 &&
            time - displayShift < displayed + 1.002;
        if (!label || !matchesLabel(start, label[0]) || !matchesLabel(end, label[1]) ||
            start < -0.002 || end > video.duration + 0.002 || end <= start) return null;
        return { start: Math.max(0, start), end: Math.min(video.duration, end) };
    }

    function nativeTimelineProps(track) {
        const shell = track.closest('.timeline-shell');
        if (!shell) return null;
        const directlyMounted = shell.__vueParentComponent;
        if (directlyMounted?.subTree?.el === shell) return directlyMounted.props;
        const root = shell.closest('[data-v-app]')?._vnode;
        const pending = root ? [root] : [];
        const visited = new Set();
        while (pending.length) {
            const node = pending.pop();
            if (!node || typeof node !== 'object' || visited.has(node)) continue;
            visited.add(node);
            if (node.component?.subTree?.el === shell) return node.component.props;
            if (node.el instanceof Element && !node.el.contains(shell)) continue;
            if (node.component?.subTree) pending.push(node.component.subTree);
            if (Array.isArray(node.children)) pending.push(...node.children);
            if (node.suspense?.activeBranch) pending.push(node.suspense.activeBranch);
        }
        return null;
    }

    function nativeIntervals(track) {
        const props = nativeTimelineProps(track);
        if (!props) return [];
        const pairs = [['start', 'end'], ['startTime', 'endTime'], ['start_time', 'end_time']];
        const lists = [props.segments, props.clips];
        return lists.filter(Array.isArray).flatMap(list => list.flatMap(segment => {
            if (!segment || typeof segment !== 'object') return [];
            return pairs.flatMap(([startKey, endKey]) => {
                const start = segment[startKey], end = segment[endKey];
                return Number.isFinite(start) && Number.isFinite(end) && end > start ? [{ start, end }] : [];
            });
        }));
    }

    // Caption vocabulary is drawn ONLY from native captions already available in
    // this task. It does not fetch hidden clips or invent unseen actions.
    const CAPTION_ACTIONS = [
        'takes hold of', 'picks up', 'puts down', 'sets down', 'places down', 'moves away from',
        'moves toward', 'moves towards', 'moves back', 'reaches for', 'reaches toward', 'reaches towards',
        'passes to', 'lets go of', 'takes out', 'pulls out', 'pushes down', 'pulls up',
        'presses down', 'wipes off', 'wipes down', 'takes off', 'puts on', 'holds still',
        'holds', 'grips', 'grasps', 'picks', 'puts', 'places', 'sets', 'takes', 'receives',
        'passes', 'transfers', 'hands', 'moves', 'lifts', 'lowers', 'raises', 'drops', 'releases',
        'pulls', 'pushes', 'slides', 'drags', 'carries', 'brings', 'returns', 'removes', 'inserts',
        'opens', 'closes', 'turns', 'rotates', 'twists', 'adjusts', 'positions', 'aligns', 'presses',
        'touches', 'taps', 'rests', 'steadies', 'supports', 'pinches', 'squeezes', 'spreads',
        'rubs', 'wipes', 'scrubs', 'cleans', 'sweeps', 'brushes', 'combs', 'cuts', 'trims',
        'snips', 'shaves', 'operates', 'uses', 'sprays', 'pours', 'dispenses', 'pumps', 'applies',
        'rinses', 'washes', 'dries', 'folds', 'unfolds', 'wraps', 'unwraps', 'covers',
        'uncovers', 'peels', 'scrapes', 'stirs', 'mixes', 'swipes', 'shakes', 'sorts', 'stacks',
        'arranges', 'collects', 'points', 'reaches', 'remains idle', 'remains', 'walks', 'steps',
        'checks', 'examines', 'looks', 'inspects', 'attaches', 'detaches', 'separates', 'joins',
        'connects', 'disconnects', 'tightens', 'loosens', 'unscrews', 'screws',
        'catches', 'throws', 'throws away', 'tosses', 'lathers', 'massages', 'wets', 'fills', 'empties', 'holds in place',
        'unfastens', 'fastens', 'clasps', 'unclasps', 'ties', 'unties', 'unzips', 'zips', 'unlocks', 'locks',
        'smooths', 'swings', 'swivels', 'runs', 'scratches', 'tucks', 'retrieves', 'discards', 'pats', 'dabs', 'polishes', 'keeps', 'guides', 'checks',
        'picks up', 'put down', 'pick up', 'hold', 'move', 'place', 'press', 'wipe', 'rub', 'spray',
        'cut', 'trim', 'open', 'close', 'pull', 'push', 'turn', 'lift', 'release', 'grip', 'touch',
        'holding', 'gripping', 'moving', 'placing', 'picking up', 'putting down', 'using', 'cutting', 'trimming',
        'combing', 'wiping', 'rubbing', 'spraying', 'pressing', 'releasing', 'pulling', 'pushing', 'turning',
        'opening', 'closing', 'lifting', 'lowering', 'touching', 'cleaning', 'applying', 'pouring'
    ].sort((a,b) => b.length-a.length);
    const ACTION_PATTERN = new RegExp('\\b(?:' + [...new Set(CAPTION_ACTIONS)].map(x => x.replace(/ /g, '\\s+')).join('|') + ')\\b', 'gi');
    const OBJECT_BREAK = /\b(?:against|onto|into|over|underneath|under|from|with|along|across|toward|towards|beside|near|inside|outside|around|through|on|in|at|to|by|next to|above|below|then|while|before|after|and|or|as|towards?)\b|[.,;:!?\n]/gi;
    const ERROR_TEXTS = [
        { label: 'No valid action', text: 'Both hands: remain idle', hint: 'Use only when no identifiable hand action occurs throughout the clip.' },
        { label: 'Hands out of frame', text: 'The hand action cannot be identified because the hands leave the frame.', hint: 'Use only when disappearance prevents identifying the action, not when a brief action is clear.' },
        { label: 'Hands unclear', text: 'The hand action cannot be identified because the hands are not clearly visible.', hint: 'Use if blur, occlusion or incomplete visibility makes the action unidentifiable.' },
        { label: 'Image quality', text: 'The hand action cannot be identified because of poor image quality.', hint: 'Use only if image quality prevents judgment.' }
    ];
    const HAND_TEXTS = [
        {label:'Left hand',text:'Left hand: The left hand ',hint:'Insert a left-hand prefix.'},
        {label:'Right hand',text:'Right hand: The right hand ',hint:'Insert a right-hand prefix.'},
        {label:'Both hands',text:'Both hands: ',hint:'Insert a both-hands prefix.'}
    ];
    function captionObjects(text) {
        const out = [];
        for (let part of String(text || '').split(OBJECT_BREAK)) {
            part = part.trim().replace(/^(?:(?:the|an?|some|its|their|his|her|this|that|of)\s+)+/i,'')
                .replace(/\b(?:held|holding|positioned|located|visible|being|which|that|who|wearing)\b.*$/i,'')
                .replace(/^[^a-z0-9]+|[^a-z0-9)]+$/gi,'').trim();
            if (!part || part.length > 65 || part.split(/\s+/).length > 7 ||
                /^(?:it|them|him|her|there|away|back|up|down|out|off|together|still|idle|contents|white|black|brown|blue|red|silver|green|yellow|wooden|metal|plastic|left hand|right hand|both hands|the hand|hand|hands|fingers?)$/i.test(part) ||
                /\b(?:left|right|both) hands?\b/i.test(part) || /^(?:does|is|are|has|have|cannot|no|not|slightly|carefully|slowly|quickly)\b/i.test(part)) continue;
            // Require an actual word (avoid isolated numbers and punctuation).
            if (/[a-z]{2,}/i.test(part)) out.push(part.toLowerCase().replace(/\s+/g,' '));
        }
        return out;
    }
    // Resolve common noun/verb ambiguities (e.g. brown spray nozzle, a
    // pair of brushes). A bare verb/gerund must follow a subject boundary
    // or a clause connector instead of splitting a noun phrase.
    const AMBIGUOUS_ACTIONS = new Set(['spray','cut','trim','hold','move','place','press','wipe','rub','open','close','pull','push','turn','lift','release','grip','touch','sprays','combs','brushes','hands','clips','pumps','folds','cuts','stacks','grips','picks']);
    function isCaptionAction(text,m) {
        const word=m[0].toLowerCase().replace(/\s+/g,' ');
        if(word==='using')return true;
        if(!AMBIGUOUS_ACTIONS.has(word) && !/ing(?:\s+up|\s+down)?$/.test(word) && !/^(?:pick up|put down)$/.test(word))return true;
        const before=text.slice(0,m.index);
        return !before.trim() || /[\n.;,:!?]\s*$/.test(before) ||
            /\b(?:and|then|while|to|before|after|by|as|or|with)\s*$/.test(before);
    }
    function splitCaptionVocabulary(caption) {
        const text = String(caption || '').replace(/\b(?:left|right|both) hands?\s*:/gi, '\n')
            .replace(/\bthe (?:left|right|both) hands?\b/gi,' ')
            .replace(/\b(?:left|right|both) hands?\b/gi,' ');
        const matches = [...text.matchAll(ACTION_PATTERN)].filter(m=>isCaptionAction(text,m));
        const actions = new Set(), objects = new Set();
        for (let i=0; i<matches.length; i++) {
            const m=matches[i], action=m[0].toLowerCase().replace(/\s+/g,' ');
            actions.add(action);
            if (/^(?:remains?|walks|steps|looks|points)$/.test(action)) continue;
            const remainder=text.slice(m.index+m[0].length,matches[i+1]?.index ?? text.length);
            for (const object of captionObjects(remainder)) objects.add(object);
        }
        return { actions:[...actions], objects:[...objects] };
    }
    function mergeCaptionVocabulary(captions) {
        const counts={actions:new Map(),objects:new Map()};
        for (const caption of captions) {
            const parsed=splitCaptionVocabulary(caption);
            for (const kind of ['actions','objects']) for (const term of parsed[kind]) counts[kind].set(term,(counts[kind].get(term)||0)+1);
        }
        return Object.fromEntries(Object.entries(counts).map(([kind,values])=>[kind,[...values].map(([text,count])=>({text,count})).sort((a,b)=>b.count-a.count||a.text.localeCompare(b.text))]));
    }

    // v1.0.6: local speech vocabulary. No new service, network call, or
    // caption modification. The forms are recognition hints, NOT tense rules.
    const VoiceVocabulary = (() => {
        const regular = `
            accept accumulate adjust align anchor apply arrange attach balance blend blot bolt brush buckle bundle
            button carry center clamp clean clear clip close coil collect comb compress connect contain cover cradle
            crease crush curl dab detach dial dip direct discard disconnect distribute divide drag drain drop dry dump
            empty engage extend fasten fill filter flatten flip fold follow frame gather glide grab grasp grate grip guide
            handle heat help hook insert inspect intertwine join knead knock latch lean level lift line load lock loosen lower
            maintain maneuver massage measure melt mix mop move navigate nudge open operate pack pat peel perform pick
            pinch pin pivot place plug point polish position pour press prune pull pump punch push raise reach receive release
            remove reposition rest retrieve rinse roll rotate rub scoop scrape scratch scrub seal separate shape shift shuffle
            slip smooth snap snip sort spray squeeze stack stamp start steady steer stir straighten stretch strip stroke support
            swivel tap thread tighten tilt tip toss touch trim tuck tug turn twist unbutton uncover unfold unfasten unhook
            unload unlock unplug unravel unroll unscrew unwrap unzip use vacuum wash wipe wrap zip reattach refill repack
            replace return screw unsnap unclip uncap cap pulverize sprinkle scatter pluck puncture sand file hammer drill mark
            erase trace sketch paint jot buff rake rock check examine pair group slice lather carve chop hand pass switch
            walk step remain look pat polish grip guide retrieve arrange smooth
        `.trim().split(/\s+/);
        // Explicit irregulars and spelling exceptions (base, third person,
        // continuous, past, past participle). Multi-word verbs retain particles.
        const irregular = [
            ['be','is','being','was','been'], ['bend','bends','bending','bent','bent'],
            ['bring','brings','bringing','brought','brought'], ['catch','catches','catching','caught','caught'],
            ['cut','cuts','cutting','cut','cut'], ['draw','draws','drawing','drew','drawn'],
            ['feed','feeds','feeding','fed','fed'], ['get','gets','getting','got','gotten'],
            ['give','gives','giving','gave','given'], ['go','goes','going','went','gone'],
            ['hang','hangs','hanging','hung','hung'], ['hit','hits','hitting','hit','hit'],
            ['hold','holds','holding','held','held'], ['keep','keeps','keeping','kept','kept'],
            ['kneel','kneels','kneeling','knelt','knelt'], ['lay','lays','laying','laid','laid'],
            ['lead','leads','leading','led','led'], ['leave','leaves','leaving','left','left'],
            ['let','lets','letting','let','let'], ['make','makes','making','made','made'],
            ['put','puts','putting','put','put'], ['reset','resets','resetting','reset','reset'],
            ['run','runs','running','ran','run'], ['saw','saws','sawing','sawed','sawn'],
            ['set','sets','setting','set','set'], ['sew','sews','sewing','sewed','sewn'],
            ['shake','shakes','shaking','shook','shaken'], ['shave','shaves','shaving','shaved','shaven'],
            ['slide','slides','sliding','slid','slid'], ['spin','spins','spinning','spun','spun'],
            ['split','splits','splitting','split','split'], ['spread','spreads','spreading','spread','spread'],
            ['stick','sticks','sticking','stuck','stuck'], ['sweep','sweeps','sweeping','swept','swept'],
            ['swing','swings','swinging','swung','swung'], ['take','takes','taking','took','taken'],
            ['tear','tears','tearing','tore','torn'], ['throw','throws','throwing','threw','thrown'],
            ['undo','undoes','undoing','undid','undone'], ['wet','wets','wetting','wet','wet'],
            ['write','writes','writing','wrote','written'], ['tie','ties','tying','tied','tied'],
            ['lie','lies','lying','lay','lain'], ['untie','unties','untying','untied','untied'],
            ['transfer','transfers','transferring','transferred','transferred']
        ];
        const doubles = new Set('blot cap chop clip dab dip drag drop flip grab grip jot mop pat pin plug rub scrub slip snap snip stir strip tap tip trim tug uncap unclip unplug unwrap wrap zip'.split(' '));
        function regularForms(base) {
            const consonantY = /[^aeiou]y$/.test(base);
            const third = consonantY ? base.slice(0,-1)+'ies' : /(?:s|x|z|ch|sh|o)$/.test(base) ? base+'es' : base+'s';
            const doubled = doubles.has(base) ? base + base.at(-1) : base;
            const continuous = /e$/.test(base) && !/(?:ee|ye|oe)$/.test(base) ? base.slice(0,-1)+'ing' : doubled+'ing';
            const past = consonantY ? base.slice(0,-1)+'ied' : /e$/.test(base) ? base+'d' : doubled+'ed';
            return [base, third, continuous, past, past];
        }
        const entries = new Map([...new Set(regular)].map(base => [base, Object.freeze(regularForms(base))]));
        for (const forms of irregular) entries.set(forms[0], Object.freeze(forms));
        const phrases = [
            'pick up','put down','put on','take off','take out','take away','pull out','pull up','push down',
            'set down','set aside','place down','place on','reach for','reach toward','reach towards',
            'move away','move away from','move back','move toward','move towards','hand over',
            'pass to','hold still','hold in place','let go of','take hold of','wipe off','wipe down',
            'wipe away','press down','brush off','brush away','clean up','rinse off','wash off',
            'fold over','fold up','roll up','roll out','turn over','turn on','turn off','switch on',
            'switch off','slide out','slide in','lift up','drop in','pour out','pour in','fill up',
            'throw away','wrap around','screw in','unscrew from','plug in','unplug from','line up',
            'separate out','spread out','shake off','tuck in','tie up','cut off','cut out','trim off',
            'open up','close up','snap on','snap off','clip on','clip off','pull apart','push together',
            'pick out','sort out','rub in','scrape off','peel off','pat dry','dab on','get hold of'
        ];
        for (const phrase of phrases) {
            const [base, ...particle] = phrase.split(' ');
            const forms = entries.get(base) || regularForms(base);
            entries.set(phrase, Object.freeze(forms.map(form=>form+' '+particle.join(' '))));
        }
        const actionForms = new Set([...entries.values()].flat());
        const words = text => String(text || '').toLowerCase().match(/[a-z0-9]+(?:['’-][a-z0-9]+)*/g) || [];
        // These words carry hand, command, or grammatical intent: never
        // promote alternatives that change them, even if frequent in captions.
        const protectedWords = new Set(`left right both hand hands a an the of and or then while before after in on at to with
            from by for into onto out off up down over under away toward towards is are am was were be being been
            not no never neither without cannot can do does did has have had i you it they he she their its this that
            next previous prev back confirm confirmed submit summit submission save draft cancel unlock error
            replace change fix update edit remove delete cut select swap switch stop start listen listening
            dictate dictation append insert rewrite clear undo play pause resume clip task batch labels spell literal suggestion suggestions description descriptions scene mode
            zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty thirty forty fifty sixty seventy eighty ninety hundred thousand first second third fourth fifth sixth seventh eighth ninth tenth`.split(/\s+/));
        const eligible = w => /^[a-z]{2,}$/.test(w) && !protectedWords.has(w);
        function build(captions, activeCaption = '') {
            const current = new Set(words(activeCaption).filter(eligible));
            const counts = new Map(), objects = new Set(), actions = new Set(), neighbors = new Map();
            // Count nearby lexical context within each individual caption only.
            // Exclude punctuation boundaries and never merge different clips.
            for (const caption of [activeCaption, ...(captions || [])]) {
                for (const clause of String(caption || '').split(/[.;!?:\n]/)) {
                    const tokens=words(clause);
                    for (let i=0;i<tokens.length;i++) {
                        if (!eligible(tokens[i])) continue;
                        for (const [side,index] of [['before',i-1],['after',i+1],['before2',i-2],['after2',i+2]]) {
                            if (index<0 || index>=tokens.length) continue;
                            const key=side+':'+tokens[i]+':'+tokens[index];
                            neighbors.set(key,(neighbors.get(key)||0)+1);
                        }
                    }
                }
            }
            for (const caption of captions || []) {
                for (const word of new Set(words(caption).filter(eligible))) counts.set(word,(counts.get(word)||0)+1);
                const parsed = splitCaptionVocabulary(caption);
                for (const object of parsed.objects) objects.add(object);
                for (const action of parsed.actions) actions.add(action);
            }
            // Include live, possibly unsaved editing text; task captions may lag the overlay.
            const parsed = splitCaptionVocabulary(activeCaption);
            for (const object of parsed.objects) objects.add(object);
            for (const action of parsed.actions) actions.add(action);
            const objectWords = new Set([...objects].flatMap(words).filter(eligible));
            return { current, counts, objects, actions, objectWords, neighbors };
        }
        function actionSlot(tokens, index) {
            const before=tokens.slice(0,index).join(' ');
            return /(?:^|\s)(?:left|right|both) hands?$/.test(before) ||
                /(?:^|\s)(?:left|right|both) hands? (?:is|are|was|were)$/.test(before);
        }
        function evidence(word, context, tokens=[], index=-1) {
            let nearby=0;
            for (const [side,j] of [['before',index-1],['after',index+1],['before2',index-2],['after2',index+2]]) {
                if (j<0 || j>=tokens.length) continue;
                if (context.neighbors?.has(side+':'+word+':'+tokens[j])) nearby++;
            }
            return (context.current.has(word) ? 8 : 0) +
                Math.min(4, (context.counts.get(word)||0)*2) +
                (context.objectWords.has(word) ? 3 : 0) +
                (actionForms.has(word) ? 3 : 0) + Math.min(3, nearby);
        }
        // Narrow explicit confusion pairs from the user's reported STT errors.
        // A pair is only usable when its destination is supported by this video.
        // These are bidirectional contextual hints, not unconditional aliases.
        const confusionPairs = new Set(['port:pot','pot:port','picture:pitcher','pitcher:picture']);
        function editDistance(a,b) {
            let prev=Array.from({length:b.length+1},(_,i)=>i);
            for(let i=1;i<=a.length;i++){
                const row=[i];
                for(let j=1;j<=b.length;j++)row[j]=Math.min(row[j-1]+1,prev[j]+1,prev[j-1]+(a[i-1]!==b[j-1]));
                prev=row;
            }
            return prev[b.length];
        }
        // Lightweight English phonetic skeleton for local candidate filtering.
        // Deliberately no broad vowel-only fuzzy replacement of short words.
        function phoneticKey(word) {
            return word.toLowerCase().replace(/^(?:kn|gn)/,'n').replace(/^wr/,'r')
                .replace(/ph/g,'f').replace(/tch/g,'ch').replace(/ck/g,'k')
                .replace(/qu/g,'kw').replace(/c(?=[eiy])/g,'s').replace(/c(?!h)/g,'k')
                .replace(/ch/g,'X').replace(/sh/g,'Y').replace(/th/g,'Z')
                .replace(/[aeiouy]/g,'').replace(/(.)\1+/g,'$1');
        }
        function similar(old,next) {
            if (confusionPairs.has(old+':'+next)) return true;
            if (Math.abs(old.length-next.length)>2) return false;
            const d=editDistance(old,next);
            return d<=1 || (Math.min(old.length,next.length)>=5 && d<=2);
        }
        const supported = (word,context) => context.current.has(word) ||
            context.counts.has(word) || actionForms.has(word);
        // Protect currently supported words even if a different word occurs
        // more often. A correction never changes a known action form or tense.
        function alternativeGain(old,next,context,tokens,index){
            if (!eligible(old)||!eligible(next)||supported(old,context)||!similar(old,next)) return 0;
            const hasVideo=context.current.has(next)||context.counts.has(next);
            const inAction=actionSlot(tokens,index)&&actionForms.has(next);
            if (!hasVideo&&!inAction) return 0;
            return evidence(next,context,tokens,index)-evidence(old,context,tokens,index)+(inAction?4:0);
        }
        function lexicalTokens(text) {
            return [...String(text||'').matchAll(/[a-z0-9]+(?:['’-][a-z0-9]+)*/gi)]
                .map(m=>({raw:m[0],word:m[0].toLowerCase(),index:m.index}));
        }
        function caseLike(old,next) {
            if (old.length>1 && old===old.toUpperCase()) return next.toUpperCase();
            if (old[0]===old[0].toUpperCase()) return next[0].toUpperCase()+next.slice(1);
            return next;
        }
        // Only supported VIDEO words may be invented as a fallback when
        // Chromium supplies no viable alternative. Exact pair or long, close
        // phonetic match; short unlisted words, grammar, plurality, and known
        // primary words are never auto-rewritten. Require a unique winner.
        function inferOne(text,context,actionPrefix='') {
            const spans=lexicalTokens(text), tokens=spans.map(t=>t.word);
            const prefixWords=words(actionPrefix);
            const combined=[...prefixWords,...tokens];
            const pool=[...new Set([...context.current,...context.counts.keys()])];
            const matches=[];
            for(let i=0;i<spans.length;i++){
                const old=spans[i].word;
                if (!eligible(old)||supported(old,context)||old.length>30) continue;
                const j=i+prefixWords.length;
                const key=phoneticKey(old);
                const plausible=[];
                for(const next of pool){
                    if (!eligible(next)||next===old||next.length>30) continue;
                    const pair=confusionPairs.has(old+':'+next);
                    // Preserve common inflection boundaries for general fallback.
                    const suffix=w=>(w.match(/(?:ing|ed|s)$/)||[''])[0];
                    const close=!pair && Math.min(old.length,next.length)>=6 && key.length>=3 &&
                        key===phoneticKey(next) && suffix(old)===suffix(next) &&
                        Math.abs(old.length-next.length)<=2 && editDistance(old,next)<=2;
                    if(!pair&&!close) continue;
                    const object=context.objectWords.has(next);
                    const inAction=actionSlot(combined,j)&&actionForms.has(next);
                    if(!object&&!inAction) continue;
                    // The explicit confusion pairs can use neighboring clips;
                    // general inference needs active-caption support OR repeated video evidence.
                    if(!pair&&!context.current.has(next)&&(context.counts.get(next)||0)<2) continue;
                    const score=evidence(next,context,combined,j)+(pair?5:0)+(inAction?3:0);
                    if(score>=8) plausible.push({next,score});
                }
                plausible.sort((a,b)=>b.score-a.score||a.next.localeCompare(b.next));
                if(plausible.length)VoiceTrace.emit('PHONETIC_MATCH',()=>({word:old,plausible,unique:plausible.length===1}));
                // Two plausible destinations: never guess, even with a big score gap.
                if(plausible.length===1) matches.push({span:spans[i],...plausible[0]});
            }
            // Only ONE inferred word per utterance. Multi-word changes require
            // actual recognition alternatives or an explicit spelling.
            if(matches.length!==1) return {text,source:'final-0',edits:[]};
            const {span,next,score}=matches[0];
            return {text:text.slice(0,span.index)+caseLike(span.raw,next)+text.slice(span.index+span.raw.length),
                source:'phonetic-context',gain:score,edits:[{from:span.raw,to:next}]};
        }
        // Rank actual recognizer alternatives first, then narrow phonetic
        // fallback. Up to two independently supported token differences; no
        // changes to protected controls, quantities, or already-known words.
        function choose(alternatives, context, options={}) {
            const result=chooseImpl(alternatives,context,options);
            VoiceTrace.emit('VOCABULARY_CHOICE',()=>({alternatives,options,
                context:context?{currentTerms:context.current?.size,objects:context.objects?.size,
                    actions:context.actions?.size,personalEntries:context.personal?.length??0,
                    slotKind:context.slotKind}:null,chosen:result}));
            return result;
        }
        function chooseImpl(alternatives, context, { actionPrefix='', infer=true, kind=null }={}) {
            const first = String(alternatives?.[0] || '');
            const original = words(first), prefix=words(actionPrefix);
            // Explicit spell/literal commands are never rewritten or promoted
            // from a lower-ranked transcript.
            if (!context || !original.length || VoiceSpelling.isSpecial(first)) return {text:first,source:'final-0',edits:[]};
            let best = { text:first, source:'final-0', gain:0, edits:[] };
            let tied=false;
            for (let i=1; i<alternatives.length; i++) {
                const candidate = String(alternatives[i]), tokens = words(candidate);
                if (VoiceSpelling.isSpecial(candidate)||tokens.length!==original.length) continue;
                const diff = tokens.map((word,j)=>word!==original[j]?j:-1).filter(j=>j>=0);
                if (diff.length<1||diff.length>2) continue;
                const combined=[...prefix,...tokens];
                const gains=diff.map(j=>alternativeGain(original[j],tokens[j],context,combined,prefix.length+j));
                VoiceTrace.emit('VOCABULARY_SCORE',()=>({candidate,index:i,differences:diff.map((j,k)=>({from:original[j],to:tokens[j],gain:gains[k]})),eligible:gains.every(g=>g>=5)}));
                if(gains.some(gain=>gain<5)) continue;
                const gain=gains.reduce((a,b)=>a+b,0);
                if(gain>best.gain){
                    best={text:candidate,source:'vocabulary-final-'+i,gain,edits:diff.map(j=>({from:original[j],to:tokens[j]}))};
                    tied=false;
                }else if(gain===best.gain&&words(candidate).join(' ')!==words(best.text).join(' ')) tied=true;
            }
            if(tied) {
                VoiceTrace.emit('VOCABULARY_TIE',()=>({primary:first,reason:'equal gain; retaining primary'}));
                return {text:first,source:'final-0',edits:[]};
            }
            if(best.edits.length) return best;
            if(infer&&context.personal?.length){
                const remembered=VoicePersonalMemory.correct(first,context,{actionPrefix,kind});
                if(remembered)return remembered;
            }
            return infer ? inferOne(first,context,actionPrefix) : best;
        }
        return Object.freeze({ entries, actionForms, build, choose, words, eligible, similar, phoneticKey, actionSlot });
    })();


    // v1.0.6 one-utterance spelling; no new persistent mode or network service.
    // Letter names and standard NATO words are only interpreted after "spell".
    const VoiceSpelling = (() => {
        const nato='alfa bravo charlie delta echo foxtrot golf hotel india juliett kilo lima mike november oscar papa quebec romeo sierra tango uniform victor whiskey xray yankee zulu'.split(' ');
        const names={
            ay:'a',aye:'a',bee:'b',be:'b',cee:'c',see:'c',sea:'c',dee:'d',ee:'e',eff:'f',
            gee:'g',aitch:'h',hitch:'h',eye:'i',jay:'j',kay:'k',el:'l',ell:'l',em:'m',en:'n',
            oh:'o',owe:'o',pee:'p',pea:'p',cue:'q',queue:'q',ar:'r',are:'r',ess:'s',tee:'t',
            tea:'t',you:'u',vee:'v',ex:'x',why:'y',zee:'z',zed:'z',alpha:'a',juliet:'j',whisky:'w'
        };
        nato.forEach((word,i)=>names[word]=String.fromCharCode(97+i));
        const isSpecial=text=>/^\s*(?:spell|literal)(?=$|[\s:.,!?])/i.test(String(text||''));
        function read(text,{requireEnd=false}={}) {
            const raw=String(text||'').trim();
            const m=raw.match(/^(spell|literal)(?=$|[\s:.,!?])[\s:,.!?]*(.*)$/i);
            if(!m)return null;
            // Literal means raw recognized text (still inserted with existing
            // caption spacing/casing). Never reinterpret it as another command.
            if(m[1].toLowerCase()==='literal') return m[2].trim()
                ? {ok:true,text:m[2].trim(),kind:'literal'}
                : {ok:false,message:'Say "literal" followed by the words to insert.'};
            let payload=m[2].trim();
            const ending=/(?:^|\s)(?:end spell|end spelling|done spelling)[.!?]*$/i;
            if(requireEnd&&!ending.test(payload)) return {ok:false,message:'Auto spelling needs "end spell" in the same utterance. Nothing inserted.'};
            payload=payload.replace(ending,'').trim();
            if(!payload) return {ok:false,message:'Say "spell P O T" or "spell Papa Oscar Tango".'};
            // Accept separated letters, phonetic alphabet, or an uppercase
            // compact token like P-O-T/POT. Lowercase unseparated words are
            // rejected: they may be the very STT error that prompted spelling.
            const parts=payload.replace(/\bx[\s-]+ray\b/gi,'xray')
                .replace(/[.,;:!?-]+/g,' ').trim().split(/\s+/);
            const letter=token=>/^[a-z]$/i.test(token)?token.toLowerCase():Object.hasOwn(names,token.toLowerCase())?names[token.toLowerCase()]:null;
            let result='';
            for(let i=0;i<parts.length;i++){
                const original=parts[i], token=original.toLowerCase();
                if(token==='double'&&/^(?:u|you)$/.test(parts[i+1]?.toLowerCase()||'')){
                    result+='w';i++;continue;
                }
                if(token==='double'||token==='triple'){
                    const next=letter(parts[++i]||'');
                    if(!next)return {ok:false,message:'Unclear repeated letter. Spell again, preferably using NATO words.'};
                    result+=next.repeat(token==='double'?2:3);continue;
                }
                if(token==='space'||token==='hyphen'||token==='apostrophe'){
                    result+=({space:' ',hyphen:'-',apostrophe:"'"})[token];continue;
                }
                const l=letter(original);
                if(l)result+=l;
                else if(/^[A-Z]{2,24}$/.test(original))result+=original.toLowerCase();
                else return {ok:false,message:'Unclear letter "'+original+'". Nothing inserted; spell letters separately or use NATO words.'};
            }
            if(result.length>48||! /^[a-z]+(?:[ '\-][a-z]+)*$/.test(result))return {ok:false,message:'Invalid spelling sequence. Nothing inserted.'};
            return {ok:true,text:result,kind:'spell'};
        }
        function apply(text,bridge,options={}) {
            const parsed=read(text,options);
            if(parsed)VoiceTrace.emit('SPELLING',()=>({input:text,parsed,options}));
            if(!parsed)return null;
            if(!parsed.ok){bridge.status(parsed.message);return false;}
            // Existing insertion/selection and undo path; never dispatch the
            // resulting word (even if "submit", "error", "undo") as a command.
            if(bridge.dictateText(parsed.text)===false)return false;
            bridge.status((parsed.kind==='spell'?'Spelled: ':'Literal: ')+parsed.text);
            return true;
        }
        return Object.freeze({isSpecial,read,apply});
    })();

    function chipPrefix(text, caret, phrase) {
        const left=String(text).slice(0,caret);
        if (!left || /\s$/.test(left)) return 0;
        const match=left.match(/\b[a-z][a-z0-9'’ -]{0,70}$/i);
        if (!match) return 0;
        const tail=match[0], lower=phrase.toLowerCase();
        const phraseStarts=[lower,...[...lower.matchAll(/\s+/g)].map(m=>lower.slice(m.index+m[0].length))];
        // Consider suffixes beginning on word boundaries, including partial
        // multi-word terms. Never replace earlier unrelated caption text.
        const indexes=[0,...[...tail.matchAll(/\s+/g)].map(m=>m.index+m[0].length)];
        return Math.max(0,...indexes.map(i=>tail.slice(i)).filter(x=>x.length>0&&phraseStarts.some(part=>part.startsWith(x.toLowerCase()))).map(x=>x.length));
    }
    function insertCaptionChip(value, start, end, chip, completePrefix=true) {
        const text=String(value), phrase=String(chip);
        start=Math.max(0,Math.min(text.length,start)); end=Math.max(start,Math.min(text.length,end));
        if (completePrefix && start===end) start-=chipPrefix(text,start,phrase);
        let left=text.slice(0,start), right=text.slice(end);
        // Move sentence-ending punctuation forward when appending a non-template chip after a full stop.
        if (completePrefix && start===end && !/^\s*(?:left|right|both)[ \t]+hands?[ \t]*:/i.test(phrase) &&
            (!right || /^[\s\n]|^(?:left|right|both)[ \t]+hands?[ \t]*:/i.test(right))) {
            const pm = left.match(/^([\s\S]*?[^.])([.!?])([ \t]*)$/);
            if (pm) {
                const leftCore = pm[1], movedPunct = pm[2], trailSpaces = pm[3];
                const corePhrase = phrase.trim();
                const leading = leftCore && !/[\s(\[\-/]$/.test(leftCore) && !/^[.,;:!?)]/.test(corePhrase) ? ' ' : '';
                const withPunct = /[.!?]$/.test(corePhrase) ? corePhrase : corePhrase + movedPunct;
                const trail = trailSpaces || (right && !/^[\s.,;:!?)]/.test(right) ? ' ' : '');
                const out = leftCore + leading + withPunct + trail + right;
                return { text: out, start: leftCore.length + leading.length + withPunct.length };
            }
        }
        const leading=left && !/[\s(\[\-/]$/.test(left) && !/^([.,;:!?)]|\s)/.test(phrase) ? ' ' : '';
        const trailing=right && !/^[\s.,;:!?)]/.test(right) && !/\s$/.test(phrase) ? ' ' :
            !right && completePrefix && !/[\s.!?]$/.test(phrase) ? ' ' : '';
        const patch=leading+phrase+trailing;
        return {text:left+patch+right,start:start+patch.length};
    }

    // v1.0.11: observational diagnostics only. No new storage, network, or
    // recognition decisions. Each entry is a JSON string for easy copying.
    const VoiceTrace = (() => {
        let sequence=0, serial=0, activeId=null, routeDepth=0;
        function emit(event, fields=()=>({})) {
            if (!VOICE_DEBUG) return;
            try {
                console.log('[LABOUR Trace]['+event+'] '+JSON.stringify({
                    version:'1.1.4', seq:++sequence, time:new Date().toISOString(),
                    utterance:activeId, ...(typeof fields==='function'?fields():fields)
                }));
            } catch {} // Logging must never interrupt annotation.
        }
        function state(c) {
            return {mode:c.mode,listenType:c.listenType,session:c.localSessionEpoch,context:c.localContextId,
                clip:c.annotator?.active??null,pttHeld:c.pttHeld,pttFlushing:c.pttFlushing,
                borrowed:c.pttBorrowedContinuous,directInsert:c.pttDirectInsert,
                oneShot:c.dictateOneShot};
        }
        function snapshot(c) {
            const out=state(c);
            try {
                const target=c._activeCaptionField?.();
                if(target) {
                    out.caption=target.field.value;
                    out.field=target.overlay?'overlay':'native';
                    out.fieldClip=target.clipNumber??out.clip;
                    out.selection=[target.field.selectionStart,target.field.selectionEnd];
                } else if(typeof c.getCaptionText==='function') out.caption=c.getCaptionText();
            } catch {}
            return out;
        }
        function scope(fn, {route=false,id=null}={}) {
            if(!VOICE_DEBUG)return fn();
            const previous=activeId;
            if(id!==null)activeId=id;
            else if(activeId===null)activeId=++serial;
            if(route)routeDepth++;
            try{return fn();}finally{if(route)routeDepth--;activeId=previous;}
        }
        function match(fields) { if(routeDepth)emit('TARGET_MATCH',fields); }
        return Object.freeze({emit,state,snapshot,scope,match,id:()=>activeId});
    })();

    // Exchange the two explicitly labelled action bodies, not the hand
    // selection controls or arbitrary left/right directions in the scene.
    function swapCaptionHands(value) {
        const headings = [...value.matchAll(/\b(left|right|both)[ \t]+hands?[ \t]*:/gi)];
        if (headings.length !== 2 || value.slice(0, headings[0].index).trim() ||
            new Set(headings.map(h => h[1].toLowerCase())).size !== 2 ||
            headings.some(h => h[1].toLowerCase() === 'both')) return null;

        const sections = headings.map((heading, i) => {
            const body = value.slice(heading.index + heading[0].length, headings[i+1]?.index ?? value.length);
            return {
                heading: heading[0], before: body.match(/^\s*/)[0],
                after: body.match(/\s*$/)[0], text: body.trim(),
            };
        });
        if (sections.some(section => !section.text)) return null;

        const flipHandReferences = text => {
            const swapped = text.replace(/\b(left|right)(?=[ \t-]+hands?\b)/gi, word => {
                const opposite = word.toLowerCase() === 'left' ? 'right' : 'left';
                if (word === word.toUpperCase()) return opposite.toUpperCase();
                if (word[0] === word[0].toUpperCase()) return opposite[0].toUpperCase() + opposite.slice(1);
                return opposite;
            }).replace(/[ \t]{2,}/g, ' ');
            return /[.!?]$/.test(swapped) ? swapped : swapped + '.';
        };
        return value.slice(0, headings[0].index) + sections.map((section, i) =>
            section.heading + (section.before || ' ') + flipHandReferences(sections[1-i].text) + section.after
        ).join('');
    }


    // v1.0.12: explicit same-clip, directional copy. Unlike swapping, the
    // source is never edited. Do not infer missing sections, change native
    // hand options, or learn pronunciation from copied caption content.
    const VoiceHandCopy = (() => {
        const side = '(left|right|both)';
        const hand = '(?:the\\s+)?'+side+'(?:\\s+hands?)?(?:\\s+(?:actions?|description|caption|text))?';
        const destActions = '(?:the\\s+)?'+side+'\\s+hands?\\s+(?:actions?|description|caption|text)';
        const copyPrefix = '(?:please\\s+)?copy\\s+(?:(?:the\\s+)?actions?\\s+(?:of|from)\\s+|from\\s+)?';
        const forward = new RegExp('^'+copyPrefix+hand+'\\s+(?:to|into|onto)\\s+'+hand+'$','i');
        const reverse = new RegExp('^(?:please\\s+)?replace\\s+'+destActions+'\\s+with\\s+'+hand+'$','i');
        // Don't capture cross-clip copying ("copy left hand from previous").
        // Incomplete directional commands must not fall into dictation.
        const incomplete = new RegExp('^'+copyPrefix+hand+'(?:\\s+(?:to|into|onto)(?:\\s+.*)?)?$','i');
        function parse(raw) {
            const text=VoiceCaptionOps.normalizeCommand(raw);
            const f=text.match(forward), r=f?null:text.match(reverse);
            if(!f&&!r) {
                return incomplete.test(text)
                    ? {ok:false,incomplete:true,message:'Specify both hands: "copy left hand to right hand" or "copy right hand to left hand".'}
                    : null;
            }
            const source=(f?f[1]:r[2]).toLowerCase(), target=(f?f[2]:r[1]).toLowerCase();
            if(source==='both'||target==='both'||source===target)
                return {ok:false,source,target,message:'Choose two different individual hands: left to right or right to left.'};
            return {ok:true,source,target};
        }
        function plan(caption,command) {
            const text=String(caption||'');
            if(!command?.ok)return {ok:false,message:command?.message||'Incomplete hand copy.'};
            const {source,target}=command;
            if(!['left','right'].includes(source)||!['left','right'].includes(target)||source===target)
                return {ok:false,message:'Specify two different individual hands.'};
            const headings=[...text.matchAll(/\b(left|right|both)[ \t]+hands?[ \t]*:/gi)];
            if(headings.length!==2||text.slice(0,headings[0].index).trim()||
                new Set(headings.map(h=>h[1].toLowerCase())).size!==2||
                headings.some(h=>h[1].toLowerCase()==='both'))
                return {ok:false,message:'Copy requires exactly one explicit Left hand and one Right hand section. No edit made.'};
            const sections=headings.map((heading,i)=>{
                const bodyStart=heading.index+heading[0].length, bodyEnd=headings[i+1]?.index??text.length;
                const body=text.slice(bodyStart,bodyEnd), content=body.trim();
                const start=bodyStart+body.match(/^\s*/)[0].length;
                return {kind:heading[1].toLowerCase(),start,end:start+content.length,content};
            });
            const from=sections.find(x=>x.kind===source), to=sections.find(x=>x.kind===target);
            if(!from?.content||!to?.content)return {ok:false,message:'A source or destination hand action is empty. No edit made.'};
            // Mirror explicit hand references only; preserve object names,
            // other directions ("left side"), wording, punctuation and tense.
            const copied=from.content.replace(/\b(left|right)(?=[ \t-]+hands?\b)/gi,word=>{
                const opposite=word.toLowerCase()==='left'?'right':'left';
                if(word===word.toUpperCase())return opposite.toUpperCase();
                if(word[0]===word[0].toUpperCase())return opposite[0].toUpperCase()+opposite.slice(1);
                return opposite;
            });
            const updated=text.slice(0,to.start)+copied+text.slice(to.end);
            return {ok:true,source,target,sourceBody:from.content,oldBody:to.content,copied,
                changed:updated!==text,text:updated,caret:to.start+copied.length};
        }
        function apply(caption,command,bridge) {
            const result=plan(caption,command);
            VoiceTrace.emit('HAND_COPY_PLAN',()=>({command,...result}));
            if(!result.ok){bridge.status(result.message);return false;}
            if(!result.changed){bridge.status('Destination already has the copied actions. Nothing changed.');return true;}
            if(!bridge.applyCaptionText(result.text,{caret:result.caret,learnIntent:null}))return false;
            bridge.setMode('COMMAND');
            bridge.status('Copied '+result.source+' hand actions to '+result.target+' hand. Review the label; undo if needed.');
            return true;
        }
        return Object.freeze({parse,plan,apply});
    })();

    // =========================================================================
    // VOICE ASSISTANT MODULES (v1.0.12 · Labour Voice annotation script)
    //   1. VOICE_COMMAND_GROUPS - live reference sheet for the Voice Cmds panel
    //   2. VoiceCaptionOps      - canonical hand ordering, word/range cursor &
    //                             selection ops, stutter/filler cleanup & fuzzy edit
    //   3. VoiceErrorFlow       - predefined, multiple-action & custom error flow
    //   4. VoiceCommandRouter   - resilient 3-mode router (COMMAND/DICTATE/ERROR)
    //   5. VoiceController      - Push-to-Talk (` / Alt+` / Hold btn) with auto
    //                             exit from DICTATE on release + raw console logs
    // =========================================================================
    const VOICE_COMMAND_GROUPS = [
        {
            title: 'Move To & Select Specific Words (or Scope to One Hand)',
            items: [
                ['select / pick / find [word]', 'Highlight word(s) — next hold replaces it (repeat for next match)'],
                ['select [word] in/on left|right hand', 'Highlight word strictly inside Left or Right hand section'],
                ['select [from] [A] to [B]', 'Highlight entire segment from word A through word B'],
                ['before [word] / after [word]', 'Place cursor right before/after [word] (also "... in left/right hand")'],
                ['insert [X] before [Y] / after [Y]', 'One-shot insert text X right before or after word Y'],
                ['insert [X] at start / end [of left|right hand]', 'Insert text at exact start or end (moves full stop to the end automatically)'],
                ['go to / append to left|right hand', 'Jump cursor to end of Left or Right hand line (full stop moves after appended text)'],
                ['start of / end of left|right hand', 'Jump cursor to exact start or end of Left or Right hand action'],
                ['go to start / go to end', 'Jump cursor to beginning or end of caption'],
                ['next word / previous word', 'Step cursor forward or backward by one word']
            ]
        },
        {
            title: 'Targeted Text & Segment Edits (cut / fix / change are cleanest)',
            items: [
                ['change / fix / replace [X] to [Y]', 'Replace phrase X with Y ("change/fix" avoids "withholds" / "the place" STT glitches)'],
                ['replace all [X] with [Y]', 'Replace every occurrence of X with Y'],
                ['replace from [A] to [B]  (or … with [C])', 'Selects segment A…B for next-hold dictation, or replaces in one shot with C'],
                ['cut / drop / delete / remove [X]', 'Delete word or phrase X (or delete highlighted selection)'],
                ['cut / delete / remove [from] [A] to [B]', 'Delete entire segment from word A through B ("from" is optional)'],
                ['undo / remove last', 'Undo the previous voice caption edit (per clip)'],
                ['clear caption', 'Clear the entire caption (undoable)']
            ]
        },
        {
            title: 'Main Hand Editing (Select, Full/Partial Update, Add, Remove, Swap)',
            items: [
                ['select left hand / right hand / both hands', 'Click native Left Hand, Right Hand, or Both Hands selector ("select" required)'],
                ['change left hand action to [verb]', 'Change only one clear action; preserve the object and other hand. Say "from [old] to [new]" when there are several.'],
                ['change right hand object from [old] to [new]', 'Replace one exact object name within the right hand only. Use "to [new]" when there is a single clear simple object.'],
                ['change action in left hand from [old] to [new]', 'Explicit old verb or phrasal action; preserves supported tense and auxiliaries.'],
                ['change left hand action for scissors to lift', 'Find the unique action associated with that direct object.'],
                ['change left hand object for action number two to brush', 'Change the unique simple direct object of the second action; use "from [old]" for other named objects.'],
                ['change left hand second object to brush', 'Number named direct objects in reading order (not tools, locations or pronouns).'],
                ['change left hand object from comb occurrence two to brush', 'Change only the second exact occurrence of comb in that hand.'],
                ['change left hand second action to lift', 'Change a specific action by its reading-order number. Split phrasal verbs and clear auxiliary chains are handled.'],
                ['change right hand object from [old] to spell [letters]', 'Spell the replacement without dictionary inference; in Auto finish with "end spell".'],
                ['left hand / edit left / update left [optional text]', 'Full rewrite: highlight left-hand body in Dictate mode (or replace in one shot)'],
                ['right hand / edit right / update right [optional text]', 'Full rewrite: highlight right-hand body in Dictate mode (or replace in one shot)'],
                ['in/on left|right hand replace [X] with [Y]', 'Partial update strictly inside Left or Right hand section'],
                ['in/on left|right hand remove [X] / from [A] to [B]', 'Partial delete strictly inside Left or Right hand section'],
                ['add left hand [optional text]', 'Insert Left hand above Right hand & select hand control'],
                ['add right hand [optional text]', 'Insert Right hand below Left hand & select hand control'],
                ['left hand [action] / right hand [action]', 'Directly add or append that hand action in canonical order'],
                ['add both hands [optional text]', 'Insert Both hands prefix & select Both Hands'],
                ['shorten left / right / both hands', 'Strip redundant "the left/right hand" prefix when description needs no other change'],
                ['cut / remove left hand or right hand', 'Remove that hand section & select the opposite hand'],
                ['copy left hand to right hand', 'Copy all left-hand actions into the existing right-hand section; leave left unchanged. Also: copy left to right.'],
                ['copy right hand to left hand', 'Copy all right-hand actions into the existing left-hand section; leave right unchanged.'],
                ['replace right hand actions with left hand actions', 'Same directional copy (destination first); review the result and undo if needed.'],
                ['swap hands', 'Swap Left hand and Right hand action bodies']
            ]
        },
        {
            title: 'Descriptions Module (Reuse & Insert from Previous / Other Clips)',
            items: [
                ['replace left / right / both hands [description] with one before it', 'Copy that hand (or both hands) from the previous clip into the current clip'],
                ['replace description with previous / clip [N] / selected', 'Replace full caption from previous clip, Clip N, or selected Descriptions row'],
                ['use / copy left|right|both hands from previous / clip [N]', 'Shortcut to pull that hand description from another clip'],
                ['insert left / right / both hands from previous at start / end', 'Insert another clip’s hand description at start or end (moves full stop to end)'],
                ['append previous left / right / both hands', 'Append previous clip’s hand action to the end (full stop shifts after it)'],
                ['next / previous description · select description [N]', 'Navigate rows in the Clip Descriptions panel by voice'],
                ['marked descriptions · copy description · go to selected description', 'Filter marked rows, copy selected text, or jump to that clip']
            ]
        },
        {
            title: 'Suggestions Module (Task Actions, Objects & Texts by Voice)',
            items: [
                ['actions tab / objects tab / texts tab', 'Open Suggestions panel & switch category (Actions / Objects / Texts)'],
                ['next suggestion / previous suggestion', 'Move highlight down or up in the Suggestions list'],
                ['suggestion [N] / insert suggestion [N]', 'Insert numbered suggestion #N (or highlighted suggestion) at cursor'],
                ['insert suggestion [N] at start / end [of left|right hand]', 'Insert suggestion #N at exact start or end (moves full stop automatically)'],
                ['insert action [N] / insert object [N] [at start|end]', 'Insert task action or object #N directly (works even with panel closed)'],
                ['replace [word] with suggestion [N] / object [N] / action [N]', 'Replace a word in caption directly with a numbered suggestion']
            ]
        },
        {
            title: 'Error Workflow (One-Shot or Two-Step)',
            items: [
                ['error [type]  or  error → [type]', 'Open error prompt or fill directly'],
                ['no valid action / idle', 'Fill "Both hands: remain idle"'],
                ['out of frame', 'Fill hands-leave-frame error text'],
                ['unclear / blurry', 'Fill hands-not-clearly-visible error text'],
                ['image quality / poor quality', 'Fill poor-image-quality error text'],
                ['multiple actions', 'Toggle Multiple actions & dictate on next hold'],
                ['other error', 'Enter dictation for custom error text'],
                ['native error / return clip', 'Trigger native clip error / return dialog']
            ]
        },
        {
            title: 'Dictation & Voice Controls',
            items: [
                ['dictate / append [optional text]', 'Dictate on next hold (releasing hold exits dictation) or append immediately'],
                ['spell P O T / spell Papa Oscar Tango', 'Insert spelled word at cursor or replace selection; use "double T" for repeated letters. Auto: finish with "end spell".'],
                ['literal [text]', 'Insert the recognized text without dictionary correction (normal caption spacing still applies)'],
                ['Hold PageDown (or 🎙 Insert button)', 'Direct insert at cursor or replace selected text — no command needed!'],
                ['stop dictate / command mode / cancel', 'Return to Command mode immediately'],
                ['show commands / hide commands', 'Open or close this Voice Commands panel'],
                ['start tutorial / open tutorial', 'Launch the interactive game tutorial anytime'],
                ['stop listening / mic off', 'Turn off continuous Auto listening']
            ]
        },
        {
            title: 'Clip Fields & Scene',
            items: [
                ['select left hand / select right hand / select both hands', 'Click native hand selector'],
                ['small / large', 'Click native Small or Large movement button'],
                ['toggle multiple actions', 'Toggle native Multiple actions button'],
                ['scene [description]', 'Set native Scene metadata field']
            ]
        },
        {
            title: 'Navigation, Confirmation & Playback',
            items: [
                ['next clip / previous clip / clip [N]', 'Move to next, previous, or specific clip number'],
                ['next marked / previous marked', 'Jump between auditor-marked wrong clips'],
                ['confirm / confirmed / cancel confirm', 'Confirm current clip or unlock confirmed clip'],
                ['submit / submit task / save draft', 'Confirm current clip, explicitly submit completed batch, or save draft'],
                ['play / pause / replay / loop', 'Control clip video playback'],
                ['faster / slower / speed [0.5–2]', 'Adjust playback speed'],
                ['step forward / step back', 'Nudge video by ±0.15s'],
                ['fullscreen / exit fullscreen', 'Toggle overlay fullscreen'],
                ['toggle captions / scale / suggestions / descriptions', 'Show or hide overlay panels']
            ]
        }
    ];

    const VoiceCaptionOps = (() => {
        const HAND_HEADING_RE = /\b(left|right|both)[ \t]+hands?[ \t]*:/gi;
        const FILLER_PREFIX_RE = /^(?:(?:ok|okay|all\s+right|alright|um+|uh+|ah+|er+|erm|hmm+|hey|well|so|now|please|just|yeah|yes)[\s,]+)+/i;
        const WORD_NUMBERS = {
            zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
            ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16,
            seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50
        };
        const ORDINAL_NUMBERS = {
            first: 1, second: 2, third: 3, fourth: 4, forth: 4, fifth: 5, sixth: 6, seventh: 7,
            eighth: 8, ninth: 9, tenth: 10, eleventh: 11, twelfth: 12, thirteenth: 13, fourteenth: 14,
            fifteenth: 15, sixteenth: 16, seventeenth: 17, eighteenth: 18, nineteenth: 19, twentieth: 20
        };

        function escapeRegex(value) {
            return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        }

        function cleanCommand(text) {
            return String(text || '')
                .replace(/<\/?s>/gi, ' ')
                .replace(/\b(left|right|both)-(hands?)\b/gi, '$1 $2')
                .replace(/(\d)\.(\d)/g, '$1\x00$2')
                .replace(/[.,!?;:]+/g, ' ')
                .replace(/\x00/g, '.')
                .replace(/\s+/g, ' ')
                .trim();
        }

        // Collapse STT stutters ("remove remove left hand" -> "remove left hand")
        // and trim conversational filler prefixes for command parsing only.
        function normalizeCommand(text) {
            let s = cleanCommand(text);
            s = s.replace(/^(replace|change|fix|update|select|highlight|pick|find|remove|delete|cut|drop|edit|rewrite|add)(?:\s+\1)+\b/i, '$1');
            s = s.replace(FILLER_PREFIX_RE, '').trim();
            return s;
        }

        // Repair common en-IN STT mishearings of leading command verbs in COMMAND mode only:
        // "The move / They move / We move" -> "remove"
        // "The place / The places / The place is" -> "replace"
        // "Replace X withholds" -> "Replace X with holds"
        function repairCommandPrefix(text) {
            let s = normalizeCommand(text);
            s = s.replace(/^(?:the|they|we|you|a|to|re)\s+move\b/i, 'remove');
            s = s.replace(/^(?:the|they|we|you|to)\s+(remove|delete|replace|select|cut|drop|fix|change|edit|update|rewrite)\b/i, '$1');
            // Repair "Place X with Y" -> "Replace X with Y" (dropped "re-" prefix in ASR)
        s = s.replace(/^place\s+(?=.+?\s+with\s+.+)/i, 'replace ');
        s = s.replace(/^(?:the|they|we|a|to|re)\s+places?(?:\s+is)?\b/i, 'replace');
            // The development trace contained 'Head left hand'. Only the exact command is repaired.
            s = s.replace(/^head\s+(left|right)\s+hands?$/i, 'add $1 hand');
            // Repair en-IN mishearings: "I did / And it / Add it / At it / It left|right|both" -> "edit ..."
            s = s.replace(/^(?:i\s+did|and\s+it|add\s+it|at\s+it)\s+(?=(?:the\s+)?(?:left|right|both)\b)/i, 'edit ');
            s = s.replace(/^(?:it|state|paid|date|it's)\s+(?=(?:the\s+)?(?:left|right|both)\s+hands?$)/i, 'edit ');
            // Repair "Add it out of frame" / "Edit out of frame" -> "error out of frame"
            s = s.replace(/^(?:add\s+it|and\s+it|edit)\s+(?=(?:out\s+of\s+frame|idle|unclear|image\s+quality|multiple\s+actions?|no\s+valid\s+action)\b)/i, 'error ');
            // Repair "Aband / A band / Happened" -> "append"
            s = s.replace(/^(?:aband|a\s+band|happened)\b/i, 'append');
            // Repair "Go to clipboard" -> "go to clip 4"
            s = s.replace(/^(go\s+to|goto)?\s*clipboard$/i, 'go to clip 4');
            // Repair "Pull the screen" / "Holy screen" -> "full screen"
            s = s.replace(/^(?:pull\s+the|holy|whole)\s+screen$/i, 'full screen');
            // Repair "Swep" / "Sweatpants" / "Slap hands" / "Swap bands" / "Swap and" -> "swap hands"
            s = s.replace(/^(?:swep|sweatpants|slap\s+hands?|swap\s+(?:bands?|and))$/i, 'swap hands');
            // Repair "Move beforehand" / "Go to beforehand" -> "before and"
            s = s.replace(/^(?:(?:move|go|jump|cursor)(?:\s+to)?\s+)?beforehand$/i, 'before and');
            // Repair en-IN mishearings of "shorten": "short and / short in / short on / shot in / shot on left|right|both" -> "shorten ..."
            s = s.replace(/^(?:short\s+(?:and|in|on|an)|shot\s+(?:in|on|and)|shorted|shortening)\s+(?=(?:the\s+)?(?:left|right|both)\b)/i, 'shorten ');
            // Repair "Update right and/end" / "Shorten left and" / "Edit left and" -> "... hand"
            s = s.replace(
                /^((?:edit|update|rewrite|change|replace|fix|add|remove|delete|cut|drop|select|shorten|go\s+to|move\s+to|jump\s+to|focus)\s+(?:the\s+)?(?:left|right))\s+(?:and|then|end)$/i,
                '$1 hand'
            );
            s = s.replace(/^(left|right)\s+(?:and|then)$/i, '$1 hand');
            const rep = s.match(/^(replace|change|fix|update)\s+(.+)$/i);
            if (rep && !/\b(?:with|to)\b/i.test(rep[2])) {
                const splitFused = rep[2].replace(/\bwith([a-z]{3,})\b/i, 'with $1');
                if (splitFused !== rep[2]) s = `${rep[1]} ${splitFused}`;
            }
            return s;
        }

        function matchCase(source, replacement) {
            if (!source) return replacement;
            if (source.length > 1 && source === source.toUpperCase()) return replacement.toUpperCase();
            if (source[0] === source[0].toUpperCase() && source[0] !== source[0].toLowerCase()) {
                return replacement[0].toUpperCase() + replacement.slice(1);
            }
            return replacement;
        }

        function phraseRegex(phrase, global = false) {
            const escaped = escapeRegex(phrase);
            const left = /^[A-Za-z0-9_]/.test(phrase) ? '(?<![A-Za-z0-9_])' : '';
            const right = /[A-Za-z0-9_]$/.test(phrase) ? '(?![A-Za-z0-9_])' : '';
            return new RegExp(left + escaped + right, global ? 'gi' : 'i');
        }

        function levenshtein(a, b) {
            const m = a.length, n = b.length;
            if (!m) return n;
            if (!n) return m;
            let prev = Array.from({ length: n + 1 }, (_, j) => j);
            let curr = new Array(n + 1);
            for (let i = 1; i <= m; i++) {
                curr[0] = i;
                for (let j = 1; j <= n; j++) {
                    const cost = a[i - 1] === b[j - 1] ? 0 : 1;
                    curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
                }
                [prev, curr] = [curr, prev];
            }
            return prev[n];
        }

        // Safe sliding-window fuzzy match for STT mishearings like
        // "in this top" <-> "in the stop" (collapsed distance 1 / 9 = 0.89).
        function findFuzzySpan(src, targetPhrase) {
            const targetNorm = cleanCommand(targetPhrase).toLowerCase();
            const targetCollapsed = targetNorm.replace(/[^a-z0-9]/g, '');
            if (targetCollapsed.length < 4) return null;

            const tokens = [];
            for (const m of src.matchAll(/[A-Za-z0-9'’-]+/g)) {
                tokens.push({ word: m[0], start: m.index, end: m.index + m[0].length });
            }
            if (!tokens.length) return null;

            const targetWords = targetNorm.split(/\s+/).filter(Boolean).length;
            const pad = targetWords >= 4 ? 2 : 1;
            const minW = Math.max(1, targetWords - pad);
            const maxW = Math.min(tokens.length, targetWords + pad);
            const minScore = targetCollapsed.length <= 5 ? 0.8 : targetCollapsed.length >= 14 ? 0.74 : 0.78;

            const candidates = [];
            for (let i = 0; i < tokens.length; i++) {
                for (let len = minW; len <= maxW && i + len <= tokens.length; len++) {
                    const start = tokens[i].start;
                    const end = tokens[i + len - 1].end;
                    const rawSpan = src.slice(start, end);
                    if (/\n/.test(rawSpan) || HAND_HEADING_RE.test(rawSpan)) {
                        HAND_HEADING_RE.lastIndex = 0;
                        continue;
                    }
                    HAND_HEADING_RE.lastIndex = 0;
                    const spanNorm = cleanCommand(rawSpan).toLowerCase();
                    const spanCollapsed = spanNorm.replace(/[^a-z0-9]/g, '');
                    if (!spanCollapsed) continue;
                    const maxLen = Math.max(targetCollapsed.length, spanCollapsed.length);
                    if (Math.abs(targetCollapsed.length - spanCollapsed.length) > Math.ceil(maxLen * 0.35)) continue;

                    const simCollapsed = 1 - levenshtein(targetCollapsed, spanCollapsed) / maxLen;
                    const simSpaced = 1 - levenshtein(targetNorm, spanNorm) / Math.max(targetNorm.length, spanNorm.length);
                    const score = Math.max(simCollapsed, simSpaced);
                    if (score >= minScore) candidates.push({ start, end, text: rawSpan, score });
                }
            }

            if (!candidates.length) return null;
            candidates.sort((a, b) => b.score - a.score || a.start - b.start);
            const best = candidates[0];
            // Only reject as ambiguous if a NON-OVERLAPPING match elsewhere scores nearly as high.
            const nonOverlappingRunnerUp = candidates.find(c =>
                (c.end <= best.start || c.start >= best.end) && c.score >= best.score - 0.03
            );
            if (nonOverlappingRunnerUp) return null;
            return best;
        }

        const NUMBER_WORDS_BY_DIGIT = Object.fromEntries(
            Object.entries(WORD_NUMBERS).map(([w, n]) => [String(n), w])
        );
        const NUMBER_HOMOPHONES = { to: '2', too: '2', for: '4', won: '1', ate: '8' };

        function numberQueryVariants(target) {
            const lower = target.toLowerCase();
            const out = new Set();
            if (Object.hasOwn(WORD_NUMBERS, lower)) out.add(String(WORD_NUMBERS[lower]));
            if (Object.hasOwn(NUMBER_WORDS_BY_DIGIT, lower)) out.add(NUMBER_WORDS_BY_DIGIT[lower]);
            if (Object.hasOwn(NUMBER_HOMOPHONES, lower)) {
                const d = NUMBER_HOMOPHONES[lower];
                out.add(d);
                if (NUMBER_WORDS_BY_DIGIT[d]) out.add(NUMBER_WORDS_BY_DIGIT[d]);
            }
            // Also swap embedded digits/number-words in multi-word phrases
            const toDigits = target.replace(/\b([a-z]+)\b/gi, m =>
                Object.hasOwn(WORD_NUMBERS, m.toLowerCase()) ? String(WORD_NUMBERS[m.toLowerCase()]) : m
            );
            if (toDigits.toLowerCase() !== lower) out.add(toDigits);
            const toWords = target.replace(/\b(\d+)\b/g, m =>
                Object.hasOwn(NUMBER_WORDS_BY_DIGIT, m) ? NUMBER_WORDS_BY_DIGIT[m] : m
            );
            if (toWords.toLowerCase() !== lower) out.add(toWords);
            out.delete(target);
            return [...out];
        }

        function findExactPhraseSpan(src, target, fromIndex = 0) {
            const matches = [];
            const re = phraseRegex(target, true);
            for (const m of src.matchAll(re)) {
                matches.push({ start: m.index, end: m.index + m[0].length, text: m[0] });
            }
            if (!matches.length) return null;
            const chosenIdx = matches.findIndex(m => m.start >= fromIndex);
            const idx = chosenIdx >= 0 ? chosenIdx : 0;
            return { ...matches[idx], count: matches.length, occurrence: idx + 1 };
        }

        // Finds an exact (or digit/word-equivalent or fuzzy) word/phrase span, preferring
        // the next occurrence at or after `fromIndex` so repeated commands cycle across duplicates.
        function findPhraseSpan(caption, query, fromIndex = 0) {
            const src = String(caption || '');
            const target = cleanCommand(query);
            if (!target) return null;

            const exact = findExactPhraseSpan(src, target, fromIndex);
            if (exact) {
                VoiceTrace.match(()=>({query,target,method:'exact',span:exact,fromIndex}));
                return exact;
            }

            for (const variant of numberQueryVariants(target)) {
                const altMatch = findExactPhraseSpan(src, variant, fromIndex);
                if (altMatch) {
                    VoiceTrace.match(()=>({query,target,method:'number-variant',variant,span:altMatch,fromIndex}));
                    return altMatch;
                }
            }

            const fuzzy = findFuzzySpan(src, target);
            if (fuzzy) {
                VoiceTrace.match(()=>({query,target,method:'fuzzy',span:fuzzy,fromIndex}));
                return { start: fuzzy.start, end: fuzzy.end, text: fuzzy.text, count: 1, occurrence: 1 };
            }
            VoiceTrace.match(()=>({query,target,method:'not-found',fromIndex}));
            return null;
        }

        // Finds a contiguous segment from `startQuery` through `endQuery` inclusive.
        function findRangeSpan(caption, startQuery, endQuery, fromIndex = 0) {
            const src = String(caption || '');
            const first = findPhraseSpan(src, startQuery, fromIndex);
            if (!first) return null;
            const tail = src.slice(first.end);
            const second = findPhraseSpan(tail, endQuery, 0);
            if (!second) return null;
            const end = first.end + second.end;
            return { start: first.start, end, text: src.slice(first.start, end) };
        }

        function stepWordCaret(caption, currentPos, direction) {
            const src = String(caption || '');
            const pos = Math.max(0, Math.min(src.length, currentPos));
            const words = [...src.matchAll(/\S+/g)].map(m => ({ start: m.index, end: m.index + m[0].length }));
            if (!words.length) return 0;
            if (direction > 0) {
                const next = words.find(w => w.end > pos);
                return next ? next.end : src.length;
            }
            const prev = [...words].reverse().find(w => w.start < pos);
            return prev ? prev.start : 0;
        }

        function parseSpokenNumber(raw) {
            const cleaned = cleanCommand(raw).toLowerCase();
            if (!cleaned) return null;
            const ordDigit = cleaned.match(/^(\d+)(?:st|nd|rd|th)$/);
            if (ordDigit) return Number(ordDigit[1]);
            if (/^\d+(?:\.\d+)?$/.test(cleaned)) return Number(cleaned);
            if (cleaned === 'half') return 0.5;
            if (cleaned === 'normal' || cleaned === 'default') return 1;
            if (Object.hasOwn(ORDINAL_NUMBERS, cleaned)) return ORDINAL_NUMBERS[cleaned];
            if (Object.hasOwn(WORD_NUMBERS, cleaned)) return WORD_NUMBERS[cleaned];
            const decimal = cleaned.match(/^(?:(zero|one|two|\d+)\s+)?point\s+(.+)$/);
            if (decimal) {
                const whole = decimal[1] ? (Object.hasOwn(WORD_NUMBERS, decimal[1]) ? WORD_NUMBERS[decimal[1]] : Number(decimal[1])) : 0;
                const fracTokens = decimal[2].split(/\s+/).map(t => (Object.hasOwn(WORD_NUMBERS, t) ? String(WORD_NUMBERS[t]) : t));
                const frac = fracTokens.join('');
                if (Number.isFinite(whole) && /^\d+$/.test(frac)) return Number(`${whole}.${frac}`);
            }
            const parts = cleaned.split(/\s+/);
            if (parts.length === 2 && Object.hasOwn(WORD_NUMBERS, parts[0]) && Object.hasOwn(WORD_NUMBERS, parts[1]) &&
                WORD_NUMBERS[parts[0]] >= 20 && WORD_NUMBERS[parts[1]] < 10) {
                return WORD_NUMBERS[parts[0]] + WORD_NUMBERS[parts[1]];
            }
            return null;
        }

        function parseHandSections(caption) {
            const src = String(caption || '');
            const headings = [...src.matchAll(HAND_HEADING_RE)];
            return headings.map((h, i) => ({
                kind: h[1].toLowerCase(),
                heading: h[0],
                start: h.index,
                end: headings[i + 1]?.index ?? src.length,
                raw: src.slice(h.index, headings[i + 1]?.index ?? src.length)
            }));
        }

        function findHandEnd(caption, handKind) {
            const sec = parseHandSections(caption).find(s => s.kind === String(handKind || '').toLowerCase());
            if (!sec) return null;
            return sec.start + sec.raw.trimEnd().length;
        }

        // Returns the exact action-body span after "Left hand: [The left hand ]"
        // (or Right/Both), excluding any trailing whitespace before the next section.
        function findHandBodySpan(caption, handKind) {
            const kind = String(handKind || '').toLowerCase();
            const sec = parseHandSections(caption).find(s => s.kind === kind);
            if (!sec) return null;
            const afterHeadingOffset = sec.heading.length;
            const afterHeading = sec.raw.slice(afterHeadingOffset);
            const leadRe = kind === 'both'
                ? /^[ \t]*(?:(?:the[ \t]+)?both[ \t]+hands?\b[ \t]*)?/i
                : new RegExp(`^[ \\t]*(?:(?:the[ \\t]+)?${kind}[ \\t]+hand\\b[ \\t]*)?`, 'i');
            const leadLen = (afterHeading.match(leadRe)?.[0] || '').length;
            const trimmedEnd = sec.start + sec.raw.trimEnd().length;
            const bodyStart = Math.min(sec.start + afterHeadingOffset + leadLen, trimmedEnd);
            return {
                start: bodyStart,
                end: trimmedEnd,
                text: String(caption || '').slice(bodyStart, trimmedEnd)
            };
        }

        // Removes the redundant "the left hand" / "the right hand" / "both hands"
        // subject right after "Left hand:" / "Right hand:" / "Both hands:" when the
        // rest of the description is already accurate.
        function shortenHandSection(caption, target = 'both') {
            const src = String(caption || '');
            const sections = parseHandSections(src);
            if (!sections.length) return null;

            const want = String(target || 'both').toLowerCase();
            const kinds = want === 'both' ? new Set(['left', 'right', 'both']) : new Set([want]);
            const matched = sections.filter(s => kinds.has(s.kind));
            if (!matched.length) return { found: false, changed: false, text: src, caret: src.length };

            let out = src.slice(0, sections[0].start);
            let changed = false;
            let lastCaret = src.length;

            for (const sec of sections) {
                if (!kinds.has(sec.kind)) {
                    out += sec.raw;
                    continue;
                }
                const afterHeading = sec.raw.slice(sec.heading.length);
                const redundantRe = sec.kind === 'both'
                    ? /^([ \t]*)(?:(?:the[ \t]+)?both[ \t]+hands?\b[ \t]*)/i
                    : new RegExp(`^([ \\t]*)(?:(?:the[ \\t]+)?${sec.kind}[ \\t]+hand\\b[ \\t]*)`, 'i');
                const m = afterHeading.match(redundantRe);
                const restRaw = m ? afterHeading.slice(m[0].length) : '';
                if (m && restRaw.trim()) {
                    const rest = /^[a-z]/.test(restRaw) ? restRaw[0].toUpperCase() + restRaw.slice(1) : restRaw;
                    const spacing = m[1] || ' ';
                    out += sec.heading + spacing + rest;
                    changed = true;
                    lastCaret = out.trimEnd().length;
                } else {
                    out += sec.raw;
                }
            }
            return { found: true, changed, text: out, caret: lastCaret };
        }

        function removeHandSection(caption, handToRemove) {
            const target = String(handToRemove || '').toLowerCase();
            if (target !== 'left' && target !== 'right') return null;
            const src = String(caption || '');
            const sections = parseHandSections(src);
            if (!sections.length) return null;

            const kept = [];
            let removed = false;
            const preamble = src.slice(0, sections[0].start).trim();
            if (preamble) kept.push(preamble);

            for (const sec of sections) {
                if (sec.kind === target) {
                    removed = true;
                    continue;
                }
                const trimmed = sec.raw.trim();
                if (trimmed) kept.push(trimmed);
            }
            if (!removed) return null;

            const text = kept.join('\n').trim();
            return {
                text,
                caret: text.length,
                remainingField: target === 'left' ? 'Right Hand' : 'Left Hand'
            };
        }

        function stripRedundantSubject(leftText, spoken) {
            const trimmedLeft = String(leftText || '').trimEnd();
            let text = String(spoken || '').trim();
            if (!text) return '';

            if (/\bthe\s+left\s+hand$/i.test(trimmedLeft)) {
                text = text.replace(/^(?:the\s+)?left\s+hand\b[\s,:]*/i, '');
            } else if (/\bthe\s+right\s+hand$/i.test(trimmedLeft)) {
                text = text.replace(/^(?:the\s+)?right\s+hand\b[\s,:]*/i, '');
            } else if (/\bboth\s+hands\s*:$/i.test(trimmedLeft)) {
                text = text.replace(/^both\s+hands\b[\s,:]*/i, '');
            }
            return text.trim();
        }

        function adjustMidSentenceCase(leftText, addition) {
            if (!addition) return '';
            const trimmedLeft = String(leftText || '').trimEnd();
            if (!trimmedLeft || /[.!?:\n]$/.test(trimmedLeft)) return addition;
            // Lowercase leading capitalized word, hyphenated cap ("Spring-Like"), or standalone "A" mid-sentence
            let out = addition;
            if ((/^[A-Z][a-z]/.test(out) || /^A(?:\s|$)/.test(out)) && !/^I(?:\s|'|$)/.test(out)) {
                out = out[0].toLowerCase() + out.slice(1);
            }
            out = out.replace(/\b([a-z]+)-([A-Z][a-z]+)\b/g, (_, a, b) => `${a}-${b.toLowerCase()}`);
            return out;
        }

        // Enforces canonical ordering: Left hand ALWAYS before Right hand.
        function addHandPrefix(caption, handKind, trailingText = '') {
            const src = String(caption || '');
            const sections = parseHandSections(src);
            const hasLeft = sections.some(s => s.kind === 'left');
            const hasRight = sections.some(s => s.kind === 'right');
            const index = handKind === 'left' ? 0 : handKind === 'right' ? 1 : 2;
            const prefix = HAND_TEXTS[index].text;

            let cleanedTrail = stripRedundantSubject(prefix, trailingText);
            cleanedTrail = adjustMidSentenceCase(prefix, cleanedTrail);

            const targetField =
                handKind === 'both' ? 'Both Hands' :
                handKind === 'left' ? (hasRight ? 'Both Hands' : 'Left Hand') :
                (hasLeft ? 'Both Hands' : 'Right Hand');

            const existing = sections.find(s => s.kind === handKind);
            if (existing) {
                const rawTrimmedEnd = existing.start + existing.raw.trimEnd().length;
                if (!cleanedTrail) {
                    return { text: src, caret: rawTrimmedEnd, targetField, existed: true };
                }
                const applied = applyDictatedText(src, { start: rawTrimmedEnd, end: rawTrimmedEnd }, trailingText);
                return { text: applied.text, caret: applied.caret, targetField, existed: true };
            }

            const newBlock = cleanedTrail ? prefix + cleanedTrail : prefix;

            if (!src.trim()) {
                return { text: newBlock, caret: newBlock.length, targetField, existed: false };
            }

            if (handKind === 'left') {
                const rightSec = sections.find(s => s.kind === 'right');
                if (rightSec) {
                    const before = src.slice(0, rightSec.start).trimEnd();
                    const rightAndAfter = src.slice(rightSec.start).trimStart();
                    const head = before ? `${before}\n${newBlock}` : newBlock;
                    return {
                        text: `${head}\n${rightAndAfter}`,
                        caret: head.length,
                        targetField,
                        existed: false
                    };
                }
                const rest = src.trimStart();
                return {
                    text: `${newBlock}\n${rest}`,
                    caret: newBlock.length,
                    targetField,
                    existed: false
                };
            }

            const base = src.trimEnd();
            const text = `${base}\n${newBlock}`;
            return { text, caret: text.length, targetField, existed: false };
        }

        function replacePhrase(caption, targetPhrase, replacementPhrase, replaceAll = false) {
            const src = String(caption || '');
            const target = cleanCommand(targetPhrase);
            const replacement = String(replacementPhrase || '').trim();
            if (!target) return null;

            const re = phraseRegex(target, replaceAll);
            if (re.test(src)) {
                re.lastIndex = 0;
                const updated = src.replace(re, matched => matchCase(matched, replacement))
                    .replace(/[ \t]{2,}/g, ' ');
                VoiceTrace.match(()=>({operation:'replace',target,replacement,replaceAll,method:'exact',changed:updated!==src}));
                return updated === src ? null : { text: updated, matched: target };
            }

            if (!replaceAll) {
                const fuzzy = findFuzzySpan(src, target);
                if (fuzzy) {
                    const patched = matchCase(fuzzy.text, replacement);
                    const updated = (src.slice(0, fuzzy.start) + patched + src.slice(fuzzy.end))
                        .replace(/[ \t]{2,}/g, ' ');
                    VoiceTrace.match(()=>({operation:'replace',target,replacement,replaceAll,method:'fuzzy',matched:fuzzy.text,span:[fuzzy.start,fuzzy.end],changed:updated!==src}));
                    return updated === src ? null : { text: updated, matched: fuzzy.text };
                }
            }
            VoiceTrace.match(()=>({operation:'replace',target,replacement,replaceAll,method:'not-found'}));
            return null;
        }

        function replaceRange(caption, startQuery, endQuery, replacementPhrase, fromIndex = 0) {
            const src = String(caption || '');
            const span = findRangeSpan(src, startQuery, endQuery, fromIndex);
            if (!span) return null;
            const patched = matchCase(span.text, String(replacementPhrase || '').trim());
            const updated = (src.slice(0, span.start) + patched + src.slice(span.end)).replace(/[ \t]{2,}/g, ' ');
            return { text: updated, matched: span.text, caret: span.start + patched.length };
        }

        function cleanAfterDelete(value) {
            return value
                .replace(/[ \t]{2,}/g, ' ')
                .replace(/[ \t]+([.,;:!?])/g, '$1')
                .replace(/^[ \t]+|[ \t]+$/gm, '')
                .replace(/\n{3,}/g, '\n\n')
                .trim();
        }

        function deleteSpan(caption, start, end) {
            const src = String(caption || '');
            const s = Math.max(0, Math.min(src.length, start));
            const e = Math.max(s, Math.min(src.length, end));
            if (s === e) return null;
            const removed = src.slice(s, e);
            const updated = cleanAfterDelete(src.slice(0, s) + src.slice(e));
            return { text: updated, matched: removed, caret: Math.min(s, updated.length) };
        }

        function deletePhrase(caption, targetPhrase, fromIndex = 0) {
            const src = String(caption || '');
            const span = findPhraseSpan(src, targetPhrase, fromIndex);
            if (!span) return null;
            return deleteSpan(src, span.start, span.end);
        }

        function deleteRange(caption, startQuery, endQuery, fromIndex = 0) {
            const src = String(caption || '');
            const span = findRangeSpan(src, startQuery, endQuery, fromIndex);
            if (!span) return null;
            return deleteSpan(src, span.start, span.end);
        }

        function insertRelativeToPhrase(caption, textToInsert, anchorPhrase, position, fromIndex = 0) {
            const src = String(caption || '');
            const span = findPhraseSpan(src, anchorPhrase, fromIndex);
            if (!span) return null;
            const idx = position === 'before' ? span.start : span.end;
            const applied = applyDictatedText(src, { start: idx, end: idx }, textToInsert);
            return { text: applied.text, caret: applied.caret, matched: span.text };
        }

        function applyDictatedText(caption, selection, spoken) {
            const src = String(caption || '');
            const rawAddition = String(spoken || '').trim();
            if (!rawAddition) return { text: src, caret: src.length };

            const hasSelection = selection && Number.isInteger(selection.start) && Number.isInteger(selection.end);
            const start = hasSelection ? Math.max(0, Math.min(src.length, selection.start)) : src.length;
            const end = hasSelection ? Math.max(start, Math.min(src.length, selection.end)) : src.length;

            const left = src.slice(0, start);
            let right = src.slice(end);
            const replacedText = src.slice(start, end);
            const startsWithHandHeading = /^(?:left|right|both)[ \t]+hands?[ \t]*:/i.test(rawAddition);

            // Movable sentence-ending punctuation: when inserting/appending right after a full stop
            // (e.g. at the end of Left hand or Right hand), shift that full stop to after the new text.
            if (!replacedText && !startsWithHandHeading &&
                (!right || /^[\s\n]|^(?:left|right|both)[ \t]+hands?[ \t]*:/i.test(right))) {
                const punctMatch = left.match(/^([\s\S]*?[^.])([.!?])([ \t]*)$/);
                if (punctMatch) {
                    const leftCore = punctMatch[1];
                    const movedPunct = punctMatch[2];
                    const trailSpaces = punctMatch[3];
                    let addition = stripRedundantSubject(leftCore, rawAddition);
                    if (!addition) return { text: src, caret: start };
                    addition = adjustMidSentenceCase(leftCore, addition);
                    if (!/[.!?]$/.test(addition)) addition += movedPunct;
                    const lead = leftCore && !/[\s(\[\-/]$/.test(leftCore) && !/^[.,;:!?)]/.test(addition) ? ' ' : '';
                    const trail = trailSpaces || (right && !/^[\s.,;:!?)]/.test(right) ? ' ' : '');
                    const out = leftCore + lead + addition + trail + right;
                    return { text: out, caret: leftCore.length + lead.length + addition.length };
                }
            }

            let addition = stripRedundantSubject(left, rawAddition);
            if (!addition) return { text: src, caret: start };
            if (replacedText) {
                const startsUpper = replacedText[0] === replacedText[0].toUpperCase() && replacedText[0] !== replacedText[0].toLowerCase();
                if (startsUpper) {
                    addition = matchCase(replacedText, addition);
                } else if ((/^[A-Z][a-z]/.test(addition) || /^A(?:\s|$)/.test(addition)) && !/^I(?:\s|'|$)/.test(addition)) {
                    addition = addition[0].toLowerCase() + addition.slice(1);
                }
                addition = addition.replace(/\b([a-z]+)-([A-Z][a-z]+)\b/g, (_, a, b) => `${a}-${b.toLowerCase()}`);
                const trailingPunct = replacedText.match(/([.!?])$/)?.[1];
                if (trailingPunct && !/[.!?]$/.test(addition)) {
                    addition += trailingPunct;
                }
            } else {
                addition = adjustMidSentenceCase(left, addition);
                // Inserting at the start of a capitalized clause (e.g. shortened "Left hand: Holds a bowl."):
                // capitalize the new leading word and lowercase the displaced leading word cleanly.
                const rightStartsWord = right && !/^(?:left|right|both)[ \t]+hands?[ \t]*:/i.test(right) &&
                    /^[A-Z][a-z]/.test(right) && !/^I(?:\s|'|$)/.test(right);
                if (rightStartsWord && !startsWithHandHeading) {
                    const trimmedLeft = left.trimEnd();
                    if (!trimmedLeft || /[:.!?\n]$/.test(trimmedLeft)) {
                        if (/^[a-z]/.test(addition)) addition = addition[0].toUpperCase() + addition.slice(1);
                        if (!/[.!?]$/.test(addition)) {
                            right = right[0].toLowerCase() + right.slice(1);
                        }
                    }
                }
            }

            const lead = left && !/[\s(\[\-/]$/.test(left) && !/^[.,;:!?)]/.test(addition) ? ' ' : '';
            const trail = right && !/^[\s.,;:!?)]/.test(right) ? ' ' : '';
            const patch = lead + addition + trail;
            return { text: left + patch + right, caret: start + patch.length };
        }

        function inferHandField(caption) {
            const sections = parseHandSections(caption);
            if (!sections.length) return null;
            const hasLeft = sections.some(s => s.kind === 'left');
            const hasRight = sections.some(s => s.kind === 'right');
            const hasBoth = sections.some(s => s.kind === 'both');
            if (hasBoth || (hasLeft && hasRight)) return 'Both Hands';
            if (hasLeft) return 'Left Hand';
            if (hasRight) return 'Right Hand';
            return null;
        }

        function insertAtPosition(caption, textToInsert, edge, handKind = null) {
            const src = String(caption || '');
            const snippet = String(textToInsert || '').trim();
            if (!snippet) return null;

            if (handKind) {
                const span = findHandBodySpan(src, handKind);
                if (!span) return null;
                const pos = edge === 'start' ? span.start : span.end;
                const cleaned = edge === 'start' && span.text.trim()
                    ? snippet.replace(/[.!?]+$/, '').trim()
                    : snippet;
                if (!cleaned) return null;
                return applyDictatedText(src, { start: pos, end: pos }, cleaned);
            }

            const isHandBlock = /^(?:left|right|both)[ \t]+hands?[ \t]*:/i.test(snippet);
            if (edge === 'start') {
                if (!src.trim()) return { text: snippet, caret: snippet.length };
                if (isHandBlock) {
                    const text = `${snippet}\n${src.trimStart()}`;
                    return { text, caret: snippet.length };
                }
                const cleaned = snippet.replace(/[.!?]+$/, '').trim();
                return applyDictatedText(src, { start: 0, end: 0 }, cleaned || snippet);
            }

            if (!src.trim()) return { text: snippet, caret: snippet.length };
            if (isHandBlock) {
                const base = src.trimEnd();
                const text = `${base}\n${snippet}`;
                return { text, caret: text.length };
            }
            return applyDictatedText(src, { start: src.length, end: src.length }, snippet);
        }

        function extractHandFromCaption(sourceCaption, handKind) {
            const src = String(sourceCaption || '').trim();
            if (!src) return null;
            const kind = String(handKind || 'all').toLowerCase();
            if (kind === 'all') return { kind: 'all', fullCaption: src };

            const sections = parseHandSections(src);
            if (kind === 'left' || kind === 'right') {
                const sec = sections.find(s => s.kind === kind);
                if (!sec) return null;
                const span = findHandBodySpan(src, kind);
                return { kind, rawSection: sec.raw.trim(), body: (span?.text || '').trim() };
            }

            if (kind === 'both') {
                const bothSec = sections.find(s => s.kind === 'both');
                if (bothSec) {
                    const span = findHandBodySpan(src, 'both');
                    return { kind: 'both', rawSection: bothSec.raw.trim(), body: (span?.text || '').trim(), fullCaption: src };
                }
                const leftSec = sections.find(s => s.kind === 'left');
                const rightSec = sections.find(s => s.kind === 'right');
                if (leftSec || rightSec) {
                    return {
                        kind: 'both',
                        left: leftSec ? { rawSection: leftSec.raw.trim(), body: (findHandBodySpan(src, 'left')?.text || '').trim() } : null,
                        right: rightSec ? { rawSection: rightSec.raw.trim(), body: (findHandBodySpan(src, 'right')?.text || '').trim() } : null,
                        fullCaption: src
                    };
                }
                return { kind: 'both', fullCaption: src };
            }
            return null;
        }

        function replaceHandWithDescription(currentCaption, sourceCaption, targetKind = 'all') {
            const src = String(currentCaption || '');
            const kind = String(targetKind || 'all').toLowerCase();

            if (kind === 'both' || kind === 'all') {
                const cleaned = String(sourceCaption || '').trim();
                if (!cleaned) return { ok: false, reason: 'empty-source' };
                return { ok: true, text: cleaned, caret: cleaned.length, targetField: inferHandField(cleaned) };
            }

            const extracted = extractHandFromCaption(sourceCaption, kind);
            if (!extracted || !extracted.rawSection) return { ok: false, reason: 'missing-hand' };

            const sections = parseHandSections(src);
            const existing = sections.find(s => s.kind === kind);
            if (existing) {
                const trimmedEnd = existing.start + existing.raw.trimEnd().length;
                const text = src.slice(0, existing.start) + extracted.rawSection + src.slice(trimmedEnd);
                const caret = existing.start + extracted.rawSection.length;
                return { ok: true, text, caret, targetField: inferHandField(text) };
            }

            if (!src.trim()) {
                return { ok: true, text: extracted.rawSection, caret: extracted.rawSection.length, targetField: inferHandField(extracted.rawSection) };
            }
            if (kind === 'left') {
                const rightSec = sections.find(s => s.kind === 'right');
                if (rightSec) {
                    const before = src.slice(0, rightSec.start).trimEnd();
                    const rightAndAfter = src.slice(rightSec.start).trimStart();
                    const head = before ? `${before}\n${extracted.rawSection}` : extracted.rawSection;
                    const text = `${head}\n${rightAndAfter}`;
                    return { ok: true, text, caret: head.length, targetField: inferHandField(text) };
                }
                const text = `${extracted.rawSection}\n${src.trimStart()}`;
                return { ok: true, text, caret: extracted.rawSection.length, targetField: inferHandField(text) };
            }
            const base = src.trimEnd();
            const text = `${base}\n${extracted.rawSection}`;
            return { ok: true, text, caret: text.length, targetField: inferHandField(text) };
        }

        function insertHandFromDescription(currentCaption, sourceCaption, sourceKind = 'all', edge = 'end', destHand = null) {
            const src = String(currentCaption || '');
            const kind = String(sourceKind || 'all').toLowerCase();
            const posEdge = edge === 'start' ? 'start' : 'end';

            if (kind === 'left' || kind === 'right') {
                const extracted = extractHandFromCaption(sourceCaption, kind);
                if (!extracted || (!extracted.body && !extracted.rawSection)) return { ok: false, reason: 'missing-hand' };
                const targetHand = destHand || kind;
                const hasDest = Boolean(findHandBodySpan(src, targetHand));
                if (hasDest && extracted.body) {
                    const applied = insertAtPosition(src, extracted.body, posEdge, targetHand);
                    if (!applied) return { ok: false, reason: 'insert-failed' };
                    return { ok: true, text: applied.text, caret: applied.caret, targetField: inferHandField(applied.text) };
                }
                const block = extracted.rawSection;
                if (!src.trim()) {
                    return { ok: true, text: block, caret: block.length, targetField: inferHandField(block) };
                }
                const text = posEdge === 'start'
                    ? `${block}\n${src.trimStart()}`
                    : `${src.trimEnd()}\n${block}`;
                return { ok: true, text, caret: posEdge === 'start' ? block.length : text.length, targetField: inferHandField(text) };
            }

            if (kind === 'both' && !destHand) {
                const extracted = extractHandFromCaption(sourceCaption, 'both');
                if (!extracted) return { ok: false, reason: 'empty-source' };
                if (extracted.left && extracted.right &&
                    findHandBodySpan(src, 'left') && findHandBodySpan(src, 'right')) {
                    let next = src;
                    let caret = src.length;
                    if (extracted.left.body) {
                        const r1 = insertAtPosition(next, extracted.left.body, posEdge, 'left');
                        if (r1) { next = r1.text; caret = r1.caret; }
                    }
                    if (extracted.right.body) {
                        const r2 = insertAtPosition(next, extracted.right.body, posEdge, 'right');
                        if (r2) { next = r2.text; caret = r2.caret; }
                    }
                    return { ok: true, text: next, caret, targetField: inferHandField(next) };
                }
                if (extracted.body && findHandBodySpan(src, 'both')) {
                    const applied = insertAtPosition(src, extracted.body, posEdge, 'both');
                    if (applied) return { ok: true, text: applied.text, caret: applied.caret, targetField: inferHandField(applied.text) };
                }
                const applied = insertAtPosition(src, extracted.fullCaption || String(sourceCaption || '').trim(), posEdge, null);
                if (!applied) return { ok: false, reason: 'empty-source' };
                return { ok: true, text: applied.text, caret: applied.caret, targetField: inferHandField(applied.text) };
            }

            if (destHand) {
                const ext = extractHandFromCaption(sourceCaption, destHand);
                const snippet = ext?.body || String(sourceCaption || '').trim();
                const applied = insertAtPosition(src, snippet, posEdge, destHand);
                if (!applied) return { ok: false, reason: 'missing-dest' };
                return { ok: true, text: applied.text, caret: applied.caret, targetField: inferHandField(applied.text) };
            }

            const applied = insertAtPosition(src, String(sourceCaption || '').trim(), posEdge, null);
            if (!applied) return { ok: false, reason: 'empty-source' };
            return { ok: true, text: applied.text, caret: applied.caret, targetField: inferHandField(applied.text) };
        }

        return {
            cleanCommand,
            normalizeCommand,
            repairCommandPrefix,
            findPhraseSpan,
            findRangeSpan,
            stepWordCaret,
            findHandEnd,
            findHandBodySpan,
            parseSpokenNumber,
            shortenHandSection,
            removeHandSection,
            addHandPrefix,
            replacePhrase,
            replaceRange,
            deleteSpan,
            deletePhrase,
            deleteRange,
            insertRelativeToPhrase,
            insertAtPosition,
            extractHandFromCaption,
            replaceHandWithDescription,
            insertHandFromDescription,
            inferHandField,
            applyDictatedText
        };
    })();


    // v1.0.8: strict type-specific, ordinal and object/action-associated edits.
    // Never delegate these commands to the whole-hand/fuzzy editing paths.
    // Patches refer to original offsets, commit atomically as one undo entry,
    // and never change metadata or confirmation state directly.
    const VoiceHandEdits = (() => {
        const clean = value => String(value || '').trim().replace(/\s+/g,' ');
        const key = value => clean(value).toLowerCase();
        const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
        const phrasePattern = value => escape(clean(value)).replace(/\s+/g,'\\s+');
        const boundary = "[a-z0-9_'’-]";
        const exactHits = (text,phrase) => [...String(text).matchAll(new RegExp(
            '(?<!'+boundary+')'+phrasePattern(phrase)+'(?!'+boundary+')','gi'))];
        const fail = message => ({ok:false,message});
        const handName = hand => hand==='both'?'both hands':hand+' hand';
        const actionMap = new Map();
        for(const [lemma,forms] of VoiceVocabulary.entries){
            if(lemma==='be')continue; // auxiliary, not the action being edited
            for(let i=0;i<forms.length;i++){
                const form=key(forms[i]);
                if(!actionMap.has(form))actionMap.set(form,[]);
                actionMap.get(form).push({lemma,index:i});
            }
        }
        // "Remain idle" is an existing legitimate caption phrase, but do not
        // treat an idle description as a valid object/action transfer.
        const actionRe=new RegExp('^(?:'+[...actionMap.keys()].sort((a,b)=>b.length-a.length)
            .map(phrasePattern).join('|')+')(?!'+boundary+')','i');
        const objectTerm = x => /^[a-z0-9]+(?:['’-][a-z0-9]+)*(?:\s+[a-z0-9]+(?:['’-][a-z0-9]+)*)*$/i.test(x) &&
            x.length<=100 && x.split(/\s+/).length<=12 &&
            !/\b(?:left|right|both)\s+hands?\b/i.test(x);
        const commandVerb='(?:change|replace|fix|update)';
        const actionObject='(actions?|objects?)';
        const hand='(left|right|both)';
        const leading='^(?:please\\s+)?';
        const handWord='(?:\\s+(?:hands?|and|end))?';
        const parserPatterns=[
            {re:new RegExp(leading+commandVerb+'\\s+(?:the\\s+)?'+hand+handWord+'\\s+'+actionObject+'\\b(.*)$','i'),h:1,k:2,t:3},
            {re:new RegExp(leading+commandVerb+'\\s+(?:the\\s+)?'+actionObject+'\\s+(?:(?:in|on|of|for)\\s+)?(?:the\\s+)?'+hand+handWord+'\\b(.*)$','i'),h:2,k:1,t:3},
            {re:new RegExp(leading+'(?:in|on)\\s+(?:the\\s+)?'+hand+'\\s+hands?[,\\s]+'+commandVerb+'\\s+(?:the\\s+)?'+actionObject+'\\b(.*)$','i'),h:1,k:2,t:3}
        ];
        // Preserve established previous-description shortcuts exactly.
        const copySource=/^(?:(?:the\s+)?(?:(?:one|clip|description)\s+(?:from\s+)?before(?:\s+it)?|from\s+before(?:\s+it)?|(?:previous|prev|last|earlier|preceding|prior|next)(?:\s+(?:clip|description|one))?|above|one above|below|(?:one|clip|description)\s+(?:from\s+)?after(?:\s+it)?|(?:selected|highlighted)(?:\s+(?:description|clip|one))?|(?:that|this)\s+(?:description|clip|one)|(?:clip|description)\s+[a-z0-9]+|[a-z0-9]+\s+(?:clip|description)|(?:two|three|four|five|\d+)\s+(?:clips?\s+)?(?:from\s+)?before(?:\s+it)?))$/i;
        const ordWords='first second third fourth fifth sixth seventh eighth ninth tenth'.split(' ');
        const countWords='one two three four five six seven eight nine ten'.split(' ');
        function ordinal(raw){
            const t=key(raw).replace(/^(?:number|no\.?|#)\s*/,'');
            if(/^\d+(?:st|nd|rd|th)?$/.test(t)){
                const n=parseInt(t,10);return n>=1&&n<=99?n:null;
            }
            const i=ordWords.indexOf(t), j=countWords.indexOf(t);
            return i>=0?i+1:j>=0?j+1:null;
        }
        const orderToken='(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|one|two|three|four|five|six|seven|eight|nine|ten|\\d+(?:st|nd|rd|th)?)';
        function parse(raw){
            let text=VoiceCaptionOps.cleanCommand(raw);
            // Natural prefix ordinals: "change left hand second action...",
            // "change second object in left hand...". Canonicalize only this
            // explicit grammar, never content inside the provided value.
            const naturalA=text.match(new RegExp('^((?:please\\s+)?'+commandVerb+'\\s+(?:the\\s+)?'+hand+handWord+'\\s+)('+orderToken+')\\s+'+actionObject+'\\b(.*)$','i'));
            if(naturalA)text=naturalA[1]+naturalA[4]+' number '+naturalA[3]+naturalA[5];
            else {
                const naturalB=text.match(new RegExp('^((?:please\\s+)?'+commandVerb+'\\s+(?:the\\s+)?)('+orderToken+')\\s+'+actionObject+'\\s+((?:(?:in|on|of|for)\\s+)?(?:the\\s+)?'+hand+handWord+')\\b(.*)$','i'));
                if(naturalB)text=naturalB[1]+naturalB[3]+' '+naturalB[4]+' number '+naturalB[2]+naturalB[6];
            }
            let h=null,k=null,tail=null,style=null;
            for(let i=0;i<parserPatterns.length;i++){
                const p=parserPatterns[i],m=text.match(p.re);
                if(!m)continue;
                h=key(m[p.h]);k=key(m[p.k]);tail=clean(m[p.t]);style=i;break;
            }
            if(!h){
                const m=text.match(new RegExp(leading+commandVerb+'\\s+(?:the\\s+)?'+actionObject+'\\b(.*?)\\s+(?:in|on)\\s+(?:the\\s+)?'+hand+'\\s+hands?$','i'));
                if(m){k=key(m[1]);tail=clean(m[2]);h=key(m[3]);style=3;}
            }
            if(!h){
                if(new RegExp(leading+commandVerb+'\\s+(?:the\\s+)?(?:(?:'+orderToken+')\\s+)?'+actionObject+'\\b','i').test(text))
                    return {intent:true,ok:false,message:'Specify the hand: "change left hand action to …" or "change right hand object from … to …".'};
                return null;
            }
            const invalid=message=>({intent:true,ok:false,message});
            if(k.endsWith('s'))return invalid('Choose one action or object at a time; specify "from [old] to [new]".');
            if(k==='action'&&style===0&&copySource.test(tail.replace(/^(?:with|from|to)\s+/i,'')))return null;
            // Split on the command separator. In "from pass to to place"
            // the first "to" belongs to the verb, not the delimiter.
            let selector='',value='',implicitSeparator=false;
            const onlyNew=tail.match(/^(?:to|with)\s+(.+)$/i);
            if(onlyNew)value=clean(onlyNew[1]);
            else{
                const separators=[...tail.matchAll(/\s+(?:to|with)\s+/gi)];
                if(separators.length){
                    let chosen=separators[0];
                    // Only skip a delimiter that completes a known action
                    // (e.g. "pass to") and is immediately followed by another.
                    for(const sep of separators.slice(1)){
                        const before=clean(tail.slice(0,sep.index)).replace(/^from\s+/i,'');
                        const between=clean(tail.slice(chosen.index+chosen[0].length,sep.index));
                        if(k==='action'&&!between&&actionMap.has(key(before)))chosen=sep;
                    }
                    // RegExp matches can't overlap the single space between
                    // consecutive "to" tokens; handle that exact case.
                    let end=chosen.index+chosen[0].length;
                    const immediate=tail.slice(end).match(/^(?:to|with)\s+(.+)$/i);
                    const firstIsTo=/\bto\b/i.test(chosen[0]);
                    if(k==='action'&&immediate&&firstIsTo&&actionMap.has(key(tail.slice(0,chosen.index).replace(/^from\s+/i,'')+' to'))){
                        selector=clean(tail.slice(0,chosen.index)+' to');value=clean(immediate[1]);
                    }else{selector=clean(tail.slice(0,chosen.index));value=clean(tail.slice(end));}
                }
            }
            // STT often drops a short "to". Only a complete replacement
            // with an explicit hand qualifies; never reinterpret selectors,
            // partial instructions, or a command containing another action.
            if(!value&&tail&&!selector&&!/^(?:from|to|with|for|number|occurrence|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|one|two|three|four|five|six|seven|eight|nine|ten|\d|spell|literal|previous|next|submit|confirm|cancel|undo|save|change|replace|delete|remove|left|right|both)\b/i.test(tail)){
                const knownAction=actionMap.has(key(tail))||key(tail)==='pulse out';
                const simpleObject=/^[a-z][a-z'-]{1,29}$/i.test(tail)&&VoiceVocabulary.eligible(key(tail));
                if(k==='action'?knownAction:simpleObject){value=tail;implicitSeparator=true;}
            }
            if(!value||/^(?:to|with|from)$/i.test(value))
                return invalid('Say "change '+handName(h)+' '+k+' to [new]" or "… from [old] to [new]".');
            let number=null,occurrence=null,qualifier='',qualifierNumber=null,old='';
            let rest=selector;
            if(rest){
                const n=rest.match(new RegExp('^(?:number\\s+)?('+orderToken+')(?=$|\\s+from\\b)(.*)$','i'));
                if(n){
                    number=ordinal(n[1]);rest=clean(n[2]);
                    if(!number)return invalid('Use a positive action/object number (1–99).');
                }else if(/^number\b/i.test(rest))return invalid('Say a valid action/object number.');
                if(/^for\b/i.test(rest)){
                    const q=rest.match(/^for\s+(.+?)(?:\s+from\s+(.+))?$/i);
                    if(!q)return invalid('Specify the object or action after "for".');
                    qualifier=clean(q[1]);rest=q[2]?'from '+clean(q[2]):'';
                    if(k==='action'){
                        qualifier=qualifier.replace(/^object\s+/i,'');
                        if(!objectTerm(qualifier))return invalid('Specify the exact direct object for this action.');
                    }else{
                        qualifier=qualifier.replace(/^action\s+/i,'');
                        const an=qualifier.match(new RegExp('^(?:number\\s+)?('+orderToken+')$','i'));
                        if(an){
                            qualifierNumber=ordinal(an[1]);qualifier='';
                            if(!qualifierNumber)return invalid('Use a positive owning action number.');
                        }else if(!actionMap.has(key(qualifier)))
                            return invalid('Specify the owning action verb (e.g. "for holding") or "for action number two".');
                    }
                }
                if(rest){
                    old=clean(rest.replace(/^from\s+/i,''));
                    const occ=old.match(new RegExp('^(.+?)\\s+occurrence\\s+('+orderToken+')$','i'));
                    if(occ){old=clean(occ[1]);occurrence=ordinal(occ[2]);if(!occurrence)return invalid('Use a positive occurrence number.');}
                    else if(/\boccurrence\b/i.test(old))return invalid('Say "from [old] occurrence two to [new]".');
                    if(/^from$|^to$|^with$|^for$/i.test(old)||!old)return invalid('Incomplete old target.');
                }
            }
            if(number&&occurrence)return invalid('Use either a position number or an occurrence number, not both.');
            if(number&&(qualifier||qualifierNumber))return invalid('Use either an overall position number or an owning-action/object qualifier.');
            // Keep the selector intact on alternative-only value correction.
            const prefix='change '+handName(h)+' '+k+(number?' number '+number:'')+
                (qualifier||qualifierNumber?' for '+(k==='object'?'action ':'')+(qualifierNumber?'number '+qualifierNumber:qualifier):'')+
                (old?' from '+old:'')+(occurrence?' occurrence '+occurrence:'')+' to ';
            return {intent:true,ok:true,hand:h,kind:k,old,value,prefix,number,qualifier,qualifierNumber,occurrence,implicitSeparator};
        }
        function findSection(caption,kind){
            const sections=[...String(caption).matchAll(/\b(left|right|both)[ \t]+hands?[ \t]*:/gi)];
            const targets=sections.filter(s=>key(s[1])===kind);
            if(targets.length!==1)return fail(targets.length?'Duplicate '+handName(kind)+' sections — no edit made.':
                'No explicit '+handName(kind)+' section found. Use its heading or select a specific hand.');
            // A separate left/right section must not be inferred from a
            // combined caption, nor may "both" silently edit two sections.
            if(kind==='both'&&sections.some(s=>key(s[1])!=='both'))
                return fail('Mixed hand headings — choose one explicit section.');
            const span=VoiceCaptionOps.findHandBodySpan(caption,kind);
            return span&&span.text.trim()?{ok:true,...span}:fail('No readable action in '+handName(kind)+'.');
        }
        // Identify verbs only at clause starts (not every dictionary word in
        // the caption). Action-like nouns in "a comb", "a brush", "a spray
        // nozzle" are intentionally excluded. For unclear coordinated phrases,
        // keep the ambiguous region out of the editable span list.
        const separable = new Set([
            'pick up','put down','put on','take off','take out','take away','pull out','pull up','push down',
            'set down','set aside','place down','hand over','wipe off','wipe down','wipe away','press down',
            'brush off','brush away','clean up','rinse off','wash off','fold over','fold up','roll up','roll out',
            'turn over','turn on','turn off','switch on','switch off','slide out','slide in','lift up','drop in',
            'pour out','pour in','fill up','throw away','screw in','plug in','line up','separate out','spread out',
            'shake off','tuck in','tie up','cut off','cut out','trim off','open up','close up','snap on','snap off',
            'clip on','clip off','pull apart','push together','pick out','sort out','rub in','scrape off','peel off','pat dry','hold in place'
        ]);
        const splitForms=new Set();
        for(const lemma of separable)for(const form of VoiceVocabulary.entries.get(lemma)||[])splitForms.add(key(form));
        function scanBody(body,kind){
            const anchors=[{start:0,at:0,type:'start'}];
            const connector=/[.;!?\n]+\s*|,\s*(?:(?:and|then|while|before|after)\b\s*)?|\b(?:and\s+then|and\s+while|while|then|before|after|and|or|as)\b\s*|\busing\b(?=\s)/gi;
            for(const m of body.matchAll(connector)){
                const text=key(m[0]);
                const using=text==='using';
                const at=using?m.index:m.index+m[0].length;
                const type=/^(?:and|or)$/.test(text)?'coord':/^(?:while|then|before|after|and then|and while|as|using)$/.test(text)?'strong':'punct';
                if(at<body.length)anchors.push({start:m.index,at,type});
            }
            const actions=[],cuts=[];
            let uncertain=false;
            for(const a of anchors){
                let at=a.at;
                const ws=body.slice(at).match(/^\s*/)[0];at+=ws.length;
                // An explicit different subject inside the same hand body
                // makes that clause out of scope.
                const subject=body.slice(at).match(/^(?:the\s+)?(left|right|both)\s+hands?\b\s*/i);
                if(subject){
                    if(key(subject[1])!==kind){uncertain=true;cuts.push(a.start);continue;}
                    at+=subject[0].length;
                }
                const lead=body.slice(at).match(/^(?:(?:(?:is|are|am|was|were|be|been|being|has|have|had|does|do|did|will|can|could|would|should|may|might|must|shall|not|then|also|still|again)\b|[a-z]+ly\b)\s+)*/i)[0];
                at+=lead.length;
                // "as it moves" / arbitrary subjects are not guessed.
                const m=body.slice(at).match(actionRe);
                if(!m){
                    if(a.type==='start'||a.type==='strong'||(a.type==='punct'&&/[.;!?\n]/.test(body.slice(a.start,a.at)))){
                        uncertain=true;cuts.push(a.start);
                    }
                    continue;
                }
                const end=at+m[0].length, next=body.slice(end).trimStart();
                if(a.type==='coord'&&!subject){
                    // "and brushes the hair" clearly reads as a verb;
                    // "and brushes" / "and brush handle" may be a noun.
                    const clear=m[0].includes(' ')||/^(?:the|an?|some|another|each|every|any|one|two|three|it|them|his|her|its|their|this|that|these|those|to|into|onto|from|with|at|on|in|toward|towards)\b/i.test(next);
                    if(!clear){uncertain=true;cuts.push(a.start);continue;}
                }
                if(a.type==='punct'&&!subject&&/^(?:,)/.test(body.slice(a.start,a.at))&&
                    !/^(?:then|while|and|before|after)\b/i.test(body.slice(a.start+1).trimStart())){
                    // A comma can separate a list of nouns. Require a
                    // verb-like continuation instead of treating a listed
                    // object as an action.
                    if(!/^(?:the|an?|it|them|some|to|into|onto|from|with|on|at)\b/i.test(next)&&!m[0].includes(' ')){
                        uncertain=true;cuts.push(a.start);continue;
                    }
                }
                if(actions.some(x=>x.start===at))continue;
                actions.push({start:at,end,text:m[0],boundary:a.start,lead:lead.trim(),anchor:a.type,subject:Boolean(subject),
                    connector:key(body.slice(a.start,a.at))});
            }
            actions.sort((a,b)=>a.start-b.start);
            const objects=[];
            // Reuse the existing caption-object grammar, but recover exact
            // offsets and keep the owning verb. Never use its fuzzy matches.
            for(const action of actions){
                const end=Math.min(body.length,...actions.filter(x=>x.start>action.start).map(x=>x.boundary),
                    ...cuts.filter(x=>x>=action.end));
                action.clauseEnd=end;
                if(end<=action.end)continue;
                const originalRest=body.slice(action.end,end);
                const pronoun=originalRest.match(/^\s+(it|them|him|her|us|me|you)\b/i);
                if(pronoun&&(!/^her$/i.test(pronoun[1])||/^\s*(?:$|[.,;!?]|on\b|in\b|at\b|from\b|with\b|into\b|onto\b|up\b|out\b|off\b|down\b)/i.test(originalRest.slice(pronoun[0].length))))
                    action.directPronoun={end:action.end+pronoun[0].length,text:pronoun[1]};
                // A terminal separable particle, or one followed by a clear
                // second preposition, belongs to the verb. A preposition
                // followed by its noun ("puts scissors on the table") does not.
                if(!/\s/.test(action.text)){
                    const possible=[...originalRest.matchAll(/\b(in\s+place|up|down|out|off|away|back|over|in|on|aside|apart|together|dry)\b(?=\s*(?:[.,;!?]*$|on\b|onto\b|into\b|of\b|from\b|at\b|with\b|under\b|over\b|near\b))/gi)]
                        .filter(m=>m.index>0&&/[a-z0-9]/i.test(originalRest.slice(0,m.index))&&
                            !/[.,;!?]/.test(originalRest.slice(0,m.index))&&
                            !/\b(?:on|in|at|under|over|from|with|into|onto|near)\b/i.test(originalRest.slice(0,m.index)));
                    const particles=possible.filter(m=>splitForms.has(key(action.text+' '+m[1])));
                    if(possible.length&&!particles.length){action.splitUnclear=true;uncertain=true;}
                    if(particles.length===1&&possible.length===1){
                        const p=particles[0], start=action.end+p.index;
                        action.split={start,end:start+p[0].length,word:p[0],removeStart:action.end+originalRest.slice(0,p.index).trimEnd().length};
                        action.surface=action.text;
                        action.text+=' '+p[0];
                    }else if(possible.length>1){uncertain=true;action.splitUnclear=true;}
                }
                const rest=action.split
                    ? originalRest.slice(0,action.split.start-action.end)+' '.repeat(action.split.word.length)+originalRest.slice(action.split.end-action.end)
                    : originalRest;
                const breaks=[...rest.matchAll(new RegExp(OBJECT_BREAK.source+'|\\b(?:off|via|without|between|among)\\b','gi'))];
                if(action.split&&key(action.split.word)==='out'){
                    const after=rest.slice(action.split.end-action.end).match(/^\s*(of)\b/i);
                    if(after){
                        const i=action.split.end-action.end+after[0].lastIndexOf(after[1]);
                        breaks.push({index:i,0:after[1]});breaks.sort((a,b)=>a.index-b.index);
                    }
                }
                let from=0,role='direct';
                for(const b of [...breaks,{index:rest.length,0:''}]){
                    const raw=rest.slice(from,b.index);
                    const trim=raw.match(/^\s*/)[0].length;
                    // Keep trailing manner adverbs outside the noun phrase.
                    const part=raw.trim().replace(/\s+(?:firmly|gently|carefully|slowly|quickly|tightly|loosely|slightly|steadily|securely|lightly)$/i,'');
                    const phrases=captionObjects(part);
                    if(phrases.length===1&&objectTerm(phrases[0])){
                        const hits=exactHits(part,phrases[0]);
                        if(hits.length===1){
                            const h=hits[0],base=action.end+from+trim;
                            const pre=part.slice(0,h.index);
                            // Only a determiner may precede the parsed object;
                            // reject unknown leading material.
                            if(!pre.trim()||/^(?:(?:the|a|an|some|its|their|his|her|this|that)\s+)+$/i.test(pre)){
                                objects.push({start:base+h.index,end:base+h.index+h[0].length,
                                    text:h[0],fullStart:base,fullText:part.slice(0,h.index+h[0].length),role,action});
                            }
                        }
                    }
                    if(!b[0])break;
                    from=b.index+b[0].length;
                    if(!/^(?:and|or)$/i.test(b[0]))role='related';
                }
            }
            return {actions,objects,uncertain};
        }
        function preserveCase(old,value){
            if(old.length>1&&old===old.toUpperCase())return value.toUpperCase();
            if(/^[A-Z]/.test(old)&&/^[a-z]/.test(value))return value[0].toUpperCase()+value.slice(1);
            return value;
        }
        function formIndices(action,scan,depth=0){
            const indices=[...new Set((actionMap.get(key(action.text))||[]).map(x=>x.index))];
            if(!indices.length||depth>8)return indices;
            const lead=key(action.lead).split(/\s+/).filter(Boolean);
            const lastAux=[...lead].reverse().find(w=>/^(?:is|are|was|were|am|be|been|being|has|have|had|do|does|did|will|can|could|would|should|may|might|must|shall)$/.test(w));
            let expected=null;
            if(lastAux){
                if(/^(?:has|have|had)$/.test(lastAux))expected=[4];
                else if(/^(?:is|are|was|were|am|be|been|being)$/.test(lastAux))expected=[2,4];
                else expected=[0];
            }else if(!action.subject&&/^(?:and|or|and then|then)$/.test(action.connector||'')){
                const i=scan.actions.indexOf(action);
                if(i>0){
                    const previous=scan.actions[i-1];
                    const prior=formIndices(previous,scan,depth+1);
                    // Shared auxiliary or unmistakable finite/gerund form.
                    // Don't assume a tense from a purely ambiguous put/cut.
                    if(prior.length===1)expected=prior;
                }
            }
            // A simple past form and its identical past participle have
            // different context: without an auxiliary, a finite active verb
            // followed by a direct named object normally reads as past.
            if(!expected&&indices.length===2&&indices.includes(3)&&indices.includes(4)&&
                !/^(?:while|as|before|after|using|and while)$/.test(action.connector||'')&&
                (action.directPronoun||scan.objects.some(obj=>obj.action===action&&obj.role==='direct')))expected=[3];
            return expected?indices.filter(i=>expected.includes(i)):indices;
        }
        function actionReplacement(action,proposed,scan,{literal=false}={}){
            const indices=formIndices(action,scan);
            const newForms=actionMap.get(key(proposed))||[];
            if(!newForms.length)return fail('Unknown action "'+proposed+'". Say a known verb or phrasal action, e.g. "pick up", "place", or "scrub".');
            if(!indices.length)return fail('The old verb and auxiliary do not form a clear tense. Use a whole-hand edit.');
            const base=newForms.find(x=>x.index===0&&x.lemma===key(proposed));
            if(!base||literal){
                if(!newForms.some(n=>indices.includes(n.index)))
                    return fail('The new verb form is incompatible with the existing tense/auxiliary. Say the base verb to preserve it.');
                return {ok:true,value:proposed};
            }
            const variants=new Set(indices.map(i=>VoiceVocabulary.entries.get(base.lemma)[i]));
            if(variants.size!==1)return fail('The old action form is ambiguous. Say the intended inflected form or literal base: "'+
                [...variants].join('" / "')+'".');
            return {ok:true,value:[...variants][0]};
        }
        function actionMatches(span,query){
            if(key(span.text)===key(query))return true;
            const queryForms=actionMap.get(key(query))||[];
            const oldForms=actionMap.get(key(span.text))||[];
            // Match a spoken lemma to its inflected form, but never confuse a
            // base single-word action with a different phrasal verb.
            return queryForms.some(q=>q.index===0&&q.lemma===key(query)&&oldForms.some(o=>o.lemma===q.lemma));
        }
        function describe(spans){return [...new Set(spans.map(x=>x.text))].slice(0,6).join(', ');}
        function objectReplacement(body,span,proposed){
            if(!objectTerm(proposed)||/\b(?:while|then|before|after|and|or|in|on|into|onto|at|from|with|to|toward|towards)\b/i.test(proposed)||/^(?:submit(?: task| batch)?|confirm(?: clip)?|cancel|undo|save draft|next clip|previous clip|mark error)$/i.test(proposed))
                return fail('Say one object name or noun phrase, without another action or location.');
            // A caller can explicitly target the entire determiner + object.
            // Avoid duplicated determiners when replacing only the noun.
            if(span.start>span.objectStart &&
                /\b(?:pair|set|group|bundle|bunch|pack|stack|pile|box|bag|bottle|cup|handful)\s+of\s*$/i.test(body.slice(span.objectStart,span.start)))
                return fail('This is part of a quantity phrase. Specify the complete old phrase, e.g. "from pair of scissors to comb".');
            const newArticle=proposed.match(/^(?:a|an|the|some|this|that|his|her|its|their)\s+/i);
            const oldArticle=span.text.match(/^(?:a|an|the|some|this|that|his|her|its|their)\s+/i);
            if(newArticle&&!oldArticle&&span.start>span.objectStart)
                return fail('Omit the article when changing only part of an object phrase.');
            let start=span.start,value=proposed;
            const prefix=body.slice(span.fullStart,span.start);
            const clearPlural = phrase => /^(?:[2-9]\d*|[1-9]\d+|two|three|four|five|six|seven|eight|nine|ten|several|many)\s+/i.test(phrase) ||
                (!/^(?:pair|set|group|bundle|bunch|pack|stack|pile|box|bag|bottle|cup|handful)\s+of\b/i.test(phrase)&&
                /\b(?:scissors|shears|pliers|tongs|tweezers|glasses|pants|trousers|screws|nails|clips|combs|brushes|cups|bowls|pots|plates|bottles|spoons|forks|knives|shoes|socks|gloves|boxes|dishes|rags|cloths|tools|parts|pieces|lids|bags|cans|jars|wires|sticks|leaves)$/i.test(phrase));
            if(/^(?:a|an)\s+$/i.test(newArticle?.[0]||'')&&clearPlural(proposed.slice(newArticle[0].length)))
                return fail('Use the plural object without a/an, or specify a complete quantity phrase like "a pair of scissors".');
            const articleFor = word => {
                if(!/^[a-z][a-z'-]+$/.test(word))return null;
                const vowel=/^(?:[aeiou]|honest|hour|heir)/i.test(word)&&! /^(?:uni(?:form|que|t|vers|corn)|use|user|usual|utensil|utility|euro|one|once)/i.test(word);
                return vowel?'an':'a';
            };
            if(oldArticle&&!newArticle){
                const first=proposed.split(/\s+/)[0];
                const article=/^(?:a|an)\s+$/i.test(oldArticle[0])?articleFor(first):null;
                value=/^(?:a|an)\s+$/i.test(oldArticle[0])&&clearPlural(proposed)?proposed:article?preserveCase(oldArticle[0].trim(),article)+' '+proposed:oldArticle[0]+proposed;
            }
            else if(newArticle&&!oldArticle&&/^(?:a|an|the|some|this|that|his|her|its|their)\s+$/i.test(prefix)&&span.start===span.objectStart)start=span.fullStart;
            else if(!newArticle&&!oldArticle&&/^(?:a|an)\s+$/i.test(prefix)&&span.start===span.objectStart){
                // Only adjust the directly adjacent indefinite article for
                // ordinary words. Acronyms/numbers need an explicit article.
                const first=proposed.split(/\s+/)[0];
                const article=articleFor(first);
                if(clearPlural(proposed)){start=span.fullStart;value=proposed;}
                else if(article&&key(prefix)!==article){start=span.fullStart;value=preserveCase(prefix.trim(),article)+' '+proposed;}
            }
            return {ok:true,start,value};
        }
        function plan(caption,cmd,options={}){
            if(!cmd?.ok)return fail(cmd?.message||'Incomplete action/object edit.');
            const section=findSection(String(caption||''),cmd.hand);
            if(!section.ok)return section;
            let proposed=cmd.value,literal=false;
            if(VoiceSpelling.isSpecial(proposed)){
                const parsed=VoiceSpelling.read(proposed,{requireEnd:Boolean(options.requireSpellEnd)});
                if(!parsed?.ok)return fail(parsed?.message||'Unclear spelling.');
                proposed=parsed.text;
                literal=parsed.kind==='literal';
            }
            if(/^(?:is\s+|are\s+)?(?:remain(?:s|ing)?|stay(?:s|ing)?|rest(?:s|ing)?)\s+(?:idle|still)\b/i.test(section.text.trim()))
                return fail('This hand is described as idle/still. Use an explicit whole-hand rewrite for an active action.');
            const scan=scanBody(section.text,cmd.hand);
            let target,patch,owner=null;
            const advanced=Boolean(cmd.number||cmd.occurrence||cmd.qualifier||cmd.qualifierNumber);
            // An ordinal or ASSOCIATION must never use an incomplete hand
            // parse, where an omitted clause could change its meaning/index.
            if(advanced&&scan.uncertain)return fail('This hand has unclear clauses; an indexed/associated edit would be unsafe. Use an exact named phrase or select it manually.');
            const within=(x,action)=>x.start>=action.start&&x.end<=action.clauseEnd;
            const oldObjectMatches=(objects,query)=>{
                const result=[];
                for(const obj of objects)for(const hit of exactHits(obj.fullText,query)){
                    result.push({start:obj.fullStart+hit.index,end:obj.fullStart+hit.index+hit[0].length,
                        text:hit[0],fullStart:obj.fullStart,objectStart:obj.start,action:obj.action});
                }
                return result.sort((a,b)=>a.start-b.start);
            };
            const wholeObject=obj=>({start:obj.start,end:obj.end,text:obj.text,fullStart:obj.fullStart,objectStart:obj.start,action:obj.action});
            if(cmd.kind==='action'){
                let candidates=scan.actions;
                if(cmd.number){
                    const selected=candidates[cmd.number-1];
                    candidates=selected?[selected]:[];
                }
                if(cmd.qualifier){
                    // Only direct named objects qualify an action; a table
                    // used as a destination is not the acted-on object.
                    const direct=scan.objects.filter(o=>o.role==='direct');
                    const owning=new Set(direct.filter(o=>exactHits(o.fullText,cmd.qualifier).some(h=>o.fullStart+h.index+h[0].length===o.end)).map(o=>o.action));
                    candidates=candidates.filter(a=>owning.has(a));
                }
                if(cmd.old)candidates=candidates.filter(a=>actionMatches(a,cmd.old));
                if(cmd.occurrence){
                    if(!cmd.old)return fail('An occurrence number needs an explicit old action.');
                    const selected=candidates[cmd.occurrence-1];
                    candidates=selected?[selected]:[];
                }
                if(candidates.length!==1||(!advanced&&!cmd.old&&scan.uncertain)){
                    return fail('Specify one '+handName(cmd.hand)+' action. Detected: '+(describe(scan.actions)||'unclear')+
                        '. Use the action name, number, or its direct object. Nothing changed.');
                }
                target=candidates[0];
                if(target.splitUnclear)return fail('The particle of this action is unclear. Nothing changed.');
                if(cmd.old&&scan.uncertain){
                    const queryForms=actionMap.get(key(cmd.old))||[];
                    const queryBase=queryForms.find(q=>q.index===0&&q.lemma===key(cmd.old));
                    const spellings=queryBase?VoiceVocabulary.entries.get(queryBase.lemma):[cmd.old];
                    const outside=[...new Set(spellings)].flatMap(form=>exactHits(section.text,form))
                        .filter(hit=>!scan.actions.some(a=>hit.index>=a.start&&hit.index+hit[0].length<=a.end));
                    if(outside.length)return fail('This action may also occur in an unclear clause. Nothing changed.');
                }
                patch=actionReplacement(target,proposed,scan,{literal});
            }else{
                let eligibleObjects=scan.objects;
                if(cmd.qualifier||cmd.qualifierNumber){
                    const owners=cmd.qualifierNumber?[scan.actions[cmd.qualifierNumber-1]].filter(Boolean):
                        scan.actions.filter(a=>actionMatches(a,cmd.qualifier));
                    if(owners.length!==1)return fail('The owning action is missing or ambiguous. Specify "for action number [N]".');
                    owner=owners[0];eligibleObjects=eligibleObjects.filter(o=>o.action===owner);
                }
                let matches=[];
                if(cmd.number){
                    const direct=eligibleObjects.filter(o=>o.role==='direct');
                    const selected=direct[cmd.number-1];
                    if(!selected)return fail('Object number '+cmd.number+' is not available. Numbering counts named direct objects only, not locations/tools.');
                    matches=cmd.old?oldObjectMatches([selected],cmd.old):[wholeObject(selected)];
                }else if(cmd.old){
                    if(!objectTerm(cmd.old))return fail('Say one exact old object name.');
                    matches=oldObjectMatches(eligibleObjects,cmd.old);
                }else if(owner){
                    // With an owning action specified, a unique direct named
                    // object is enough, even when it also names a destination.
                    const direct=eligibleObjects.filter(o=>o.role==='direct');
                    if(direct.length===1&&!/\s/.test(direct[0].text))matches=[wholeObject(direct[0])];
                }else if(scan.objects.length===1&&scan.actions.length===1&&!scan.uncertain&&
                    scan.objects[0].role==='direct'&&!/\s/.test(scan.objects[0].text)){
                    matches=[wholeObject(scan.objects[0])];
                }
                if(cmd.old&&!cmd.number){
                    // Guard unparsed repeats even for an explicit occurrence:
                    // all mentions in the specified action scope must match
                    // real object spans before numbering can be trusted.
                    const mentions=exactHits(section.text,cmd.old).filter(h=>{
                        const span={start:h.index,end:h.index+h[0].length};
                        return (!owner||within(span,owner))&&!scan.actions.some(a=>
                            (span.start>=a.start&&span.end<=a.end)||(a.split&&span.start>=a.split.start&&span.end<=a.split.end));
                    });
                    if(cmd.occurrence){
                        if(mentions.length!==matches.length)return fail('Some repeated mentions could not be confirmed as objects. Nothing changed.');
                        const selected=matches[cmd.occurrence-1];matches=selected?[selected]:[];
                    }else if(mentions.length>1)return fail('The old object occurs more than once. Specify "occurrence two", or name its owning action. Nothing changed.');
                }
                if(matches.length!==1)return fail('Specify one exact '+handName(cmd.hand)+' object. Detected: '+(describe(eligibleObjects)||'no clear object')+
                    '. Use "from [old] to [new]", object number, or its owning action. Nothing changed.');
                target=matches[0];
                patch=objectReplacement(section.text,target,proposed);
            }
            if(!patch.ok)return patch;
            const start=section.start+(patch.start??target.start);
            const end=section.start+target.end;
            const old=String(caption).slice(start,end);
            const value=preserveCase(old,patch.value);
            // Preserve the natural object/particle order. For a known
            // separable replacement, "picks it up" becomes "puts it down",
            // not "puts down it". A simple verb removes only the old particle.
            // The two patches remain a single undoable caption update.
            if(cmd.kind==='action'&&key(target.text)===key(patch.value))
                return {ok:true,changed:false,text:String(caption),caret:end,old:target.text,value:patch.value};
            if(cmd.kind==='action'&&target.split){
                const src=String(caption);
                const particleStart=section.start+target.split.start, particleEnd=section.start+target.split.end;
                const removeStart=section.start+target.split.removeStart;
                if(removeStart<end||particleEnd>section.end||removeStart>=particleEnd||particleStart<removeStart)
                    return fail('Particle offsets are unclear. Nothing changed.');
                if(splitForms.has(key(patch.value))){
                    const [verb,...particle]=patch.value.split(' ');
                    const text=src.slice(0,start)+preserveCase(old,verb)+src.slice(end,particleStart)+particle.join(' ')+src.slice(particleEnd);
                    return {ok:true,changed:true,text,caret:start+verb.length,old:target.text,value:patch.value};
                }
                const text=src.slice(0,start)+value+src.slice(end,removeStart)+src.slice(particleEnd);
                return {ok:true,changed:true,text,caret:start+value.length,old:target.text,value:patch.value};
            }
            if(cmd.kind==='action'&&splitForms.has(key(patch.value))){
                const needsSplit=target.directPronoun||/\bin place$/i.test(patch.value);
                if(needsSplit){
                    let at=target.directPronoun?.end;
                    if(!at){
                        const direct=scan.objects.filter(o=>o.action===target&&o.role==='direct');
                        if(direct.length!==1)return fail('The replacement requires a clear direct object. Nothing changed.');
                        at=direct[0].end;
                    }
                    const insert=section.start+at;
                    if(insert<=end||insert>section.end)return fail('Object offsets are unclear. Nothing changed.');
                    const [verb,...particle]=patch.value.split(' '), src=String(caption);
                    const text=src.slice(0,start)+preserveCase(old,verb)+src.slice(end,insert)+' '+particle.join(' ')+src.slice(insert);
                    return {ok:true,changed:true,text,caret:start+verb.length,old:target.text,value:patch.value};
                }
            }
            const text=String(caption).slice(0,start)+value+String(caption).slice(end);
            if(key(old)===key(value))return {ok:true,changed:false,text:String(caption),caret:end,old,value};
            return {ok:true,changed:true,text,caret:start+value.length,old,value};
        }
        function apply(caption,cmd,bridge,options={}){
            const result=plan(caption,cmd,options);
            VoiceTrace.emit('HAND_EDIT_PLAN',()=>({command:cmd,ok:result.ok,changed:result.changed,
                reason:result.message,matched:result.old,replacement:result.value,caret:result.caret,
                proposedCaption:result.text}));
            if(!result.ok){
                if(VOICE_DEBUG)console.log('[LABOUR Voice][REJECTED HAND EDIT]',result.message);
                bridge.captureFailedHandEdit?.(caption,cmd,result);
                bridge.status(result.message);return false;
            }
            if(!result.changed){bridge.status('That '+cmd.kind+' is already present. Nothing changed.');return true;}
            // Existing path owns undo, read-only checks, and coverage bookkeeping.
            if(!bridge.applyCaptionText(result.text,{caret:result.caret}))return false;
            bridge.setMode?.('COMMAND');
            bridge.status('['+handName(cmd.hand)+'] '+cmd.kind+': '+result.old+' → '+result.value);
            return true;
        }
        function choose(finals,context){
            const primary=parse(finals[0]);
            if(!primary)return null;
            if(!primary.ok||VoiceSpelling.isSpecial(primary.value))return {text:finals[0],source:'final-0'};
            // No candidate or interim may change hand, edit type, or old
            // target. Only replacement payloads participate in ranking.
            const comparable=finals.map(parse).filter(p=>p?.ok&&p.hand===primary.hand&&p.kind===primary.kind&&key(p.old)===key(primary.old)&&p.number===primary.number&&p.occurrence===primary.occurrence&&key(p.qualifier)===key(primary.qualifier)&&p.qualifierNumber===primary.qualifierNumber);
            const picked=VoiceVocabulary.choose(comparable.map(p=>p.value),context,
                {actionPrefix:primary.kind==='action'?handName(primary.hand):'',kind:primary.kind});
            // Keep the original transcript when unchanged. Otherwise route a
            // canonical command with the primary target and chosen new value.
            return {...picked,text: picked.text===primary.value?finals[0]:primary.prefix+picked.text};
        }
        return Object.freeze({parse,plan,apply,choose,scanBody,findSection,actionMatches});
    })();


    // v1.0.9: silent, local pronunciation memory. A manual edit is evidence
    // ONLY when it follows a real voice-originated mutation in the same
    // caption and changes exactly one word within that mutation. Ordinary
    // annotation corrections, synthetic input, spelling/literal commands,
    // errors, workflow commands, and selection changes are not training data.
    const VoicePersonalMemory = (() => {
        const MAX_RECORDS=300, MAX_HITS=5, MIN_REPEAT=2, TTL=45000, IDLE=1500;
        const STORAGE='labour.voice.personal.v1.';
        const guard=/^(?:action|object|actions|objects|number|occurrence|first|second|third|fourth|fifth|hand|hands|left|right|both|spell|literal|help|confirm|submit|undo|delete|replace|correct|change|next|previous|error|idle|unknown|none|no|yes|not|and|or|with|from|into|onto|before|after|should|would|could|must|will)$/i;
        const safe = w => typeof w==='string' && /^[a-z]{3,30}$/.test(w) && VoiceVocabulary.eligible(w)&&!guard.test(w);
        const tokens = text=>[...String(text||'').matchAll(/[a-z0-9]+(?:['’-][a-z0-9]+)*/gi)]
            .map(m=>({word:m[0].toLowerCase(),raw:m[0],start:m.index,end:m.index+m[0].length}));
        const key = x=>String(x||'').trim().toLowerCase().replace(/\s+/g,' ');
        const sameScope=(a,b)=>!!a&&!!b&&a.profile===b.profile&&a.clipKey===b.clipKey&&a.owner===b.owner;
        const actionKnown=w=>VoiceVocabulary.actionForms.has(w);
        const actionRefs=new Map();
        for(const [lemma,forms] of VoiceVocabulary.entries){
            if(lemma.includes(' '))continue;
            forms.forEach((form,index)=>{
                if(!actionRefs.has(form))actionRefs.set(form,[]);
                actionRefs.get(form).push({lemma,index});
            });
        }
        const refs=w=>actionRefs.get(w)||[];
        const sameLemma=(a,b)=>refs(a).some(x=>refs(b).some(y=>x.lemma===y.lemma));
        const close=(a,b)=>safe(a)&&safe(b)&&a!==b&&(VoiceVocabulary.similar(a,b)||
            (Math.min(a.length,b.length)>=6&&Math.abs(a.length-b.length)<=2&&
                VoiceVocabulary.phoneticKey(a).length>=3&&VoiceVocabulary.phoneticKey(a)===VoiceVocabulary.phoneticKey(b)));
        function changedRange(before,after){
            if(before===after)return null;
            let lo=0,hi=after.length,oldHi=before.length;
            while(lo<hi&&lo<oldHi&&before[lo]===after[lo])lo++;
            while(hi>lo&&oldHi>lo&&before[oldHi-1]===after[hi-1]){hi--;oldHi--;}
            return hi>lo?{lo,hi}:null; // deletion-only voice edits never train
        }
        function oneWord(before,after){
            const x=tokens(before),y=tokens(after);
            if(x.length!==y.length)return null;
            const changed=x.map((w,i)=>w.word!==y[i].word?i:-1).filter(i=>i>=0);
            if(changed.length!==1)return null;
            const i=changed[0],old=x[i],next=y[i];
            // Keep leading/trailing text exactly intact: no punctuation,
            // quantity, hand, article, or unrelated edits in this observation.
            if(!safe(old.word)||!safe(next.word)||
               before.slice(0,old.start)!==after.slice(0,next.start)||
               before.slice(old.end)!==after.slice(next.end))return null;
            return {old,next};
        }
        function roleAt(caption,span,expectedHand=null){
            // A recognized heading and a locally parsed action/object span
            // are required. Unknown clauses and arbitrary text don't train.
            const headings=[...String(caption||'').matchAll(/\b(left|right|both)[ \t]+hands?[ \t]*:/gi)];
            const h=headings.filter((x,i)=>span.start>=x.index+x[0].length&&span.end<=(headings[i+1]?.index??caption.length));
            if(h.length!==1)return null;
            const hand=key(h[0][1]);
            if((expectedHand&&hand!==expectedHand)||headings.filter(x=>key(x[1])===hand).length!==1)return null;
            const body=VoiceCaptionOps.findHandBodySpan(caption,hand);
            if(!body||span.start<body.start||span.end>body.end)return null;
            const scan=VoiceHandEdits.scanBody(body.text,hand);
            if(scan.uncertain)return null;
            const local={start:span.start-body.start,end:span.end-body.start};
            if(scan.actions.some(a=>local.start>=a.start&&local.end<=a.end))return 'action';
            if(scan.objects.some(o=>local.start>=o.start&&local.end<=o.end))return 'object';
            return null;
        }
        function selectionKind(caption,field){
            if(!field||!Number.isInteger(field.selectionStart)||!Number.isInteger(field.selectionEnd))return null;
            if(field.selectionStart===field.selectionEnd)return null;
            const match=tokens(caption).filter(t=>t.start>=field.selectionStart&&t.end<=field.selectionEnd);
            if(match.length!==1||match[0].start!==field.selectionStart||match[0].end!==field.selectionEnd)return null;
            return roleAt(caption,match[0]);
        }
        function contentOf(text,mode,direct){
            const t=String(text||'').trim();
            if(!t||VoiceSpelling.isSpecial(t)||mode==='AWAITING_ERROR')return null;
            if(direct)return {value:t,kind:null};
            if(VoiceHandCopy.parse(t))return null;
            const typed=VoiceHandEdits.parse(t);
            if(typed){
                if(!typed.ok||VoiceSpelling.isSpecial(typed.value))return null;
                return {value:typed.value,kind:typed.kind,hand:typed.hand,selector:typed.prefix.toLowerCase()};
            }
            const inline=t.match(/^(?:dictate|type|append)\s+((?!previous\b|to\b|(?:left|right|both)\s+hands?\b).+)$/i);
            if(inline&&!VoiceSpelling.isSpecial(inline[1]))return {value:inline[1],kind:null};
            const hand=t.match(/^(?:the\s+)?(left|right)\s+hand\s+(.+)$/i);
            if(hand&&!VoiceSpelling.isSpecial(hand[2]))return {value:hand[2],kind:null,hand:key(hand[1])};
            // Only plain dictated content. Don't learn from the generic
            // editing, description-copy, metadata, error, or workflow router.
            if(mode==='DICTATE'&&!/^(?:please\s+)?(?:(?:in|on)\s+(?:the\s+)?(?:left|right|both)\s+hands?\b|(?:replace|change|fix|update|edit|rewrite|delete|remove|cut|drop|select|pick|find|insert|add|swap|switch|shorten|undo|clear|before|after|go|jump|move|next|previous|confirm|submit|save|cancel|stop|end|exit|start|show|hide|open|close|error|scene|command|mic|voice|use|copy|suggestion|description|spell|literal)\b)/i.test(t))
                return {value:t,kind:null};
            return null;
        }
        function intent(primary,picked,mode,direct=false){
            const raw=contentOf(primary,mode,direct), chosen=contentOf(picked?.text,mode,direct);
            if(!raw||!chosen||raw.kind!==chosen.kind||raw.hand!==chosen.hand||raw.selector!==chosen.selector)return null;
            return {raw:raw.value,chosen:chosen.value,kind:chosen.kind,hand:chosen.hand,mapped:picked?.source==='personal-history'?picked.edits||[]:[]};
        }
        function adaptRawAction(raw,applied,corrected){
            // A spoken base verb may have been inflected by the typed edit
            // (fold -> folds). Record the actually spoken base and the
            // appropriate base of the corrected verb, if unambiguous.
            const oldR=refs(raw), appliedR=refs(applied), newR=refs(corrected), out=new Set();
            for(const x of oldR)for(const a of appliedR)if(a.lemma===x.lemma)
                for(const n of newR)if(n.index===a.index)out.add(VoiceVocabulary.entries.get(n.lemma)[x.index]);
            return out.size===1?[...out][0]:null;
        }
        function observation(pending,manual){
            const diff=oneWord(pending.after,manual);
            if(!diff)return null;
            if(diff.old.end<=pending.range.lo||diff.old.start>=pending.range.hi)return null;
            const kind=roleAt(manual,diff.next,pending.intent.hand), beforeKind=roleAt(pending.after,diff.old,pending.intent.hand);
            if(!kind||(pending.intent.kind&&kind!==pending.intent.kind)||(beforeKind&&beforeKind!==kind))return null;
            const raw=tokens(pending.intent.raw),chosen=tokens(pending.intent.chosen);
            if(raw.length!==chosen.length)return null;
            // Require precisely one payload token associated with the edited
            // caption word. Typed actions may inflect it on application.
            const hit=chosen.map((w,i)=>w.word===diff.old.word||(kind==='action'&&sameLemma(w.word,diff.old.word))?i:-1).filter(i=>i>=0);
            if(hit.length!==1)return null;
            const rawWord=raw[hit[0]].word, used=chosen[hit[0]].word;
            let corrected=diff.next.word;
            if(kind==='action'&&used!==diff.old.word){
                const adapted=adaptRawAction(used,diff.old.word,corrected);
                if(!adapted)return null;
                corrected=adapted;
            }
            if(!safe(rawWord)||!safe(corrected))return null;
            const mapped=pending.intent.mapped.find(e=>key(e.from)===rawWord&&key(e.to)===used&&(!e.kind||e.kind===kind));
            // A user who corrects a silently applied mapping supplies negative
            // evidence, even if the new word is not a plausible sound match.
            const negative=mapped&&corrected!==used?{from:rawWord,to:used,kind}:null;
            if(rawWord===corrected)return negative?{negative,positive:null}:null;
            if(!close(rawWord,corrected))return negative?{negative,positive:null}:null;
            if(kind==='action'&&!actionKnown(corrected))return negative?{negative,positive:null}:null;
            return {negative,positive:{from:rawWord,to:corrected,kind}};
        }

        function failedIntent(primary,cmd){
            const raw=VoiceHandEdits.parse(primary);
            if(!cmd?.ok||!raw?.ok||raw.prefix.toLowerCase()!==cmd.prefix.toLowerCase()||
                key(raw.value)!==key(cmd.value)||VoiceSpelling.isSpecial(cmd.value))return null;
            // Never learn from ambiguous/unaddressed scope, numbers or
            // qualifiers that STT may have misrecognized.
            return {...cmd};
        }
        function failedObservation(pending,manual){
            const before=pending.after,cmd=pending.failed;
            if(!cmd?.ok||before===manual)return null;
            const found=new Map();
            function add(candidate,from,to,recordKind=cmd.kind){
                from=key(from);to=key(to);
                if(!close(from,to)||(cmd.kind==='action'&&!actionKnown(to)))return;
                const result=VoiceHandEdits.plan(before,candidate);
                if(!result.ok||!result.changed||result.text!==manual)return;
                found.set(from+'|'+to+'|'+recordKind,{from,to,kind:recordKind});
            }
            // A single unknown old or replacement word may be corrected.
            // Replay guarantees exact hand, object, tense and unchanged
            // remainder of the caption, rather than trusting an arbitrary edit.
            if(cmd.kind==='object'){
                const diff=oneWord(before,manual);
                if(!diff||roleAt(before,diff.old,cmd.hand)!=='object'||roleAt(manual,diff.next,cmd.hand)!=='object')return null;
                if(safe(key(cmd.old))&&!tokens(before).some(t=>t.word===key(cmd.old)))add({...cmd,old:diff.old.word},cmd.old,diff.old.word,'object-target');
                if(safe(key(cmd.value)))add({...cmd,value:diff.next.word},cmd.value,diff.next.word);
            }else{
                const oldSection=VoiceHandEdits.findSection(before,cmd.hand),newSection=VoiceHandEdits.findSection(manual,cmd.hand);
                if(!oldSection.ok||!newSection.ok)return null;
                const oldScan=VoiceHandEdits.scanBody(oldSection.text,cmd.hand),newScan=VoiceHandEdits.scanBody(newSection.text,cmd.hand);
                if(oldScan.uncertain||newScan.uncertain||oldScan.actions.length>20||newScan.actions.length>20)return null;
                if(safe(key(cmd.old))&&!actionKnown(key(cmd.old))&&!tokens(before).some(t=>t.word===key(cmd.old))&&!cmd.number&&!cmd.occurrence&&!cmd.qualifier&&!cmd.qualifierNumber){
                    for(const a of oldScan.actions)if(!a.splitUnclear&&safe(key(a.text)))add({...cmd,old:a.text},cmd.old,a.text,'action-target');
                }
                // If the spoken value is already a known verb/phrase, a
                // manual form change is not a pronunciation error.
                if(!actionKnown(key(cmd.value))){
                    const raw=key(cmd.value).split(' ');
                    for(const a of newScan.actions){
                        const actual=key(a.text).split(' ');
                        if(raw.length!==actual.length)continue;
                        const changed=raw.map((w,i)=>w!==actual[i]?i:-1).filter(i=>i>=0);
                        if(changed.length!==1||changed[0]!==0||a.splitUnclear)continue;
                        const i=changed[0];
                        add({...cmd,value:a.text},raw[i],actual[i]);
                    }
                }
            }
            return found.size===1?{positive:[...found.values()][0],negative:null}:null;
        }
        function normalize(records){
            if(!Array.isArray(records))return [];
            return records.filter(r=>r&&safe(r.from)&&safe(r.to)&&r.from!==r.to&&
                (['action','object','action-target','object-target'].includes(r.kind))&&Array.isArray(r.hits))
                .map(r=>({from:r.from,to:r.to,kind:r.kind,
                    hits:[...new Set(r.hits.filter(h=>typeof h==='string'&&/^[a-f0-9]{16,64}$/i.test(h)))].slice(-MAX_HITS),
                    misses:Math.max(0,Math.min(MAX_HITS,Number.isInteger(r.misses)?r.misses:0)),
                    seen:Number.isFinite(r.seen)?r.seen:0}))
                .sort((a,b)=>b.seen-a.seen).slice(0,MAX_RECORDS);
        }
        class Store {
            constructor({read,write,now=Date.now}={}){
                this.read=read||((k)=>typeof GM_getValue==='function'?GM_getValue(k,[]):[]);
                this.write=write||((k,v)=>{if(typeof GM_setValue==='function')GM_setValue(k,v);});
                this.now=now;
            }
            snapshot(profile){
                if(!profile)return [];
                try{return normalize(this.read(STORAGE+profile));}catch{return [];}
            }
            remember(scope,obs){
                if(!scope?.profile||!scope?.clipKey||!obs||(!obs.positive&&!obs.negative))return false;
                let records=this.snapshot(scope.profile),changed=false;
                if(obs.negative){
                    const n=obs.negative,r=records.find(x=>x.from===n.from&&x.to===n.to&&x.kind===n.kind);
                    if(r){r.hits=[];r.misses=1;r.seen=this.now();changed=true;}
                }
                if(obs.positive){
                    const p=obs.positive;
                    if(close(p.from,p.to)&&(['object','object-target'].includes(p.kind)||(['action','action-target'].includes(p.kind)&&actionKnown(p.to)))){
                        let r=records.find(x=>x.from===p.from&&x.to===p.to&&x.kind===p.kind);
                        if(!r){r={...p,hits:[],misses:0,seen:0};records.push(r);}
                        if(!r.hits.includes(scope.clipKey)){
                            r.hits.push(scope.clipKey);r.hits=r.hits.slice(-MAX_HITS);r.seen=this.now();changed=true;
                        }
                    }
                }
                if(!changed)return false;
                try{this.write(STORAGE+scope.profile,normalize(records));return true;}catch{return false;}
            }
        }
        function hasVideo(context,w){return context.current?.has(w)||context.counts?.has(w);}
        function actionVideo(context,w){return actionKnown(w)&&[...(context.actions||[])].some(a=>sameLemma(w,key(a))||key(a)===w||sameLemma(w,key(a).split(' ')[0]));}
        function contentRole(spans,index,context,kind,actionPrefix){
            if(kind==='action'||kind==='object')return kind;
            if(spans.length===1&&context.slotKind)return context.slotKind;
            const words=spans.map(t=>t.word), prefix=VoiceVocabulary.words(actionPrefix);
            if(VoiceVocabulary.actionSlot([...prefix,...words],prefix.length+index))return 'action';
            // Explicit article or clearly neighboring action: known object
            // context, not a general correction of arbitrary conversational text.
            if(index>0&&/^(?:a|an|the|some|this|that|his|her|its|their)$/.test(words[index-1]))return 'object';
            if(index>0&&actionKnown(words[index-1]))return 'object';
            return null;
        }
        function caseLike(raw,to){
            if(raw.length>1&&raw.toUpperCase()===raw)return to.toUpperCase();
            return /^[A-Z]/.test(raw)?to[0].toUpperCase()+to.slice(1):to;
        }
        function correct(text,context,{actionPrefix='',kind=null}={}){
            if(!context?.personal?.length||VoiceSpelling.isSpecial(text))return null;
            const spans=tokens(text),edits=[];
            // Never replace more than one token based solely on memory.
            for(let i=0;i<spans.length;i++){
                const w=spans[i].word;
                if(!safe(w)||hasVideo(context,w))continue; // both real terms may be intentional
                const role=contentRole(spans,i,context,kind,actionPrefix);
                const records=context.personal.filter(r=>r.from===w&&safe(r.to)&&close(w,r.to)&&r.hits.length>r.misses);
                const kinds=[...new Set(records.map(r=>r.kind))];
                // A single spoken word without a selection can use a
                // contextual object mapping, but never out-of-context trust.
                const knownRole=role||(spans.length===1&&kinds.length===1&&kinds[0]==='object'?'object':null);
                if(!knownRole||(knownRole==='action'&&actionVideo(context,w)))continue;
                const candidates=records.filter(r=>r.kind===knownRole);
                const video=candidates.filter(r=>(r.kind==='object'?(hasVideo(context,r.to)&&context.objectWords?.has(r.to)):actionVideo(context,r.to))&&
                    // Valid competing verbs need independent observations,
                    // since ordinary semantic edits may sound similar.
                    (r.kind!=='action'||!actionKnown(w)||r.hits.length-r.misses>=MIN_REPEAT));
                let selected=null;
                if(video.length===1)selected=video[0];
                else if(video.length===0&&role&&candidates.length===1){
                    const r=candidates[0];
                    // Only a repeated, non-conflicted observation may be used
                    // without video evidence, and never override a real verb.
                    const anyConflict=context.personal.some(x=>x.from===w&&x.kind===knownRole&&x.to!==r.to);
                    if(!anyConflict&&r.hits.length-r.misses>=MIN_REPEAT&&
                        (r.kind==='object'||(actionKnown(r.to)&&!actionKnown(w))))selected=r;
                }
                if(selected)edits.push({span:spans[i],from:w,to:selected.to,kind:selected.kind});
            }
            if(edits.length!==1)return null;
            const e=edits[0];
            return {text:text.slice(0,e.span.start)+caseLike(e.span.raw,e.to)+text.slice(e.span.end),
                source:'personal-history',edits:[{from:e.from,to:e.to,kind:e.kind}]};
        }
        // Memory-only state for one verified voice mutation. Trusted
        // beforeinput+input chain, same field/clip and debounce. Mirrored
        // synthetic textarea events are ignored; no mapping panel or toasts.
        class Learner {
            constructor(store,{now=Date.now,schedule=setTimeout,cancel=clearTimeout,valid=()=>true}={}){
                this.store=store;this.now=now;this.schedule=schedule;this.cancel=cancel;this.valid=valid;
                this.pending=null;this.timer=null;
            }
            clear(){
                if(this.timer!==null)this.cancel(this.timer);
                this.timer=null;this.pending=null;
            }
            arm(scope,before,after,source){
                this.clear();
                const range=changedRange(before,after);
                if(!scope||!source||!range||!this.valid(scope))return false;
                this.pending={scope,before,after,range,intent:source,last:after,at:this.now(),edge:null,field:null,manual:false};
                return true;
            }
            armFailed(scope,caption,cmd){
                this.clear();
                if(!scope||!cmd?.ok||!caption||!this.valid(scope))return false;
                this.pending={scope,before:caption,after:caption,range:null,failed:cmd,last:caption,at:this.now(),edge:null,field:null,manual:false};
                return true;
            }
            before(scope,field,event){
                const p=this.pending;
                if(!p||!event?.isTrusted||event.isComposing)return false;
                if(!sameScope(p.scope,scope)||!this.valid(scope)||this.now()-p.at>TTL){this.clear();return false;}
                if(/^(?:historyUndo|historyRedo)$/.test(event.inputType||'')||String(field.value)!==p.last){this.clear();return false;}
                p.edge={field,at:this.now()};return true;
            }
            input(scope,field,event){
                const p=this.pending;
                if(!p||!event?.isTrusted||event.isComposing)return false;
                if(!sameScope(p.scope,scope)||!this.valid(scope)||!p.edge||p.edge.field!==field||this.now()-p.edge.at>5000||this.now()-p.at>TTL){
                    this.clear();return false;
                }
                p.edge=null;p.field=field;p.last=String(field.value);p.manual=true;
                if(this.timer!==null)this.cancel(this.timer);
                this.timer=this.schedule(()=>{this.timer=null;this.flush(false);},IDLE);
                return true;
            }
            flush(force=false){
                const p=this.pending;
                if(!p)return false;
                if(!p.manual||!p.field||String(p.field.value)!==p.last||!this.valid(p.scope)||this.now()-p.at>TTL){
                    if(force||p.manual||this.now()-p.at>TTL)this.clear();
                    return false;
                }
                let obs;
                try{obs=p.failed?failedObservation(p,p.last):observation(p,p.last);}catch{this.clear();return false;}
                if(!obs){if(force)this.clear();return false;}
                this.clear();return this.store.remember(p.scope,obs);
            }
        }
        return Object.freeze({Store,Learner,intent,roleAt,selectionKind,observation,failedIntent,failedObservation,changedRange,correct,normalize,close});
    })();


    const VoiceErrorFlow = (() => {
        const CHOICES = [
            {
                id: 'no-valid-action',
                label: 'No valid action',
                pattern: /\b(?:no valid action|remain(?:s)? idle|idle|no action|nothing happens)\b/i,
                mode: 'predefined',
                text: () => ERROR_TEXTS[0].text
            },
            {
                id: 'hands-out-of-frame',
                label: 'Hands out of frame',
                pattern: /\b(?:hands? out of frame|out of frame|leave(?:s)? the frame|off screen|not in frame)\b/i,
                mode: 'predefined',
                text: () => ERROR_TEXTS[1].text
            },
            {
                id: 'hands-unclear',
                label: 'Hands unclear',
                pattern: /\b(?:hands? unclear|unclear|not clearly visible|blur(?:ry|red)?|occluded|blocked)\b/i,
                mode: 'predefined',
                text: () => ERROR_TEXTS[2].text
            },
            {
                id: 'image-quality',
                label: 'Image quality',
                pattern: /\b(?:image quality|poor quality|bad quality|low quality|quality issue)\b/i,
                mode: 'predefined',
                text: () => ERROR_TEXTS[3].text
            },
            {
                id: 'multiple-actions',
                label: 'Multiple actions',
                pattern: /\b(?:multiple actions?|multi action|multiple)\b/i,
                mode: 'multiple'
            },
            {
                id: 'other-error',
                label: 'Other error',
                pattern: /\b(?:other error|custom error|other)\b/i,
                mode: 'dictate'
            }
        ];

        function match(transcript) {
            const clean = VoiceCaptionOps.normalizeCommand(transcript);
            if (!clean) return null;
            return CHOICES.find(entry => entry.pattern.test(clean)) || null;
        }

        function execute(choice, bridge) {
            if (!choice) return false;
            if (choice.mode === 'predefined') {
                bridge.applyCaptionText(choice.text());
                bridge.setMode('COMMAND');
                bridge.status(`Filled error: ${choice.label}`);
                return true;
            }
            if (choice.mode === 'multiple') {
                bridge.annotator?.updateField('multiple');
                bridge.setMode('DICTATE', { oneShot: true });
                bridge.status('Multiple actions selected — speak to dictate');
                return true;
            }
            if (choice.mode === 'dictate') {
                bridge.setMode('DICTATE', { oneShot: true });
                bridge.status('Other error — speak custom description');
                return true;
            }
            return false;
        }

        return { CHOICES, match, execute };
    })();

    const VoiceCommandRouter = (() => {
        // Tolerates up to 2 short stray STT artifact words (e.g., "Sm", "To", "I")
        // before high-confidence structural/mode commands.
        const STRAY_LEAD = '(?:(?:[a-z]{1,3}\\s+){0,2})';
        const DEL_VERB = '(?:delete|remove|cut|drop)';
        const REP_VERB = '(?:replace|change|fix|update)';
        const SEL_VERB = '(?:select|highlight|pick|find)';

        function handleStructuralHandEdit(norm, lower, bridge) {
            const shortenHand = lower.match(new RegExp(`^${STRAY_LEAD}shorten(?:\\s+(?:the\\s+)?(left|right|both)(?:\\s+hands?)?)?$`));
            if (shortenHand) {
                const target = shortenHand[1] || 'both';
                const result = VoiceCaptionOps.shortenHandSection(bridge.getCaptionText(), target);
                const label = target === 'both' ? 'both hands' : `${target} hand`;
                if (!result || !result.found) {
                    bridge.status(`No ${label} section found`);
                    return { handled: true, matched: false };
                }
                if (!result.changed) {
                    bridge.status(`${label[0].toUpperCase() + label.slice(1)} already shortened`);
                    return { handled: true, matched: true };
                }
                if (bridge.applyCaptionText(result.text, { caret: result.caret })) {
                    bridge.setMode('COMMAND');
                    bridge.status(`Shortened ${label}`);
                }
                return { handled: true, matched: true };
            }

            const removeHand = lower.match(new RegExp(`^${STRAY_LEAD}${DEL_VERB}\\s+(?:the\\s+)?(left|right)\\s+hand(?:\\s+action)?$`));
            if (removeHand) {
                const result = VoiceCaptionOps.removeHandSection(bridge.getCaptionText(), removeHand[1]);
                if (!result) {
                    bridge.status(`No ${removeHand[1]} hand section found`);
                    return { handled: true, matched: false };
                }
                if (bridge.applyCaptionText(result.text, { caret: result.caret })) {
                    bridge.annotator?.updateField(result.remainingField);
                    bridge.setMode('COMMAND');
                    bridge.status(`Removed ${removeHand[1]} hand · selected ${result.remainingField}`);
                }
                return { handled: true, matched: true };
            }

            if (new RegExp(`^${STRAY_LEAD}(?:(?:swap|switch)\\s+hands?|swap)$`).test(lower)) {
                bridge.annotator?.action('swap-hands');
                bridge.status('Swapped hands');
                return { handled: true, matched: true };
            }

            const addPrefix = norm.match(new RegExp(`^${STRAY_LEAD}add\\s+(?:the\\s+)?(left|right|both)\\s+hands?(?:\\s+(.+))?$`, 'i'));
            if (addPrefix) {
                const handKind = addPrefix[1].toLowerCase();
                const trailing = (addPrefix[2] || '').trim();
                const result = VoiceCaptionOps.addHandPrefix(bridge.getCaptionText(), handKind, trailing);
                if (bridge.applyCaptionText(result.text, { caret: result.caret })) {
                    if (result.targetField) bridge.annotator?.updateField(result.targetField);
                    if (!trailing) {
                        bridge.setMode('DICTATE', { oneShot: true });
                        bridge.status(`Added ${handKind} hand — speak to dictate`);
                    } else {
                        bridge.status(`Added ${handKind} hand action`);
                    }
                }
                return { handled: true, matched: true };
            }

            // Edit / update / rewrite a hand section's action body (excluding "Left hand: The left hand "):
            //   - Bare hand in COMMAND mode: "left hand" / "right hand" / "both hands" -> selects body & enters DICTATE
            //   - Two-step: "edit left" / "edit left hand" / "edit left chunk" / "update right" -> selects body & enters DICTATE
            //   - One-shot: "edit left hand picks up a cup" / "update right chunk opens the bottle" -> replaces body immediately
            const bareHandEdit = bridge.mode === 'COMMAND'
                ? norm.match(/^(?:the\s+)?(left|right|both)\s+hands?$/i)
                : null;
            const editHandMatch =
                bareHandEdit ||
                norm.match(new RegExp(`^${STRAY_LEAD}(?:edit|update|rewrite)\\s+(?:the\\s+)?(left|right|both)(?:\\s+(?:hands?|and|then|end))?(?:\\s+(?:chunk|section|part|action|text|line))?(?:\\s+(?:(?:to|with)\\s+)?(.+))?$`, 'i')) ||
                norm.match(new RegExp(`^${STRAY_LEAD}(?:change|replace|fix)\\s+(?:the\\s+)?(left|right|both)\\s+(?:hands?(?:\\s+(?:chunk|section|part|action|text|line))?|chunk|section|part|action)(?:\\s+(?:(?:to|with)\\s+)?(.+))?$`, 'i'));
            if (editHandMatch) {
                const handKind = editHandMatch[1].toLowerCase();
                let replacement = (editHandMatch[2] || '').trim();
                // Ignore stray single filler/misheard-"hand" tokens so they never overwrite the action body.
                if (/^(?:and|then|end|hand|hands|chunk|section|part|action|text|line)$/i.test(replacement)) {
                    replacement = '';
                }
                // Let literal "replace left hand with right hand" fall through to phrase replacement.
                if (!/^(?:the\s+)?(?:left|right|both)\s+hands?$/i.test(replacement)) {
                    const caption = bridge.getCaptionText();
                    const span = VoiceCaptionOps.findHandBodySpan(caption, handKind);
                    if (!span) {
                        bridge.status(`No ${handKind} hand section found (say "add ${handKind} hand")`);
                        return { handled: true, matched: false };
                    }
                    if (replacement) {
                        const updated = VoiceCaptionOps.applyDictatedText(caption, { start: span.start, end: span.end }, replacement);
                        if (bridge.applyCaptionText(updated.text, { caret: updated.caret })) {
                            bridge.setMode('COMMAND');
                            bridge.status(`Updated ${handKind} hand section`);
                        }
                    } else {
                        if (bridge.focusSelection(span.start, span.end, { openEditor: true })) {
                            bridge.setMode('DICTATE', { oneShot: true });
                            bridge.status(`Updating ${handKind} hand — speak replacement`);
                        }
                    }
                    return { handled: true, matched: true };
                }
            }
            return { handled: false, matched: false };
        }

        // Fallback for fused "on to" / "in to" ("onto" / "into") inside explicit "from ..." range commands
        // when literal text isn't in caption (e.g., "remove from onto mat" -> "on ... mat").
        function findFusedRangeSpan(caption, restText) {
            const leading = restText.match(/^(onto|into)\s+(.+)$/i);
            if (leading) {
                const startWord = leading[1].toLowerCase() === 'onto' ? 'on' : 'in';
                const span = VoiceCaptionOps.findRangeSpan(caption, startWord, leading[2].trim(), 0);
                if (span) return span;
            }
            const mid = restText.match(/^(.+?)\s+(onto|into)\s+(.+)$/i);
            if (mid) {
                const span = VoiceCaptionOps.findRangeSpan(caption, mid[1].trim(), mid[3].trim(), 0);
                if (span) return span;
                const altStart = `${mid[1].trim()} ${mid[2].toLowerCase() === 'onto' ? 'on' : 'in'}`;
                const altSpan = VoiceCaptionOps.findRangeSpan(caption, altStart, mid[3].trim(), 0);
                if (altSpan) return altSpan;
            }
            return null;
        }

        function handleWordNavigation(norm, lower, bridge) {
            const caption = bridge.getCaptionText();
            const sel = bridge.getSelection() || { start: caption.length, end: caption.length };
            const searchFrom = sel.end < caption.length ? sel.end : 0;

            // 1. Range selection: "select/pick/find [from] [A] to [B]"
            const selRange = norm.match(new RegExp(`^${SEL_VERB}\\s+(?:from\\s+)?(.+?)\\s+(?:to|through|two)\\s+(.+)$`, 'i'));
            if (selRange) {
                const span = VoiceCaptionOps.findRangeSpan(caption, selRange[1], selRange[2], 0);
                if (span) {
                    bridge.focusSelection(span.start, span.end, { openEditor: true });
                    bridge.setMode('DICTATE', { oneShot: true });
                    bridge.status(`Selected "${span.text}" — speak replacement or say delete`);
                    return { handled: true, matched: true };
                }
                if (/\bfrom\b/i.test(norm)) {
                    bridge.status(`Could not find segment "${selRange[1]} … ${selRange[2]}"`);
                    return { handled: true, matched: false };
                }
            }

            if (new RegExp(`^${SEL_VERB}$`, 'i').test(lower)) {
                bridge.status('Say "select [word]" or "select from [A] to [B]"');
                return { handled: true, matched: false };
            }

            // 2. Single word/phrase selection (excluding native hand controls)
            const selWord = norm.match(new RegExp(`^${SEL_VERB}\\s+(.+)$`, 'i'));
            if (selWord && !/^(?:(?:on\s+)?(?:the\s+)?(?:left|right)\s+hand|(?:on\s+)?both\s+hands?)$/i.test(selWord[1].trim())) {
                const span = VoiceCaptionOps.findPhraseSpan(caption, selWord[1], searchFrom);
                if (!span) {
                    bridge.status(`Could not find "${selWord[1]}"`);
                    return { handled: true, matched: false };
                }
                bridge.focusSelection(span.start, span.end, { openEditor: true });
                bridge.setMode('DICTATE', { oneShot: true });
                const suffix = span.count > 1 ? ` (${span.occurrence}/${span.count})` : '';
                bridge.status(`Selected "${span.text}"${suffix} — speak replacement or say delete`);
                return { handled: true, matched: true };
            }

            // 3. Hand-section cursor jumps:
            //    - "start of [the] left|right hand" -> start of that hand's action body
            //    - "end of / go to / focus / append to [the] left|right hand" -> end of that hand's line
            const gotoHandEdge = lower.match(/^(?:(?:go|move|jump)\s+to\s+(?:the\s+)?)?(start|beginning|end)\s+of\s+(?:the\s+)?(left|right|both)\s+hands?$/);
            if (gotoHandEdge) {
                const edge = gotoHandEdge[1] === 'end' ? 'end' : 'start';
                const handKind = gotoHandEdge[2];
                const span = VoiceCaptionOps.findHandBodySpan(caption, handKind);
                if (!span) {
                    bridge.status(`No ${handKind} hand section found`);
                    return { handled: true, matched: false };
                }
                const pos = edge === 'start' ? span.start : span.end;
                bridge.focusSelection(pos, pos, { openEditor: true });
                bridge.setMode('DICTATE', { oneShot: true });
                bridge.status(`Cursor at ${edge} of ${handKind} hand — speak to dictate`);
                return { handled: true, matched: true };
            }

            const gotoHand = lower.match(/^(?:go\s+to|move\s+to|jump\s+to|focus|append\s+to|open\s+to)\s+(?:the\s+)?(left|right)\s+hand$/);
            if (gotoHand) {
                const pos = VoiceCaptionOps.findHandEnd(caption, gotoHand[1]);
                if (pos === null) {
                    bridge.status(`No ${gotoHand[1]} hand section found`);
                    return { handled: true, matched: false };
                }
                bridge.focusSelection(pos, pos, { openEditor: true });
                bridge.setMode('DICTATE', { oneShot: true });
                bridge.status(`Cursor at ${gotoHand[1]} hand — speak to dictate`);
                return { handled: true, matched: true };
            }

            // 4. Start / End of caption
            if (/^(?:(?:go|move|jump)\s+to\s+(?:the\s+)?)?(?:start|beginning)(?:\s+of\s+caption)?$/.test(lower)) {
                bridge.focusSelection(0, 0, { openEditor: true });
                bridge.setMode('DICTATE', { oneShot: true });
                bridge.status('Cursor at start — speak to dictate');
                return { handled: true, matched: true };
            }
            if (/^(?:(?:go|move|jump)\s+to\s+(?:the\s+)?)?end(?:\s+of\s+caption)?$/.test(lower)) {
                bridge.focusSelection(caption.length, caption.length, { openEditor: true });
                bridge.setMode('DICTATE', { oneShot: true });
                bridge.status('Cursor at end — speak to dictate');
                return { handled: true, matched: true };
            }

            // 5. Step cursor by one word
            if (/^(?:next\s+word|word\s+right|forward\s+(?:a\s+)?word)$/.test(lower)) {
                const pos = VoiceCaptionOps.stepWordCaret(caption, sel.end, 1);
                bridge.focusSelection(pos, pos, { openEditor: true });
                bridge.status('Moved to next word');
                return { handled: true, matched: true };
            }
            if (/^(?:(?:previous|prev)\s+word|word\s+left|back\s+(?:a\s+)?word)$/.test(lower)) {
                const pos = VoiceCaptionOps.stepWordCaret(caption, sel.start, -1);
                bridge.focusSelection(pos, pos, { openEditor: true });
                bridge.status('Moved to previous word');
                return { handled: true, matched: true };
            }

            // 6. Move cursor before / after / to a specific word or phrase
            const beforeWord = norm.match(/^(?:(?:move|go|jump|cursor)(?:\s+to)?\s+)?before\s+(.+)$/i);
            if (beforeWord) {
                const span = VoiceCaptionOps.findPhraseSpan(caption, beforeWord[1], searchFrom);
                if (!span) {
                    bridge.status(`Could not find "${beforeWord[1]}"`);
                    return { handled: true, matched: false };
                }
                bridge.focusSelection(span.start, span.start, { openEditor: true });
                bridge.setMode('DICTATE', { oneShot: true });
                bridge.status(`Cursor before "${span.text}" — speak to dictate`);
                return { handled: true, matched: true };
            }

            const afterWord = norm.match(/^(?:(?:move|go|jump|cursor)(?:\s+to)?\s+)?after\s+(.+)$/i);
            if (afterWord) {
                const span = VoiceCaptionOps.findPhraseSpan(caption, afterWord[1], searchFrom);
                if (!span) {
                    bridge.status(`Could not find "${afterWord[1]}"`);
                    return { handled: true, matched: false };
                }
                bridge.focusSelection(span.end, span.end, { openEditor: true });
                bridge.setMode('DICTATE', { oneShot: true });
                bridge.status(`Cursor after "${span.text}" — speak to dictate`);
                return { handled: true, matched: true };
            }

            const gotoWord = norm.match(/^(?:go\s+to|move\s+to|jump\s+to|cursor\s+(?:at|to))\s+(.+)$/i);
            if (gotoWord && !/^clip\b/i.test(gotoWord[1].trim())) {
                const span = VoiceCaptionOps.findPhraseSpan(caption, gotoWord[1], searchFrom);
                if (!span) {
                    bridge.status(`Could not find "${gotoWord[1]}"`);
                    return { handled: true, matched: false };
                }
                bridge.focusSelection(span.end, span.end, { openEditor: true });
                bridge.setMode('DICTATE', { oneShot: true });
                bridge.status(`Cursor at "${span.text}" — speak to dictate`);
                return { handled: true, matched: true };
            }

            return { handled: false, matched: false };
        }

        function handleInlineEdit(norm, bridge) {
            const lower = norm.toLowerCase();

            if (new RegExp(`^${STRAY_LEAD}(?:undo|undo\\s+last|remove\\s+last|delete\\s+last|cut\\s+last)$`).test(lower)) {
                bridge.status(bridge.undo() ? 'Undone' : 'Nothing to undo');
                return { handled: true, matched: true };
            }
            if (new RegExp(`^${STRAY_LEAD}(?:clear\\s+caption|clear\\s+all)$`).test(lower)) {
                bridge.applyCaptionText('', { caret: 0 });
                bridge.status('Caption cleared');
                return { handled: true, matched: true };
            }

            // Delete or replace currently highlighted selection
            if (new RegExp(`^(?:${DEL_VERB}|(?:${DEL_VERB})\\s+(?:that|it|selection))$`).test(lower)) {
                if (bridge.deleteCurrentSelection()) return { handled: true, matched: true };
                if (bridge.mode === 'COMMAND') {
                    bridge.status('Nothing selected — say "delete [word]" or "undo"');
                    return { handled: true, matched: false };
                }
                return { handled: false, matched: false };
            }
            const repSel = norm.match(new RegExp(`^${REP_VERB}\\s+(?:(?:that|it)\\s+)?(?:with|to)\\s+(.+)$`, 'i'));
            if (repSel) {
                const sel = bridge.getSelection();
                if (sel && sel.start !== sel.end) {
                    bridge.dictateText(repSel[1].trim());
                    return { handled: true, matched: true };
                }
            }

            // One-shot start/end insertion: "insert [X] at [the] start|end [of [the] left|right|both hand(s)]"
            const insEdge = norm.match(/^(?:insert|add)\s+(.+?)\s+at\s+(?:the\s+)?(start|beginning|end)(?:\s+of\s+(?:the\s+)?(left|right|both)\s+hands?)?$/i);
            if (insEdge) {
                const edge = insEdge[2].toLowerCase() === 'end' ? 'end' : 'start';
                const hand = insEdge[3] ? insEdge[3].toLowerCase() : null;
                const applied = VoiceCaptionOps.insertAtPosition(bridge.getCaptionText(), insEdge[1].trim(), edge, hand);
                if (!applied) {
                    bridge.status(hand ? `No ${hand} hand section found` : 'Could not insert text');
                    return { handled: true, matched: false };
                }
                bridge.applyCaptionText(applied.text, { caret: applied.caret });
                bridge.status(`Inserted "${insEdge[1].trim()}" at ${edge}${hand ? ` of ${hand} hand` : ''}`);
                return { handled: true, matched: true };
            }

            // One-shot relative insertion: "insert [X] before|after [Y]" / "add [X] before|after [Y]"
            const insRel = norm.match(/^(?:insert|add)\s+(.+?)\s+(before|after)\s+(.+)$/i);
            if (insRel) {
                const result = VoiceCaptionOps.insertRelativeToPhrase(
                    bridge.getCaptionText(), insRel[1], insRel[3], insRel[2].toLowerCase()
                );
                if (!result) {
                    bridge.status(`Could not find "${insRel[3]}"`);
                    return { handled: true, matched: false };
                }
                bridge.applyCaptionText(result.text, { caret: result.caret });
                bridge.status(`Inserted "${insRel[1]}" ${insRel[2].toLowerCase()} "${result.matched}"`);
                return { handled: true, matched: true };
            }

            // Range replace: "replace/change/fix [from] [A] to [B] with [C]"
            const repRange = norm.match(new RegExp(`^${REP_VERB}\\s+(from\\s+)?(.+?)\\s+(?:to|through|two)\\s+(.+?)\\s+with\\s+(.+)$`, 'i'));
            if (repRange) {
                const result = VoiceCaptionOps.replaceRange(bridge.getCaptionText(), repRange[2], repRange[3], repRange[4]);
                if (result) {
                    bridge.applyCaptionText(result.text, { caret: result.caret });
                    bridge.status(`Replaced "${result.matched}" → "${repRange[4]}"`);
                    return { handled: true, matched: true };
                }
                if (repRange[1]) {
                    bridge.status(`Could not find segment "${repRange[2]} … ${repRange[3]}"`);
                    return { handled: true, matched: false };
                }
            }

            // Range replace WITHOUT "with":
            //  1) "replace from A to B" -> selects A..B & enters DICTATE for next hold
            //  2) "replace from A to B <replacement>" -> one-shot replace when B is a 1-3 word end anchor
            const repFromNoWith = norm.match(new RegExp(`^${REP_VERB}\\s+from\\s+(.+?)\\s+(?:to|through|two)\\s+(.+)$`, 'i'));
            if (repFromNoWith) {
                const caption = bridge.getCaptionText();
                const startQ = repFromNoWith[1].trim();
                const rest = repFromNoWith[2].trim();
                const wholeSpan = VoiceCaptionOps.findRangeSpan(caption, startQ, rest, 0);
                if (wholeSpan) {
                    bridge.focusSelection(wholeSpan.start, wholeSpan.end, { openEditor: true });
                    bridge.setMode('DICTATE', { oneShot: true });
                    bridge.status(`Selected "${wholeSpan.text}" — speak replacement`);
                    return { handled: true, matched: true };
                }
                const tokens = [...rest.matchAll(/\S+/g)];
                for (let k = Math.min(3, tokens.length - 1); k >= 1; k--) {
                    const endQ = rest.slice(0, tokens[k - 1].index + tokens[k - 1][0].length).trim();
                    const repl = rest.slice(tokens[k].index).trim();
                    if (!repl) continue;
                    const res = VoiceCaptionOps.replaceRange(caption, startQ, endQ, repl, 0);
                    if (res) {
                        bridge.applyCaptionText(res.text, { caret: res.caret });
                        bridge.status(`Replaced "${res.matched}" → "${repl}"`);
                        return { handled: true, matched: true };
                    }
                }
                bridge.status(`Could not find segment "${startQ} … ${rest}"`);
                return { handled: true, matched: false };
            }

            // Range delete with explicit "from": "cut/delete/remove from [A] to [B]"
            const delRangeExplicit = norm.match(new RegExp(`^${DEL_VERB}\\s+from\\s+(.+?)\\s+(?:to|through|two)\\s+(.+)$`, 'i'));
            if (delRangeExplicit) {
                const result = VoiceCaptionOps.deleteRange(bridge.getCaptionText(), delRangeExplicit[1], delRangeExplicit[2]);
                if (!result) {
                    bridge.status(`Could not find segment "${delRangeExplicit[1]} … ${delRangeExplicit[2]}"`);
                    return { handled: true, matched: false };
                }
                bridge.applyCaptionText(result.text, { caret: result.caret });
                bridge.status(`Deleted "${result.matched}"`);
                return { handled: true, matched: true };
            }
            const delRangeFused = norm.match(new RegExp(`^${DEL_VERB}\\s+from\\s+(.+)$`, 'i'));
            if (delRangeFused) {
                const caption = bridge.getCaptionText();
                if (!VoiceCaptionOps.findPhraseSpan(caption, `from ${delRangeFused[1]}`, 0)) {
                    const span = findFusedRangeSpan(caption, delRangeFused[1]);
                    if (span) {
                        const result = VoiceCaptionOps.deletePhrase(caption, span.text);
                        if (result) {
                            bridge.applyCaptionText(result.text, { caret: result.caret });
                            bridge.status(`Deleted "${result.matched}"`);
                            return { handled: true, matched: true };
                        }
                    }
                }
            }

            // Phrase replace: prefer splitting on "with" before "to" so
            // "replace spring to with spring like" targets "spring to" (-> "spring 2").
            const rep =
                norm.match(new RegExp(`^${REP_VERB}\\s+(all\\s+)?(.+?)\\s+with\\s+(.+)$`, 'i')) ||
                norm.match(new RegExp(`^${REP_VERB}\\s+(all\\s+)?(.+?)\\s+to\\s+(.+)$`, 'i'));
            if (rep) {
                const replaceAll = Boolean(rep[1]);
                const result = VoiceCaptionOps.replacePhrase(bridge.getCaptionText(), rep[2], rep[3], replaceAll);
                if (!result) {
                    bridge.status(`Could not find "${rep[2]}"`);
                    return { handled: true, matched: false };
                }
                bridge.applyCaptionText(result.text);
                bridge.status(`Replaced "${result.matched}" → "${rep[3]}"`);
                return { handled: true, matched: true };
            }

            // Dangling "replace/change/fix [X] with" (user paused before saying replacement):
            // Highlight [X] and enter DICTATE mode so the very next phrase replaces it cleanly.
            const repDangling = norm.match(new RegExp(`^${REP_VERB}\\s+(?:all\\s+)?(.+?)\\s+(?:with|to)$`, 'i'));
            if (repDangling) {
                const targetQ = repDangling[1].trim();
                const span = VoiceCaptionOps.findPhraseSpan(bridge.getCaptionText(), targetQ, 0);
                if (span) {
                    bridge.focusSelection(span.start, span.end, { openEditor: true });
                    bridge.setMode('DICTATE', { oneShot: true });
                    bridge.status(`Selected "${span.text}" — speak replacement`);
                    return { handled: true, matched: true };
                }
                bridge.status(`Could not find "${targetQ}"`);
                return { handled: true, matched: false };
            }

            if (/^(?:update|edit|replace|change|fix)$/i.test(lower)) {
                bridge.status('Say "update left/right", "replace [X] with [Y]", or "replace from [A] to [B]"');
                return { handled: true, matched: false };
            }

            // Implicit replace on an active text selection when STT drops "with":
            // e.g. "onto" is highlighted + "Replace onto the wooden table"
            const repImplicitSel = norm.match(new RegExp(`^${REP_VERB}\\s+(?:(?:that|it)\\s+)?(.+)$`, 'i'));
            if (repImplicitSel) {
                const sel = bridge.getSelection();
                if (sel && sel.start !== sel.end) {
                    bridge.dictateText(repImplicitSel[1].trim());
                    return { handled: true, matched: true };
                }
            }

            // Phrase delete: "cut/drop/delete/remove X" (also falls back to range delete if "A to B" without "from")
            const del = norm.match(new RegExp(`^${DEL_VERB}(?:\\s+(?:words?|text))?\\s+(.+)$`, 'i'));
            if (del) {
                const body = del[1].trim();
                const literal = VoiceCaptionOps.deletePhrase(bridge.getCaptionText(), body);
                if (literal) {
                    bridge.applyCaptionText(literal.text, { caret: literal.caret });
                    bridge.status(`Deleted "${literal.matched}"`);
                    return { handled: true, matched: true };
                }
                // Fallback for "Remove screws to basket" (omitted "from")
                const impliedRange = body.match(/^(.+?)\s+(?:to|through|two)\s+(.+)$/i);
                if (impliedRange) {
                    const ranged = VoiceCaptionOps.deleteRange(bridge.getCaptionText(), impliedRange[1], impliedRange[2]);
                    if (ranged) {
                        bridge.applyCaptionText(ranged.text, { caret: ranged.caret });
                        bridge.status(`Deleted "${ranged.matched}"`);
                        return { handled: true, matched: true };
                    }
                }
                bridge.status(`Could not find "${body}"`);
                return { handled: true, matched: false };
            }
            return { handled: false, matched: false };
        }

        function parseTargetHandKind(raw) {
            const s = String(raw || '').toLowerCase().trim();
            if (/^(?:the\s+)?left\b/.test(s)) return 'left';
            if (/^(?:the\s+)?right\b/.test(s)) return 'right';
            if (/^(?:the\s+)?both\b/.test(s)) return 'both';
            return 'all';
        }

        function handleDescriptionBridge(norm, lower, bridge) {
            if (typeof bridge.resolveDescriptionSource !== 'function') return { handled: false, matched: false };

            // 1. Descriptions panel voice controls
            if (/^(?:next\s+description|description\s+down)$/.test(lower)) {
                const row = bridge.controlDescriptions?.('step', 1);
                bridge.status(row ? `Descriptions: ${row.title}` : 'No descriptions available');
                return { handled: true, matched: Boolean(row) };
            }
            if (/^(?:(?:previous|prev)\s+description|description\s+up)$/.test(lower)) {
                const row = bridge.controlDescriptions?.('step', -1);
                bridge.status(row ? `Descriptions: ${row.title}` : 'No descriptions available');
                return { handled: true, matched: Boolean(row) };
            }
            if (/^(?:(?:toggle|show|filter)\s+)?marked\s+descriptions?$/.test(lower)) {
                const on = bridge.controlDescriptions?.('marked');
                bridge.status(on ? 'Descriptions: Marked clips only' : 'Descriptions: All clips');
                return { handled: true, matched: true };
            }
            if (/^copy\s+(?:selected\s+)?description$/.test(lower)) {
                bridge.controlDescriptions?.('copy');
                bridge.status('Copied selected description');
                return { handled: true, matched: true };
            }
            if (/^(?:go\s+to|jump\s+to)\s+selected\s+description$/.test(lower)) {
                bridge.controlDescriptions?.('jump');
                bridge.status('Jumping to selected clip');
                return { handled: true, matched: true };
            }
            const selDescNum = lower.match(/^select\s+description\s+(.+)$/);
            if (selDescNum) {
                const num = VoiceCaptionOps.parseSpokenNumber(selDescNum[1]);
                if (Number.isInteger(num)) {
                    const row = bridge.controlDescriptions?.('select', num);
                    bridge.status(row ? `Selected ${row.title} in Descriptions` : `Clip ${num} not in Descriptions`);
                    return { handled: true, matched: Boolean(row) };
                }
            }

            const SRC_TOKEN = '(?:(?:the\\s+)?(?:(?:one|clip|description)\\s+(?:from\\s+)?before(?:\\s+it)?|from\\s+before(?:\\s+it)?|previous(?:\\s+(?:clip|description|one))?|prev(?:\\s+(?:clip|description|one))?|last(?:\\s+(?:clip|description|one))?|earlier(?:\\s+(?:clip|description|one))?|preceding(?:\\s+(?:clip|description))?|prior(?:\\s+(?:clip|description))?|above|one\\s+above|next(?:\\s+(?:clip|description|one))?|(?:one|clip|description)\\s+(?:from\\s+)?after(?:\\s+it)?|below|selected(?:\\s+(?:description|clip|one))?|highlighted(?:\\s+(?:description|clip))?|that\\s+(?:description|clip|one)|this\\s+(?:description|clip)|clip\\s+[a-z0-9]+|description\\s+[a-z0-9]+|[a-z0-9]+\\s+(?:clip|description)|(?:two|three|four|five|\\d+)\\s+(?:clips?\\s+)?(?:from\\s+)?before(?:\\s+it)?))';
            const TARGET_NOUN = '(?:(?:the\\s+)?(?:(?:left|right)\\s+hand|both\\s+hands?)(?:\\s+(?:description|caption|text|action|line))?|(?:the\\s+)?(?:description|caption))';

            // 2. REPLACE from another clip's description:
            //    - "replace right hand description with one [from] before it"
            //    - "replace right hand [with] the one before it" (tolerates dropped "with")
            //    - "replace left hand with previous" / "replace both hands description with clip 2"
            //    - "use / copy right hand [description] from previous" / "use previous right hand [description]"
            //    - "same left hand as previous" / "same as one before it"
            let replaceTarget = null;
            let replaceSource = null;

            const mRepWith = norm.match(new RegExp(`^${STRAY_LEAD}(?:${REP_VERB})\\s+(${TARGET_NOUN})\\s+(?:(?:with|from|to)\\s+)?(${SRC_TOKEN})$`, 'i'));
            if (mRepWith) {
                replaceTarget = parseTargetHandKind(mRepWith[1]);
                replaceSource = mRepWith[2];
            }
            if (!replaceSource) {
                const mUseFrom = norm.match(new RegExp(`^${STRAY_LEAD}(?:use|copy|take|paste|fill)\\s+(${TARGET_NOUN})\\s+from\\s+(${SRC_TOKEN})$`, 'i'));
                if (mUseFrom) {
                    replaceTarget = parseTargetHandKind(mUseFrom[1]);
                    replaceSource = mUseFrom[2];
                }
            }
            if (!replaceSource) {
                const mUseLead = norm.match(new RegExp(`^${STRAY_LEAD}(?:use|copy|take|paste|fill)\\s+(${SRC_TOKEN})(?:\\s+(${TARGET_NOUN}))?$`, 'i'));
                if (mUseLead) {
                    replaceSource = mUseLead[1];
                    replaceTarget = mUseLead[2] ? parseTargetHandKind(mUseLead[2]) : 'all';
                }
            }
            if (!replaceSource) {
                const mSameAs = norm.match(new RegExp(`^${STRAY_LEAD}same(?:\\s+(${TARGET_NOUN}))?\\s+as\\s+(${SRC_TOKEN})$`, 'i'));
                if (mSameAs) {
                    replaceTarget = mSameAs[1] ? parseTargetHandKind(mSameAs[1]) : 'all';
                    replaceSource = mSameAs[2];
                }
            }
            if (!replaceSource && /^(?:use|copy|apply)\s+(?:the\s+)?(?:selected\s+)?description$/i.test(lower)) {
                replaceTarget = 'all';
                replaceSource = 'selected';
            }

            if (replaceSource) {
                const resolved = bridge.resolveDescriptionSource(replaceSource);
                if (!resolved || !resolved.ok) {
                    bridge.status(resolved?.error || `Could not find description "${replaceSource}"`);
                    return { handled: true, matched: false };
                }
                const res = VoiceCaptionOps.replaceHandWithDescription(bridge.getCaptionText(), resolved.text, replaceTarget);
                if (!res.ok) {
                    const label = replaceTarget === 'all' ? 'description' : `${replaceTarget} hand description`;
                    bridge.status(`${resolved.label} has no ${label}`);
                    return { handled: true, matched: false };
                }
                if (bridge.applyCaptionText(res.text, { caret: res.caret })) {
                    if (res.targetField) bridge.annotator?.updateField(res.targetField);
                    bridge.setMode('COMMAND');
                    const tLabel = replaceTarget === 'all' ? 'description' : replaceTarget === 'both' ? 'both hands' : `${replaceTarget} hand`;
                    bridge.status(`Replaced ${tLabel} from ${resolved.label}`);
                }
                return { handled: true, matched: true };
            }

            // 3. INSERT AT START / END (or APPEND) from another clip's description:
            //    - "insert right hand [description] from previous at [the] start|end [of left|right hand]"
            //    - "insert previous right hand [description] at [the] start|end [of left|right hand]"
            //    - "insert [selected] right hand [description] at [the] start|end"
            //    - "append right hand [description] from previous" / "append previous right hand"
            let insTarget = null;
            let insSource = null;
            let insEdge = null;
            let insDestHand = null;

            const mInsFromEdge = norm.match(new RegExp(`^${STRAY_LEAD}(?:insert|add|put|place)\\s+(${TARGET_NOUN})\\s+from\\s+(${SRC_TOKEN})\\s+at\\s+(?:the\\s+)?(start|beginning|end)(?:\\s+of\\s+(?:the\\s+)?(left|right|both)\\s+hands?)?$`, 'i'));
            if (mInsFromEdge) {
                insTarget = parseTargetHandKind(mInsFromEdge[1]);
                insSource = mInsFromEdge[2];
                insEdge = mInsFromEdge[3].toLowerCase() === 'end' ? 'end' : 'start';
                insDestHand = mInsFromEdge[4] ? mInsFromEdge[4].toLowerCase() : null;
            }
            if (!insSource) {
                const mInsLeadEdge = norm.match(new RegExp(`^${STRAY_LEAD}(?:insert|add|put|place)\\s+(${SRC_TOKEN})(?:\\s+(${TARGET_NOUN}))?\\s+at\\s+(?:the\\s+)?(start|beginning|end)(?:\\s+of\\s+(?:the\\s+)?(left|right|both)\\s+hands?)?$`, 'i'));
                if (mInsLeadEdge) {
                    insSource = mInsLeadEdge[1];
                    insTarget = mInsLeadEdge[2] ? parseTargetHandKind(mInsLeadEdge[2]) : 'all';
                    insEdge = mInsLeadEdge[3].toLowerCase() === 'end' ? 'end' : 'start';
                    insDestHand = mInsLeadEdge[4] ? mInsLeadEdge[4].toLowerCase() : null;
                }
            }
            if (!insSource) {
                const mInsEdgeFrom = norm.match(new RegExp(`^${STRAY_LEAD}(?:insert|add|put|place)\\s+(${TARGET_NOUN})\\s+at\\s+(?:the\\s+)?(start|beginning|end)(?:\\s+of\\s+(?:the\\s+)?(left|right|both)\\s+hands?)?(?:\\s+from\\s+(${SRC_TOKEN}))?$`, 'i'));
                if (mInsEdgeFrom && (mInsEdgeFrom[4] || /\b(?:description|caption)\b/i.test(mInsEdgeFrom[1]))) {
                    insTarget = parseTargetHandKind(mInsEdgeFrom[1]);
                    insEdge = mInsEdgeFrom[2].toLowerCase() === 'end' ? 'end' : 'start';
                    insDestHand = mInsEdgeFrom[3] ? mInsEdgeFrom[3].toLowerCase() : null;
                    insSource = mInsEdgeFrom[4] || 'default';
                }
            }
            if (!insSource) {
                const mAppFrom = norm.match(new RegExp(`^${STRAY_LEAD}append\\s+(${TARGET_NOUN})\\s+from\\s+(${SRC_TOKEN})(?:\\s+to\\s+(?:the\\s+)?(left|right|both)\\s+hands?)?$`, 'i'));
                if (mAppFrom) {
                    insTarget = parseTargetHandKind(mAppFrom[1]);
                    insSource = mAppFrom[2];
                    insEdge = 'end';
                    insDestHand = mAppFrom[3] ? mAppFrom[3].toLowerCase() : null;
                }
            }
            if (!insSource) {
                const mAppLead = norm.match(new RegExp(`^${STRAY_LEAD}append\\s+(${SRC_TOKEN})(?:\\s+(${TARGET_NOUN}))?(?:\\s+to\\s+(?:the\\s+)?(left|right|both)\\s+hands?)?$`, 'i'));
                if (mAppLead) {
                    insSource = mAppLead[1];
                    insTarget = mAppLead[2] ? parseTargetHandKind(mAppLead[2]) : 'all';
                    insEdge = 'end';
                    insDestHand = mAppLead[3] ? mAppLead[3].toLowerCase() : null;
                }
            }

            if (insSource) {
                const resolved = bridge.resolveDescriptionSource(insSource);
                if (!resolved || !resolved.ok) {
                    bridge.status(resolved?.error || `Could not find description "${insSource}"`);
                    return { handled: true, matched: false };
                }
                const res = VoiceCaptionOps.insertHandFromDescription(
                    bridge.getCaptionText(), resolved.text, insTarget, insEdge, insDestHand
                );
                if (!res.ok) {
                    const label = insTarget === 'all' ? 'description' : `${insTarget} hand description`;
                    bridge.status(`${resolved.label} has no ${label}`);
                    return { handled: true, matched: false };
                }
                if (bridge.applyCaptionText(res.text, { caret: res.caret })) {
                    if (res.targetField) bridge.annotator?.updateField(res.targetField);
                    bridge.setMode('COMMAND');
                    const tLabel = insTarget === 'all' ? 'description' : insTarget === 'both' ? 'both hands' : `${insTarget} hand`;
                    bridge.status(`Inserted ${tLabel} from ${resolved.label} at ${insEdge}`);
                }
                return { handled: true, matched: true };
            }

            return { handled: false, matched: false };
        }

        function handleSuggestionBridge(norm, lower, bridge) {
            if (typeof bridge.getSuggestionItem !== 'function') return { handled: false, matched: false };

            // 1. Category tab & list navigation
            const tabMatch = lower.match(/^(?:(?:open|show|switch\s+to|go\s+to)\s+)?(?:suggestions?\s+)?(actions?|objects?|texts?|templates?)(?:\s+(?:tab|suggestions?))?$/);
            if (tabMatch && (/\b(?:tab|suggestions?)\b/.test(lower) || /^(?:open|show|switch\s+to|go\s+to)\s+(?:actions?|objects?|texts?|templates?)$/.test(lower))) {
                const rawCat = tabMatch[1];
                const cat = rawCat.startsWith('action') ? 'actions' : rawCat.startsWith('object') ? 'objects' : 'templates';
                bridge.controlSuggestions?.('category', cat);
                bridge.status(`Suggestions: ${cat === 'templates' ? 'Texts' : cat[0].toUpperCase() + cat.slice(1)}`);
                return { handled: true, matched: true };
            }
            if (/^(?:next\s+suggestion|suggestion\s+down)$/.test(lower)) {
                const item = bridge.controlSuggestions?.('step', 1);
                bridge.status(item ? `Suggestion: "${item.label || item.text}"` : 'No suggestions available');
                return { handled: true, matched: Boolean(item) };
            }
            if (/^(?:(?:previous|prev)\s+suggestion|suggestion\s+up)$/.test(lower)) {
                const item = bridge.controlSuggestions?.('step', -1);
                bridge.status(item ? `Suggestion: "${item.label || item.text}"` : 'No suggestions available');
                return { handled: true, matched: Boolean(item) };
            }

            // 2. Replace a phrase with a numbered suggestion:
            //    "replace [X] with suggestion [N] / object [N] / action [N]"
            const repSugg = norm.match(new RegExp(`^${STRAY_LEAD}${REP_VERB}\\s+(.+?)\\s+(?:with|to)\\s+(?:the\\s+)?(suggestion|action|object|template|text)\\s+([a-z0-9]+)$`, 'i'));
            if (repSugg) {
                const kindWord = repSugg[2].toLowerCase();
                const cat = kindWord === 'action' ? 'actions' : kindWord === 'object' ? 'objects' : (kindWord === 'template' || kindWord === 'text') ? 'templates' : null;
                const num = VoiceCaptionOps.parseSpokenNumber(repSugg[3]);
                if (Number.isInteger(num) && num >= 1) {
                    const item = bridge.getSuggestionItem({ category: cat, index: num });
                    if (!item) {
                        bridge.status(`No ${kindWord} #${num} found`);
                        return { handled: true, matched: false };
                    }
                    const res = VoiceCaptionOps.replacePhrase(bridge.getCaptionText(), repSugg[1], item.text, false);
                    if (!res) {
                        bridge.status(`Could not find "${repSugg[1]}"`);
                        return { handled: true, matched: false };
                    }
                    bridge.applyCaptionText(res.text);
                    bridge.status(`Replaced "${res.matched}" → "${item.text}"`);
                    return { handled: true, matched: true };
                }
            }

            // 3. Insert suggestion / action / object (at caret, start, end, or specific hand):
            //    - "insert suggestion [N] [at start|end [of left|right hand]]"
            //    - "suggestion [N]" / "first suggestion" / "insert selected suggestion"
            //    - "insert action [N] [at start|end [of left|right hand]]"
            //    - "insert object [N] [at start|end [of left|right hand]]"
            let cat = null;
            let idxNum = null;
            let edge = null;
            let destHand = null;
            let matchedSugg = false;

            const mSuggPos = norm.match(new RegExp(`^${STRAY_LEAD}(?:(?:insert|add|use|pick|append)\\s+)?(?:the\\s+)?(?:(selected)\\s+)?(suggestion|action\\s+suggestion|object\\s+suggestion|action|object|template|text)(?:\\s+(?:number\\s+)?([a-z0-9]+))?(?:\\s+at\\s+(?:the\\s+)?(start|beginning|end)(?:\\s+of\\s+(?:the\\s+)?(left|right|both)\\s+hands?)?)?$`, 'i'));
            if (mSuggPos) {
                const kindRaw = mSuggPos[2].toLowerCase();
                const numRaw = mSuggPos[3];
                const isBareWord = !mSuggPos[1] && !numRaw && !mSuggPos[4] && !/^(?:insert|add|use|pick|append)\b/i.test(norm);
                // Don't hijack bare "action" / "object" / "text" without verb or index
                if (!isBareWord || kindRaw.includes('suggestion')) {
                    const parsedNum = numRaw ? VoiceCaptionOps.parseSpokenNumber(numRaw) : null;
                    if (!numRaw || (Number.isInteger(parsedNum) && parsedNum >= 1)) {
                        matchedSugg = true;
                        cat = kindRaw.startsWith('action') ? 'actions'
                            : kindRaw.startsWith('object') ? 'objects'
                            : (kindRaw === 'template' || kindRaw === 'text') ? 'templates' : null;
                        idxNum = parsedNum;
                        edge = mSuggPos[4] ? (mSuggPos[4].toLowerCase() === 'end' ? 'end' : 'start') : (/^append\b/i.test(norm) ? 'end' : null);
                        destHand = mSuggPos[5] ? mSuggPos[5].toLowerCase() : null;
                    }
                }
            }
            if (!matchedSugg) {
                const mOrd = norm.match(new RegExp(`^${STRAY_LEAD}(?:(?:insert|add|use|pick|append)\\s+)?(?:the\\s+)?([a-z0-9]+)\\s+(suggestion|action|object)(?:\\s+at\\s+(?:the\\s+)?(start|beginning|end)(?:\\s+of\\s+(?:the\\s+)?(left|right|both)\\s+hands?)?)?$`, 'i'));
                if (mOrd) {
                    const parsedNum = VoiceCaptionOps.parseSpokenNumber(mOrd[1]);
                    if (Number.isInteger(parsedNum) && parsedNum >= 1) {
                        matchedSugg = true;
                        const kindRaw = mOrd[2].toLowerCase();
                        cat = kindRaw === 'action' ? 'actions' : kindRaw === 'object' ? 'objects' : null;
                        idxNum = parsedNum;
                        edge = mOrd[3] ? (mOrd[3].toLowerCase() === 'end' ? 'end' : 'start') : (/^append\b/i.test(norm) ? 'end' : null);
                        destHand = mOrd[4] ? mOrd[4].toLowerCase() : null;
                    }
                }
            }

            if (matchedSugg) {
                const item = bridge.getSuggestionItem({ category: cat, index: idxNum });
                if (!item) {
                    bridge.status(idxNum ? `Suggestion #${idxNum} not found` : 'No suggestion available (open Suggestions or check terms)');
                    return { handled: true, matched: false };
                }
                if (edge) {
                    const applied = VoiceCaptionOps.insertAtPosition(bridge.getCaptionText(), item.text, edge, destHand);
                    if (!applied) {
                        bridge.status(destHand ? `No ${destHand} hand section found` : 'Could not insert suggestion');
                        return { handled: true, matched: false };
                    }
                    bridge.applyCaptionText(applied.text, { caret: applied.caret });
                    bridge.status(`Inserted "${item.label || item.text}" at ${edge}${destHand ? ` of ${destHand} hand` : ''}`);
                } else {
                    const applied = VoiceCaptionOps.applyDictatedText(bridge.getCaptionText(), bridge.getSelection(), item.text);
                    bridge.applyCaptionText(applied.text, { caret: applied.caret });
                    bridge.status(`Inserted suggestion: "${item.label || item.text}"`);
                }
                return { handled: true, matched: true };
            }

            return { handled: false, matched: false };
        }

        // Apply the server's command using the current caption and DOM state.
        function route(rawTranscript, bridge, options = {}) {
            if(!VOICE_DEBUG)return routeImpl(rawTranscript,bridge,options);
            return VoiceTrace.scope(()=>{
                let before;
                VoiceTrace.emit('ROUTE_START',()=>({input:rawTranscript,options,...(before=VoiceTrace.snapshot(bridge))}));
                let handled,threw=false;
                try {handled=routeImpl(rawTranscript,bridge,options);return handled;}
                catch(error){threw=true;VoiceTrace.emit('ROUTE_EXCEPTION',()=>({name:error?.name,message:error?.message}));throw error;}
                finally{VoiceTrace.emit('ROUTE_END',()=>{
                    const after=VoiceTrace.snapshot(bridge);
                    const sameField=before&&before.clip===after.clip&&before.fieldClip===after.fieldClip&&before.field===after.field;
                    const captionChanged=sameField&&typeof before.caption==='string'&&typeof after.caption==='string'
                        ?before.caption!==after.caption:null;
                    return {handled,threw,status:bridge.lastStatus,captionChanged,modeChanged:before?before.mode!==after.mode:null,...after};
                });}
            },{route:true});
        }
        function routeImpl(rawTranscript, bridge, options = {}) {
            let trimmed = String(rawTranscript || '').trim();
            if (!trimmed) return false;
            if(bridge.mode!=='AWAITING_ERROR'){
                const copy=VoiceHandCopy.parse(trimmed);
                if(copy){
                    VoiceTrace.emit('ROUTE_PARSED',()=>({kind:'hand-copy',input:trimmed,parsed:copy}));
                    return VoiceHandCopy.apply(bridge.getCaptionText(),copy,bridge);
                }
            }
            if (bridge.mode !== 'AWAITING_ERROR' && VoiceSpelling.isSpecial(trimmed))
                return VoiceSpelling.apply(trimmed,bridge,{requireEnd:Boolean(options.requireSpellEnd)});
            if (bridge.mode !== 'AWAITING_ERROR') {
                const typedEdit=VoiceHandEdits.parse(trimmed);
                if(typedEdit){
                    VoiceTrace.emit('ROUTE_PARSED',()=>({kind:'hand-edit',input:trimmed,parsed:typedEdit}));
                    return VoiceHandEdits.apply(bridge.getCaptionText(),typedEdit,bridge,options);
                }
            }
            const norm = VoiceCaptionOps.normalizeCommand(trimmed);
            const lower = norm.toLowerCase();
            VoiceTrace.emit('ROUTE_PARSED',()=>({input:rawTranscript,recovered:trimmed,normalized:norm,mode:bridge.mode}));

            // A. Global voice lifecycle, help & mode controls (always active)
            if (new RegExp(`^${STRAY_LEAD}(?:stop\\s+listening|mic\\s+off|voice\\s+off)$`).test(lower)) {
                bridge.stop();
                return true;
            }
            if (new RegExp(`^${STRAY_LEAD}(?:(?:done|stop|end|exit)\\s+(?:dictat(?:e|ing|ion)|typing)|command\\s+mode|exit\\s+mode|cancel)$`).test(lower)) {
                bridge.setMode('COMMAND');
                bridge.status('Command mode');
                return true;
            }
            if (new RegExp(`^${STRAY_LEAD}(?:show|open|list)\\s+(?:voice\\s+)?commands$|^${STRAY_LEAD}voice\\s+(?:help|commands)$`).test(lower)) {
                bridge.annotator?.showPanel('voice-help');
                bridge.status('Opened Voice Commands');
                return true;
            }
            if (new RegExp(`^${STRAY_LEAD}(?:hide|close)\\s+(?:voice\\s+)?commands$`).test(lower)) {
                bridge.annotator?.showPanel(null);
                bridge.status('Closed Voice Commands');
                return true;
            }
            if (new RegExp(`^${STRAY_LEAD}(?:start|open|show|replay|run)\\s+tutorial$`).test(lower)) {
                tutorialManager.open(bridge.annotator, { startAt: 0 });
                bridge.status('Opened Interactive Tutorial');
                return true;
            }

            // B. AWAITING_ERROR sub-state
            if (bridge.mode === 'AWAITING_ERROR') {
                if (/^(?:native error|return clip|report clip error|mark clip error)$/.test(lower)) {
                    bridge.setMode('COMMAND');
                    bridge.annotator?.action('error');
                    bridge.status('Opened native error workflow');
                    return true;
                }
                const choice = VoiceErrorFlow.match(norm);
                if (choice) {
                    VoiceErrorFlow.execute(choice, bridge);
                    return true;
                }
                bridge.status('Say: no valid action, out of frame, unclear, image quality, multiple actions, or other');
                return false;
            }

            // C. DICTATE state: structural hand commands + inline edits + caret-aware append
            if (bridge.mode === 'DICTATE') {
                const handRes = handleStructuralHandEdit(norm, lower, bridge);
                if (handRes.handled) return handRes.matched;
                const editRes = handleInlineEdit(norm, bridge);
                if (editRes.handled) return editRes.matched;
                bridge.dictateText(trimmed);
                return true;
            }

            // D. COMMAND state

            // D0. Descriptions & Suggestions voice bridges (checked BEFORE editHandMatch / generic replace)
            const descRes = handleDescriptionBridge(norm, lower, bridge);
            if (descRes.handled) return descRes.matched;

            const suggRes = handleSuggestionBridge(norm, lower, bridge);
            if (suggRes.handled) return suggRes.matched;

            // D1. Structural hand-section edits (checked BEFORE generic "remove/delete X")
            const handRes = handleStructuralHandEdit(norm, lower, bridge);
            if (handRes.handled) return handRes.matched;

            // D2. Direct clip navigation by number or ordinal (e.g. "clip 4", "go to clip 4", "fourth clip")
            const gotoClipMatch =
                lower.match(new RegExp(`^${STRAY_LEAD}(?:go\\s+to\\s+clip|goto\\s+clip|clip)\\s+(.+)$`)) ||
                lower.match(new RegExp(`^${STRAY_LEAD}(?:(?:go\\s+to|goto)\\s+(?:the\\s+)?)?([a-z0-9]+)\\s+clip$`));
            if (gotoClipMatch) {
                const num = VoiceCaptionOps.parseSpokenNumber(gotoClipMatch[1]);
                if (Number.isInteger(num) && bridge.annotator?.clips.some(c => c.number === num)) {
                    bridge.annotator.select(num, { reveal: true });
                    bridge.status(`Selected Clip ${num}`);
                    return true;
                }
                if (/^(?:go\s+to|goto|clip)/i.test(lower) || num !== null) {
                    bridge.status(`Clip "${gotoClipMatch[1]}" not found`);
                    return false;
                }
            }

            // D2.5 Hand-scoped partial edits, selection & cursor positioning:
            //   - Prefix: "in/on [the] left|right hand replace/remove/select/before/after/insert ..."
            //   - Suffix: "select/before/after/go to/remove/insert ... in/on [the] left|right hand"
            let scopedHand = null;
            let scopedCmd = null;
            const leadScope = norm.match(/^(?:in|on)\s+(?:the\s+)?(left|right|both)\s+hands?[\s,]+(.+)$/i);
            if (leadScope) {
                scopedHand = leadScope[1].toLowerCase();
                scopedCmd = leadScope[2].trim();
            } else {
                const tailScope = norm.match(new RegExp(`^((?:${SEL_VERB}|${DEL_VERB}|before|after|go\\s+to|move\\s+to|jump\\s+to|cursor\\s+(?:at|to)|insert|add)\\s+.+?)\\s+(?:in|on)\\s+(?:the\\s+)?(left|right|both)\\s+hands?$`, 'i'));
                if (tailScope && !/\b(?:held|holding)\s*$/i.test(tailScope[1])) {
                    scopedHand = tailScope[2].toLowerCase();
                    scopedCmd = tailScope[1].trim();
                }
            }
            if (scopedHand && scopedCmd) {
                const fullCaption = bridge.getCaptionText();
                const span = VoiceCaptionOps.findHandBodySpan(fullCaption, scopedHand);
                const scopedLower = scopedCmd.toLowerCase();

                // If user said "in both hands" on a caption with separate Left hand + Right hand lines,
                // apply inline edits across BOTH hand sections in a single undoable update!
                if (!span && scopedHand === 'both') {
                    const targets = ['left', 'right'].filter(h => VoiceCaptionOps.findHandBodySpan(fullCaption, h));
                    if (!targets.length) {
                        bridge.status('No hand sections found');
                        return false;
                    }
                    let working = fullCaption;
                    let lastCaret = working.length;
                    let anyChanged = false;
                    let lastMsg = '';
                    for (const h of targets) {
                        const hSpan = VoiceCaptionOps.findHandBodySpan(working, h);
                        if (!hSpan) continue;
                        const sliceBridge = {
                            get mode() { return bridge.mode; },
                            set mode(v) { bridge.mode = v; },
                            annotator: bridge.annotator,
                            setMode: () => {},
                            stop: () => bridge.stop(),
                            status: msg => { lastMsg = msg; },
                            getCaptionText: () => working.slice(hSpan.start, hSpan.end),
                            getSelection: () => ({ start: 0, end: 0 }),
                            focusSelection: () => false,
                            deleteCurrentSelection: () => false,
                            applyCaptionText: (nextSlice, opts = {}) => {
                                const patched = working.slice(0, hSpan.start) + nextSlice + working.slice(hSpan.end);
                                if (patched !== working) {
                                    working = patched;
                                    lastCaret = typeof opts.caret === 'number' ? hSpan.start + opts.caret : hSpan.start + nextSlice.length;
                                    anyChanged = true;
                                }
                                return true;
                            },
                            dictateText: () => {},
                            undo: () => false
                        };
                        handleInlineEdit(scopedCmd, sliceBridge);
                    }
                    if (anyChanged) {
                        bridge.applyCaptionText(working, { caret: lastCaret });
                        bridge.status(`[Both hands] ${lastMsg || 'Updated'}`);
                        return true;
                    }
                    bridge.status(`[Both hands] ${lastMsg || `Could not apply "${scopedCmd}"`}`);
                    return false;
                }

                if (!span) {
                    bridge.status(`No ${scopedHand} hand section found`);
                    return false;
                }
                const scopedBridge = {
                    get mode() { return bridge.mode; },
                    set mode(v) { bridge.mode = v; },
                    annotator: bridge.annotator,
                    setMode: (m, opts) => bridge.setMode(m, opts),
                    stop: () => bridge.stop(),
                    status: msg => bridge.status(`[${scopedHand[0].toUpperCase() + scopedHand.slice(1)} hand] ${msg}`),
                    getCaptionText: () => fullCaption.slice(span.start, span.end),
                    getSelection: () => {
                        const s = bridge.getSelection();
                        if (!s) return { start: 0, end: 0 };
                        const relS = Math.max(0, Math.min(span.end - span.start, s.start - span.start));
                        const relE = Math.max(relS, Math.min(span.end - span.start, s.end - span.start));
                        return { start: relS, end: relE };
                    },
                    focusSelection: (s, e, opts) => bridge.focusSelection(span.start + s, span.start + e, opts),
                    deleteCurrentSelection: () => bridge.deleteCurrentSelection(),
                    applyCaptionText: (nextSlice, opts = {}) => {
                        const patched = fullCaption.slice(0, span.start) + nextSlice + fullCaption.slice(span.end);
                        const nextCaret = typeof opts.caret === 'number'
                            ? span.start + opts.caret
                            : span.start + nextSlice.length;
                        return bridge.applyCaptionText(patched, { ...opts, caret: nextCaret });
                    },
                    dictateText: spoken => bridge.dictateText(spoken),
                    undo: () => bridge.undo()
                };
                const sNav = handleWordNavigation(scopedCmd, scopedLower, scopedBridge);
                if (sNav.handled) return sNav.matched;
                const sEdit = handleInlineEdit(scopedCmd, scopedBridge);
                if (sEdit.handled) return sEdit.matched;
            }

            // D3. Word / segment cursor navigation & selection
            const navRes = handleWordNavigation(norm, lower, bridge);
            if (navRes.handled) return navRes.matched;

            // D4. Inline targeted text & segment edits
            const editRes = handleInlineEdit(norm, bridge);
            if (editRes.handled) return editRes.matched;

            // D5. Error handling & return workflow (native modal, one-shot, or two-step)
            if (new RegExp(`^${STRAY_LEAD}(?:native error|return clip|report clip error|mark clip error)$`).test(lower)) {
                bridge.annotator?.action('error');
                bridge.status('Opened native clip error action');
                return true;
            }
            const errTrigger = norm.match(new RegExp(`^${STRAY_LEAD}(?:mark\\s+)?error\\b(?:\\s+(.*))?$`, 'i'));
            if (errTrigger) {
                const remainder = (errTrigger[1] || '').trim();
                const direct = remainder ? VoiceErrorFlow.match(remainder) : null;
                if (direct) {
                    VoiceErrorFlow.execute(direct, bridge);
                } else {
                    bridge.setMode('AWAITING_ERROR');
                    bridge.status('Error type? (idle / out of frame / unclear / image quality / multiple / other)');
                }
                return true;
            }

            // D6. Dictation entry (standalone -> DICTATE mode; with trailing words -> immediate insert/append)
            const dictateMatch = norm.match(/^(?:dictate|start\s+typing|type|append|insert)(?:[\s,.:;!?]+(.*))?$/i);
            if (dictateMatch) {
                const inline = (dictateMatch[1] || '').trim();
                if (inline) {
                    bridge.dictateText(inline);
                } else {
                    bridge.setMode('DICTATE', { oneShot: false });
                    bridge.status('Dictation mode — speak to dictate');
                }
                return true;
            }

            // D7. Direct hand-action dictation shortcut: "Left hand holds ..." / "Right hand pulls out ..."
            const directHandAction = norm.match(/^(?:the\s+)?(left|right)\s+hand\s+(.+)$/i);
            if (directHandAction) {
                const handKind = directHandAction[1].toLowerCase();
                const actionBody = directHandAction[2].trim();
                const result = VoiceCaptionOps.addHandPrefix(bridge.getCaptionText(), handKind, actionBody);
                if (bridge.applyCaptionText(result.text, { caret: result.caret })) {
                    if (result.targetField) bridge.annotator?.updateField(result.targetField);
                    bridge.status(`Updated ${handKind} hand action`);
                    return true;
                }
            }

            // D8. Scene metadata
            const sceneMatch = norm.match(/^scene\s+(.+)$/i);
            if (sceneMatch) {
                bridge.setScene(sceneMatch[1].trim());
                bridge.status(`Scene: ${sceneMatch[1].trim()}`);
                return true;
            }

            // D9. Explicit playback speed ("speed 1.5", "speed half", "speed normal")
            const speedMatch = lower.match(new RegExp(`^${STRAY_LEAD}(?:playback\\s+)?speed\\s+(.+)$`));
            if (speedMatch) {
                const rate = VoiceCaptionOps.parseSpokenNumber(speedMatch[1]);
                if (rate !== null && SPEEDS.includes(rate)) {
                    bridge.annotator?.setRate(rate);
                    bridge.status(`Speed ${rate}×`);
                    return true;
                }
                bridge.status(`Available speeds: ${SPEEDS.join(', ')}`);
                return false;
            }

            // D10. Fullscreen (explicit exit vs toggle/enter)
            if (new RegExp(`^${STRAY_LEAD}exit\\s+full\\s*screen$`).test(lower)) {
                if (fullscreenWanted || document.fullscreenElement === bridge.annotator?.frame) {
                    bridge.annotator?.action('fullscreen');
                    bridge.status('Exited fullscreen');
                }
                return true;
            }
            if (new RegExp(`^${STRAY_LEAD}(?:toggle\\s+)?full\\s*screen$`).test(lower)) {
                bridge.annotator?.action('fullscreen');
                bridge.status('Toggled fullscreen');
                return true;
            }

            // D11. Explicit overlay panel show/hide/toggle
            if (/^(?:toggle|hide|show)\s+captions?$/.test(lower)) {
                const a = bridge.annotator;
                if (a) {
                    if (lower.startsWith('hide') && !a.captionVisible) return true;
                    if (lower.startsWith('show') && a.captionVisible) return true;
                    a.action('captions');
                    bridge.status(a.captionVisible ? 'Captions shown' : 'Captions hidden');
                }
                return true;
            }
            if (/^(?:toggle|hide|show)\s+(?:timeline\s+)?scale$/.test(lower)) {
                const a = bridge.annotator;
                if (a) {
                    if (lower.startsWith('hide') && !a.scaleVisible) return true;
                    if (lower.startsWith('show') && a.scaleVisible) return true;
                    a.action('scale');
                    bridge.status(a.scaleVisible ? 'Scale shown' : 'Scale hidden');
                }
                return true;
            }
            if (/^(?:(?:open|close|toggle)\s+)?suggestions$/.test(lower)) {
                const a = bridge.annotator;
                if (a) {
                    if (lower.startsWith('open') && a.typingExpanded) return true;
                    if (lower.startsWith('close') && !a.typingExpanded) return true;
                    a.action('suggestions');
                    bridge.status(a.typingExpanded ? 'Suggestions opened' : 'Suggestions closed');
                }
                return true;
            }
            if (/^(?:(?:open|close|toggle)\s+descriptions?|descriptions)$/.test(lower)) {
                const a = bridge.annotator;
                const panel = a?.ui.querySelector('#la-description-copy');
                if (a) {
                    const isOpen = Boolean(panel && !panel.hidden);
                    if (lower.startsWith('open') && isOpen) return true;
                    if (lower.startsWith('close') && !isOpen) return true;
                    a.action('descriptions');
                    bridge.status(isOpen ? 'Descriptions closed' : 'Descriptions opened');
                }
                return true;
            }

            // D12. Direct workflow, metadata, navigation & media controls
            const DIRECT = [
                [/^select\s+(?:on\s+)?(?:the\s+)?left\s+hand$/, () => bridge.annotator?.updateField('Left Hand'), 'Selected Left Hand'],
                [/^select\s+(?:on\s+)?(?:the\s+)?right\s+hand$/, () => bridge.annotator?.updateField('Right Hand'), 'Selected Right Hand'],
                [/^select\s+(?:on\s+)?(?:the\s+)?both\s+hands?$/, () => bridge.annotator?.updateField('Both Hands'), 'Selected Both Hands'],
                [/^(?:small|small\s+movement)$/, () => bridge.annotator?.updateField('Small'), 'Selected Small movement'],
                [/^(?:large|large\s+movement)$/, () => bridge.annotator?.updateField('Large'), 'Selected Large movement'],
                [/^(?:toggle\s+)?multiple\s+actions?$/, () => bridge.annotator?.updateField('multiple'), 'Toggled Multiple actions'],
                [/^(?:next\s+clip|next)$/, () => bridge.annotator?.action('next'), 'Next clip'],
                [/^(?:previous\s+clip|prev\s+clip|prev|back)$/, () => bridge.annotator?.action('previous'), 'Previous clip'],
                [/^(?:next\s+marked|next\s+flagged)$/, () => bridge.annotator?.action('next-flagged'), 'Next marked clip'],
                [/^(?:previous\s+marked|prev\s+marked|previous\s+flagged|prev\s+flagged)$/, () => bridge.annotator?.action('previous-flagged'), 'Previous marked clip'],
                [/^(?:confirm(?:ed)?(?:\s+clip)?|check\s+and\s+next|done\s+clip)$/, () => bridge.confirmCurrentClip(), null],
                [/^submit$/, () => bridge.submitOrConfirm(), null],
                [/^(?:submit\s+task|submit\s+batch|submit\s+labels)$/, () => bridge.submitTask(), null],
                [/^(?:cancel\s+(?:confirm|control)|unlock\s+clip|unlock)$/, () => bridge.annotator?.action('cancel-confirm'), 'Unlock requested'],
                [/^(?:save\s+draft|save)$/, () => bridge.annotator?.action('save'), 'Save draft'],
                [/^(?:play|pause|resume)$/, () => bridge.annotator?.action('play'), 'Play / pause'],
                [/^(?:replay|play\s+again)$/, () => bridge.annotator?.action('replay'), 'Replaying clip'],
                [/^(?:toggle\s+)?loop$/, () => bridge.annotator?.action('loop'), 'Toggled loop'],
                [/^(?:faster|speed\s+up)$/, () => bridge.annotator?.action('faster'), 'Faster'],
                [/^(?:slower|slow\s+down)$/, () => bridge.annotator?.action('slower'), 'Slower'],
                [/^(?:step\s+forward|forward)$/, () => bridge.annotator?.action('step'), 'Stepped forward'],
                [/^(?:step\s+back(?:ward)?|backward)$/, () => bridge.annotator?.action('backstep'), 'Stepped back']
            ];

            for (const [pattern, handler, label] of DIRECT) {
                if (pattern.test(lower)) {
                    handler();
                    if (label) bridge.status(label);
                    return true;
                }
            }

            // Hold-to-Speak fallback: if no command matched, but the user already has text
            // selected (via select command OR mouse), automatically enter DICTATE mode and
            // replace the selection with their spoken words.
            if (options.allowSelectionDictate) {
                const sel = bridge.getSelection?.();
                if (sel && sel.start !== sel.end) {
                    bridge.setMode('DICTATE', { oneShot: true });
                    bridge.dictateText(trimmed);
                    return true;
                }
            }

            if(VOICE_DEBUG)console.log('[LABOUR Voice][REJECTED COMMAND]',norm);
            bridge.status(`Unrecognized command: "${norm}"`);
            return false;
        }

        return { route };
    })();

    function localPrefGet(key, fallback = '') {
        try {
            if (typeof GM_getValue === 'function') {
                const value = GM_getValue(key, undefined);
                if (value !== undefined && value !== null) return String(value);
            }
        } catch {}
        const local = storage(key);
        return local !== null ? local : fallback;
    }

    function localPrefSet(key, value) {
        try {
            if (typeof GM_setValue === 'function') GM_setValue(key, String(value));
        } catch {}
        storage(key, String(value));
    }

    function localVoiceRequest(path, { method = 'GET', data = null, timeout = 1200 } = {}) {
        const url = `${VOICE_LOCAL_URL}${path}`;
        if (typeof GM_xmlhttpRequest === 'function') {
            return new Promise((resolve, reject) => {
                GM_xmlhttpRequest({
                    method,
                    url,
                    data,
                    timeout,
                    onload: resp => {
                        let parsed = null;
                        try { parsed = JSON.parse(resp.responseText || 'null'); } catch {}
                        if (resp.status >= 200 && resp.status < 300) resolve(parsed);
                        else reject(new Error(parsed?.detail || `HTTP ${resp.status}`));
                    },
                    onerror: () => reject(new Error('Local VoiceProcessor unreachable')),
                    ontimeout: () => reject(new Error('Local VoiceProcessor timed out'))
                });
            });
        }
        return fetch(url, { method, body: data, signal: AbortSignal.timeout(timeout) }).then(async resp => {
            const parsed = await resp.json().catch(() => null);
            if (!resp.ok) throw new Error(parsed?.detail || `HTTP ${resp.status}`);
            return parsed;
        });
    }

    async function localVoiceHealth({ timeout = 1000 } = {}) {
        try {
            const data = await localVoiceRequest('/health', { timeout });
            return data && data.status === 'ready' ? data : null;
        } catch {
            return null;
        }
    }

    async function localVoiceSpeakers() {
        try {
            const data = await localVoiceRequest('/speakers', { timeout: 2000 });
            return Array.isArray(data?.speakers) ? data.speakers : [];
        } catch {
            return [];
        }
    }

    function localVoiceEnroll(speakerId, wavBlob, { append = false } = {}) {
        const body = new FormData();
        body.set('speaker_id', speakerId);
        if (append) body.set('append', 'true');
        body.append('files', wavBlob, 'reference.wav');
        return localVoiceRequest('/speakers/enroll', { method: 'POST', data: body, timeout: 15000 });
    }

    class LocalPCMEncoder {
        constructor(inputRate) {
            if (!Number.isFinite(inputRate) || inputRate < 8000 || inputRate > 192000) {
                throw new Error('Unsupported microphone sample rate');
            }
            this.inputRate = inputRate;
            this.ratio = inputRate / 16000;
            this.samples = new Float32Array(16);
            this.position = 16;
            this.packet = new Int16Array(320);
            this.packetLength = 0;
        }

        feed(input) {
            const packets = [];
            const write = value => {
                const sample = Math.max(-1, Math.min(1, value));
                this.packet[this.packetLength++] = Math.round(sample * (sample < 0 ? 32768 : 32767));
                if (this.packetLength === 320) {
                    const data = new ArrayBuffer(640);
                    const view = new DataView(data);
                    for (let i = 0; i < 320; i++) view.setInt16(i * 2, this.packet[i], true);
                    packets.push(data);
                    this.packetLength = 0;
                }
            };
            if (this.inputRate === 16000) {
                for (let i = 0; i < input.length; i++) write(input[i]);
                return packets;
            }
            const samples = new Float32Array(this.samples.length + input.length);
            samples.set(this.samples);
            samples.set(input, this.samples.length);
            const cutoff = 0.45 * Math.min(1, 16000 / this.inputRate);
            while (this.position + 16 < samples.length) {
                let output = 0;
                let sum = 0;
                const middle = Math.floor(this.position);
                for (let i = middle - 15; i <= middle + 16; i++) {
                    const distance = i - this.position;
                    const x = 2 * cutoff * distance;
                    const sinc = Math.abs(x) < 1e-9 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
                    const weight = 2 * cutoff * sinc * (0.5 + 0.5 * Math.cos((Math.PI * distance) / 16));
                    output += samples[i] * weight;
                    sum += weight;
                }
                write(output / sum);
                this.position += this.ratio;
            }
            const consumed = Math.max(0, Math.floor(this.position) - 16);
            this.samples = samples.slice(consumed);
            this.position -= consumed;
            return packets;
        }

        flush() {
            const packets = this.inputRate === 16000 ? [] : this.feed(new Float32Array(17));
            if (this.packetLength) {
                const data = new ArrayBuffer(640);
                const view = new DataView(data);
                for (let i = 0; i < this.packetLength; i++) view.setInt16(i * 2, this.packet[i], true);
                packets.push(data);
                this.packetLength = 0;
            }
            return packets;
        }
    }

    function buildLocalWavBlob(packets) {
        const size = packets.reduce((sum, packet) => sum + packet.byteLength, 0);
        const buffer = new ArrayBuffer(44 + size);
        const view = new DataView(buffer);
        const text = (offset, value) => {
            for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
        };
        text(0, 'RIFF'); view.setUint32(4, size + 36, true); text(8, 'WAVE'); text(12, 'fmt ');
        view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
        view.setUint32(24, 16000, true); view.setUint32(28, 32000, true);
        view.setUint16(32, 2, true); view.setUint16(34, 16, true); text(36, 'data'); view.setUint32(40, size, true);
        const bytes = new Uint8Array(buffer);
        let offset = 44;
        for (const packet of packets) {
            bytes.set(new Uint8Array(packet), offset);
            offset += packet.byteLength;
        }
        return new Blob([buffer], { type: 'audio/wav' });
    }

    const LOCAL_WORKLET_SOURCE = `
        const Encoder = ${LocalPCMEncoder.toString()};
        class LabourLocalPcm extends AudioWorkletProcessor {
            constructor() {
                super();
                this.encoder = new Encoder(sampleRate);
                this.active = true;
                this.port.onmessage = ({ data }) => {
                    if (data.type === 'stop' && this.active) {
                        this.active = false;
                        for (const pcm of this.encoder.flush()) this.port.postMessage({ type: 'frame', pcm, rms: 0 }, [pcm]);
                        this.port.postMessage({ type: 'stopped' });
                    }
                };
            }
            process(inputs) {
                if (!this.active) return false;
                const input = inputs[0]?.[0];
                if (!input?.length) return true;
                let energy = 0;
                for (let i = 0; i < input.length; i++) energy += input[i] * input[i];
                const rms = Math.sqrt(energy / input.length);
                for (const pcm of this.encoder.feed(input)) this.port.postMessage({ type: 'frame', pcm, rms }, [pcm]);
                return true;
            }
        }
        registerProcessor('labour-local-pcm', LabourLocalPcm);
    `;

    async function openLocalPcmCapture({ onPacket, onLevel }) {
        if (!navigator.mediaDevices?.getUserMedia) throw new Error('Microphone capture unavailable');
        let sink = { onPacket: onPacket || (() => {}), onLevel: onLevel || (() => {}) };
        const media = await navigator.mediaDevices.getUserMedia({
            audio: { channelCount: 1, echoCancellation: true, noiseSuppression: false, autoGainControl: false }
        });
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        let ctx = null;
        let source = null;
        let node = null;
        let gain = null;
        let blobUrl = null;
        try {
            try { ctx = new AudioCtx({ sampleRate: 16000 }); } catch { ctx = new AudioCtx(); }
            if (ctx.state === 'suspended') await ctx.resume();
            VoiceTrace.emit('LOCAL_CAPTURE', () => {
                const track = media.getAudioTracks()[0];
                const settings = track?.getSettings?.() || {};
                return { microphone: track?.label, audio_context_rate: ctx.sampleRate, output_sample_rate: 16000,
                    ...Object.fromEntries(['sampleRate', 'channelCount', 'echoCancellation',
                        'noiseSuppression', 'autoGainControl'].map(key => [key, settings[key]])) };
            });
            source = ctx.createMediaStreamSource(media);
            gain = ctx.createGain();
            gain.gain.value = 0;
            let stopWorklet = null;
            if (ctx.audioWorklet) {
                try {
                    blobUrl = URL.createObjectURL(new Blob([LOCAL_WORKLET_SOURCE], { type: 'application/javascript' }));
                    await ctx.audioWorklet.addModule(blobUrl);
                    URL.revokeObjectURL(blobUrl);
                    blobUrl = null;
                    node = new AudioWorkletNode(ctx, 'labour-local-pcm', {
                        channelCount: 1, channelCountMode: 'explicit', numberOfInputs: 1,
                        numberOfOutputs: 1, outputChannelCount: [1]
                    });
                    let resolved;
                    const done = new Promise(resolve => { resolved = resolve; });
                    node.port.onmessage = ({ data }) => {
                        if (data.type === 'frame') { sink.onLevel(data.rms); sink.onPacket(data.pcm); }
                        if (data.type === 'stopped') resolved();
                    };
                    stopWorklet = async () => {
                        node.port.postMessage({ type: 'stop' });
                        let timer;
                        await Promise.race([done, new Promise(resolve => { timer = setTimeout(resolve, 400); })]);
                        clearTimeout(timer);
                        node.port.onmessage = null;
                    };
                } catch {
                    if (blobUrl) { URL.revokeObjectURL(blobUrl); blobUrl = null; }
                    node = null;
                }
            }
            if (!node) {
                const encoder = new LocalPCMEncoder(ctx.sampleRate);
                node = ctx.createScriptProcessor(1024, 1, 1);
                node.onaudioprocess = event => {
                    const input = event.inputBuffer.getChannelData(0);
                    let energy = 0;
                    for (let i = 0; i < input.length; i++) energy += input[i] * input[i];
                    sink.onLevel(Math.sqrt(energy / Math.max(1, input.length)));
                    for (const pcm of encoder.feed(input)) sink.onPacket(pcm);
                };
                stopWorklet = async () => {
                    node.onaudioprocess = null;
                    for (const pcm of encoder.flush()) sink.onPacket(pcm);
                };
            }
            source.connect(node);
            node.connect(gain);
            gain.connect(ctx.destination);
            let stopped = false;
            return {
                setSink(next) {
                    if (stopped) return;
                    sink = {
                        onPacket: next?.onPacket || (() => {}),
                        onLevel: next?.onLevel || (() => {})
                    };
                },
                async stop() {
                    if (stopped) return;
                    stopped = true;
                    const prevLevel = sink.onLevel;
                    sink = { onPacket: () => {}, onLevel: () => {} };
                    try { await stopWorklet?.(); } catch {}
                    try { source.disconnect(); node.disconnect(); gain.disconnect(); } catch {}
                    for (const track of media.getTracks()) track.stop();
                    if (ctx && ctx.state !== 'closed') {
                        try { await ctx.close(); } catch {}
                    }
                    prevLevel(0);
                }
            };
        } catch (error) {
            if (blobUrl) URL.revokeObjectURL(blobUrl);
            for (const track of media.getTracks()) track.stop();
            if (ctx && ctx.state !== 'closed') { try { await ctx.close(); } catch {} }
            throw error;
        }
    }

    class VoiceVolumeGuard {
        constructor({ onLevel, onTooLoud } = {}) {
            this.onLevel = onLevel || (() => {});
            this.onTooLoud = onTooLoud || (() => {});
            this.maxDb = this._loadMaxDb();
            this.stream = null;
            this.externalOnly = false;
            this.ctx = null;
            this.sourceNode = null;
            this.analyser = null;
            this.buffer = null;
            this.sampleTimer = null;
            this.idleReleaseTimer = null;
            this.openingPromise = null;
            this.measuring = false;
            this.unavailable = false;
            this.currentDb = -60;
            this.smoothedDb = -60;
            this.utterancePeakDb = -60;
            this.overSince = null;
            this.quietSince = null;
            this.continuousMode = false;
            this.tripped = false;
            this.trippedPeakDb = -60;
            this.lastLoudAt = 0;
        }

        _loadMaxDb() {
            if (VOICE_DB_LOCKED) return VOICE_MAX_DB_DEFAULT;
            const saved = storage(VOICE_DB_STORAGE_KEY);
            if (saved === 'off') return null;
            if (saved !== null && saved !== '') {
                const n = Number(saved);
                if (Number.isFinite(n) && n >= -50 && n <= -2) return n;
            }
            return VOICE_MAX_DB_DEFAULT;
        }

        get enabled() {
            return this.maxDb !== null;
        }

        get locked() {
            return VOICE_DB_LOCKED;
        }

        setMaxDb(db) {
            if (VOICE_DB_LOCKED) return false;
            this.maxDb = db === null ? null : Math.max(-50, Math.min(-2, Math.round(db)));
            storage(VOICE_DB_STORAGE_KEY, this.maxDb === null ? 'off' : String(this.maxDb));
            if (this.maxDb === null) this.stopMeasuring({ releaseNow: true });
            return true;
        }

        cyclePreset() {
            if (VOICE_DB_LOCKED) return false;
            const idx = VOICE_DB_PRESETS.findIndex(p => p.db === this.maxDb);
            const next = VOICE_DB_PRESETS[(idx + 1) % VOICE_DB_PRESETS.length];
            this.setMaxDb(next.db);
            return next;
        }

        async _ensureStream() {
            if (!this.enabled || this.unavailable) return false;
            if (this.stream && this.analyser && this.ctx && this.ctx.state !== 'closed') {
                if (this.ctx.state === 'suspended') {
                    try { await this.ctx.resume(); } catch {}
                }
                return true;
            }
            if (this.openingPromise) return this.openingPromise;

            this.openingPromise = (async () => {
                if (!navigator.mediaDevices?.getUserMedia) {
                    this.unavailable = true;
                    return false;
                }
                let stream = null;
                try {
                    // Disable AGC so loud voices actually register higher dBFS instead of being leveled down.
                    stream = await navigator.mediaDevices.getUserMedia({
                        audio: { autoGainControl: false, noiseSuppression: false, echoCancellation: false }
                    });
                } catch {
                    try {
                        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
                    } catch {
                        this.unavailable = true;
                        return false;
                    }
                }
                const AudioCtx = window.AudioContext || window.webkitAudioContext;
                if (!AudioCtx) {
                    stream.getTracks().forEach(t => t.stop());
                    this.unavailable = true;
                    return false;
                }
                const ctx = new AudioCtx();
                const sourceNode = ctx.createMediaStreamSource(stream);
                const analyser = ctx.createAnalyser();
                analyser.fftSize = 1024;
                analyser.smoothingTimeConstant = 0.25;
                sourceNode.connect(analyser);
                this.stream = stream;
                this.ctx = ctx;
                this.sourceNode = sourceNode;
                this.analyser = analyser;
                this.buffer = new Float32Array(analyser.fftSize);
                return true;
            })().finally(() => {
                this.openingPromise = null;
            });

            return this.openingPromise;
        }

        beginUtterance({ continuous = false, external = false } = {}) {
            this.continuousMode = Boolean(continuous);
            this.externalOnly = Boolean(external);
            this.utterancePeakDb = -60;
            this.overSince = null;
            this.quietSince = null;
            this.tripped = false;
            this.trippedPeakDb = -60;
            if (this.externalOnly || !this.enabled || this.unavailable) return;
            clearTimeout(this.idleReleaseTimer);
            this.idleReleaseTimer = null;
            this.measuring = true;
            this._ensureStream().then(ok => {
                if (!ok || !this.measuring) return;
                this._startSampling();
            });
        }

        pushExternalLevel(rms) {
            if (!this.externalOnly) return;
            const rawDb = rms > 1e-6 ? Math.max(-60, Math.min(0, 20 * Math.log10(rms))) : -60;
            this.currentDb = rawDb;
            this.smoothedDb = this.smoothedDb * 0.5 + rawDb * 0.5;
            if (rawDb > this.utterancePeakDb) this.utterancePeakDb = rawDb;
            const now = performance.now();
            if (this.enabled && rawDb > this.maxDb) {
                this.quietSince = null;
                if (this.overSince === null) this.overSince = now;
                if (now - this.overSince >= VOICE_DB_SUSTAIN_MS) {
                    this.lastLoudAt = Date.now();
                    if (rawDb > this.trippedPeakDb) this.trippedPeakDb = rawDb;
                    if (!this.tripped) {
                        this.tripped = true;
                        this.onTooLoud(Math.round(this.trippedPeakDb), this.maxDb);
                    }
                }
            } else if (this.enabled && rawDb <= this.maxDb - 1.5) {
                this.overSince = null;
                if (this.continuousMode && this.tripped) {
                    if (this.quietSince === null) this.quietSince = now;
                    if (now - this.quietSince >= 450) {
                        this.tripped = false;
                        this.trippedPeakDb = -60;
                        this.quietSince = null;
                    }
                }
            }
            this.onLevel(this.smoothedDb, this.maxDb, this.tripped);
        }

        _startSampling() {
            if (this.sampleTimer !== null) return;
            this.sampleTimer = setInterval(() => this._sample(), 40);
        }

        _sample() {
            if (!this.measuring || !this.analyser || !this.buffer) return;
            this.analyser.getFloatTimeDomainData(this.buffer);
            let sumSq = 0;
            for (let i = 0; i < this.buffer.length; i++) {
                const v = this.buffer[i];
                sumSq += v * v;
            }
            const rms = Math.sqrt(sumSq / this.buffer.length);
            const rawDb = rms > 1e-6 ? Math.max(-60, Math.min(0, 20 * Math.log10(rms))) : -60;
            this.currentDb = rawDb;
            this.smoothedDb = this.smoothedDb * 0.5 + rawDb * 0.5;
            if (rawDb > this.utterancePeakDb) this.utterancePeakDb = rawDb;

            const now = performance.now();
            if (this.enabled && rawDb > this.maxDb) {
                this.quietSince = null;
                if (this.overSince === null) this.overSince = now;
                if (now - this.overSince >= VOICE_DB_SUSTAIN_MS) {
                    this.lastLoudAt = Date.now();
                    if (rawDb > this.trippedPeakDb) this.trippedPeakDb = rawDb;
                    if (!this.tripped) {
                        this.tripped = true;
                        this.onTooLoud(Math.round(this.trippedPeakDb), this.maxDb);
                    }
                }
            } else if (this.enabled && rawDb <= this.maxDb - 1.5) {
                this.overSince = null;
                if (this.continuousMode && this.tripped) {
                    if (this.quietSince === null) this.quietSince = now;
                    if (now - this.quietSince >= 450) {
                        this.tripped = false;
                        this.trippedPeakDb = -60;
                        this.quietSince = null;
                    }
                }
            }

            this.onLevel(this.smoothedDb, this.maxDb, this.tripped);
        }

        stopMeasuring({ releaseNow = false } = {}) {
            this.measuring = false;
            if (this.sampleTimer !== null) {
                clearInterval(this.sampleTimer);
                this.sampleTimer = null;
            }
            this.currentDb = -60;
            this.smoothedDb = -60;
            this.overSince = null;
            this.onLevel(-60, this.maxDb, false);
            clearTimeout(this.idleReleaseTimer);
            if (releaseNow) {
                this.release();
            } else if (this.stream) {
                // Keep the meter stream warm for 60s across rapid PTT holds to prevent OS mic lock races.
                this.idleReleaseTimer = setTimeout(() => {
                    if (!this.measuring) this.release();
                }, 60000);
            }
        }

        release() {
            clearTimeout(this.idleReleaseTimer);
            this.idleReleaseTimer = null;
            if (this.sampleTimer !== null) {
                clearInterval(this.sampleTimer);
                this.sampleTimer = null;
            }
            this.measuring = false;
            try { this.sourceNode?.disconnect(); } catch {}
            try { this.stream?.getTracks().forEach(t => t.stop()); } catch {}
            try { this.ctx?.close(); } catch {}
            this.sourceNode = null;
            this.analyser = null;
            this.stream = null;
            this.ctx = null;
            this.buffer = null;
        }
    }

    class VoiceController {
        constructor() {
            this.annotator = null;
            this.listenType = 'off';
            this.mode = 'COMMAND';
            this.pttHeld = false;
            this.pttFlushing = false;
            this.pttBorrowedContinuous = false;
            this.pttDirectInsert = false;
            this.pttDidDictate = false;
            this.pttSource = null;
            this.pttReleaseSpec = null;
            this.pttTailTimer = null;
            this.autoWanted = session(VOICE_AUTO_SESSION_KEY) === 'true';
            this.detachTimer = null;
            this.autoDictateIdleTimer = null;
            this.autoUtteranceLoud = false;
            this.autoLoudPeakDb = -60;
            this.dictateOneShot = false;
            this.micLive = false;
            this.lastStatus = '';
            this.undoStacks = new Map();
            this.voiceLearningEpoch = 0;
            this.voiceLearningIntent = null;
            this.personalStore = new VoicePersonalMemory.Store();
            this.personalLearner = new VoicePersonalMemory.Learner(this.personalStore, { valid: scope => this.isLearningScopeCurrent(scope) });
            this.voiceSelection = null;
            this.tooLoudFlashTimer = null;
            this.tooLoudActive = false;
            this.backendMode = 'checking';
            this.backendError = '';
            this.localHealthCheckedAt = 0;
            this.localServerInfo = null;
            const initialUser = localPrefGet(VOICE_LOCAL_USER_KEY, '').trim() ||
                String(storedName() || '').trim().replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 64);
            this.localUser = /^[A-Za-z0-9_-]{1,64}$/.test(initialUser) ? initialUser : '';
            this.localFilter = localPrefGet(VOICE_LOCAL_FILTER_KEY, 'true') !== 'false';
            this.localEnrolled = [];
            this.localEnrolling = false;
            this.localEnrollMsg = '';
            this.localWs = null;
            this.localCapture = null;
            this.warmCapture = null;
            this.warmIdleTimer = null;
            this.warmRing = [];
            this.localReady = false;
            this.localSessionEpoch = 0;
            this.localContextId = 0;
            this.localUtteranceActive = false;
            this.localSendingAudio = false;
            this.localFlushTimer = null;
            this.localFlushContextId = null;
            this.localLastSimilarity = null;
            this.volumeGuard = new VoiceVolumeGuard({
                onLevel: (db, maxDb, tripped) => this._updateMeterUI(db, maxDb, tripped),
                onTooLoud: (peakDb, maxDb) => this._handleTooLoud(peakDb, maxDb)
            });
        }

        get supported() {
            return Boolean(navigator.mediaDevices?.getUserMedia);
        }

        get active() {
            return this.listenType !== 'off';
        }

        get usingLocalStream() {
            return Boolean(this.localWs || this.localCapture);
        }

        activeLocalSpeakerId() {
            if (!this.localFilter || !this.localUser) return null;
            return this.localEnrolled.includes(this.localUser) ? this.localUser : null;
        }

        async probeLocalBackend({ force = false, timeout = 900 } = {}) {
            if (!force && this.localHealthCheckedAt && Date.now() - this.localHealthCheckedAt < 4000) {
                return this.backendMode === 'local';
            }
            const health = await localVoiceHealth({ timeout });
            this.localHealthCheckedAt = Date.now();
            this.localServerInfo = health;
            this.backendError = !health ? 'Local VoiceProcessor is offline. Start it on 127.0.0.1:8001.'
                : health.voice_protocol_version !== VOICE_LOCAL_PROTOCOL_VERSION || health.voice_context_version !== 1
                    ? 'Restart VoiceProcessor to load the updated voice protocol.'
                    : typeof health.volume_gate_enabled !== 'boolean' || health.stt_core_hotwords !== true
                        ? 'Restart VoiceProcessor to load the volume guard and built-in vocabulary.'
                    : health.auth_required ? 'This userscript requires the local username-only server configuration.' : '';
            this.backendMode = this.backendError ? 'offline' : 'local';
            this.localEnrolled = this.backendMode === 'local' ? await localVoiceSpeakers() : [];
            this.renderUI();
            if (this.annotator?.ui?.dataset.panel === 'voice-help') this.annotator.refreshLocalVoicePanel?.();
            return this.backendMode === 'local';
        }

        setLocalUser(name) {
            const cleaned = String(name || '').trim();
            if (cleaned && !/^[A-Za-z0-9_-]{1,64}$/.test(cleaned)) {
                throw new Error('Username must be 1–64 letters, numbers, underscores or hyphens.');
            }
            const changed = cleaned !== this.localUser;
            this.localUser = cleaned;
            localPrefSet(VOICE_LOCAL_USER_KEY, cleaned);
            if (changed) this._restartForVoiceSettings();
            this.renderUI();
            this.annotator?.refreshLocalVoicePanel?.();
        }

        _restartForVoiceSettings() {
            if (!this.active) return;
            const resume = this.listenType === 'continuous' && this.autoWanted;
            const closing = this.stop({ clearAutoPreference: false, silent: true });
            const epoch = this.localSessionEpoch;
            void closing.then(() => {
                if (epoch !== this.localSessionEpoch) return;
                if (resume && this.annotator && !document.hidden) void this.startContinuous();
                else this.status('Voice settings updated. Start listening to use them.', { toast: false });
            });
        }

        setLocalFilter(enabled) {
            const changed = this.localFilter !== Boolean(enabled);
            this.localFilter = Boolean(enabled);
            localPrefSet(VOICE_LOCAL_FILTER_KEY, String(this.localFilter));
            if (changed) this._restartForVoiceSettings();
            this.renderUI();
            this.annotator?.refreshLocalVoicePanel?.();
        }

        async enrollLocalVoice(nameInput = null, { append = false } = {}) {
            if (this.localEnrolling) return;
            const speakerId = String(nameInput ?? this.localUser).trim();
            if (!/^[A-Za-z0-9_-]{1,64}$/.test(speakerId)) {
                throw new Error('Enter a username (letters, numbers, _ or -) before enrolling.');
            }
            this.setLocalUser(speakerId);
            const ok = await this.probeLocalBackend({ force: true, timeout: 1500 });
            if (!ok) throw new Error('Start VoiceProcessor on 127.0.0.1:8001 first.');
            if (this.active) this.stop({ clearAutoPreference: false, silent: true });
            this.localEnrolling = true;
            this.localEnrollMsg = 'Opening mic… Say: "Next clip. Select left hand. Change right hand object from comb to brush. Save draft."';
            this.annotator?.refreshLocalVoicePanel?.();
            const packets = [];
            let capture = null;
            try {
                this.volumeGuard.beginUtterance({ continuous: false, external: true });
                capture = await openLocalPcmCapture({
                    onPacket: pkt => { if (packets.length < 300) packets.push(pkt); },
                    onLevel: rms => this.volumeGuard.pushExternalLevel(rms)
                });
                for (let sec = 5; sec >= 1; sec--) {
                    this.localEnrollMsg = `Recording "${speakerId}" (${sec}s)… Say commands naturally (e.g. Next clip, Select left hand, Save draft)`;
                    this.annotator?.refreshLocalVoicePanel?.();
                    await new Promise(resolve => setTimeout(resolve, 1000));
                }
                await capture.stop();
                capture = null;
                this.localEnrollMsg = 'Saving voice model…';
                this.annotator?.refreshLocalVoicePanel?.();
                const wav = buildLocalWavBlob(packets);
                const result = await localVoiceEnroll(speakerId, wav, { append });
                this.localEnrolled = await localVoiceSpeakers();
                this.setLocalFilter(true);
                this.localEnrollMsg = `${append ? 'Added sample to' : 'Enrolled'} "${speakerId}" (${(result.speech_ms / 1000).toFixed(1)}s speech, ${result.prototypes || 1} voiceprints).`;
                this.status(`Voice enrolled for ${speakerId}`);
                return result;
            } catch (err) {
                this.localEnrollMsg = err.message || 'Enrollment failed';
                throw err;
            } finally {
                if (capture) { try { await capture.stop(); } catch {} }
                this.volumeGuard.stopMeasuring({ releaseNow: true });
                this.localEnrolling = false;
                this.renderUI();
                this.annotator?.refreshLocalVoicePanel?.();
            }
        }

        _localWsMode() {
            if (this.mode === 'DICTATE' || (this.listenType === 'ptt' && this.pttDirectInsert)) return 'dictation';
            return 'command';
        }

        _syncLocalMode() {
            if (this.localWs?.readyState === WebSocket.OPEN && this.localReady) {
                try {
                    this.localWs.send(JSON.stringify({ type: 'mode', mode: this._localWsMode(),
                        context_id: this.localContextId, endpointing: this.listenType === 'ptt' ? 'manual' : 'auto',
                        vocabulary: this._localVocabulary() }));
                } catch (error) { this._failLocalStream(error.message || 'Local connection failed.'); }
            }
        }

        _localVocabulary() {
            const stop = new Set('the a an and or to of in on into onto with from is are was were it its this that left right both hand hands'.split(' '));
            const words = (text, limit) => [...new Set((String(text || '').toLowerCase().match(/\b[a-z][a-z'-]{2,23}\b/g) || [])
                .filter(word => !stop.has(word)))].slice(0, limit);
            const a = this.annotator;
            const active = words(this.getCaptionText() || a?.captionVocabulary?.get(a.active) || '', 24);
            const video = words((a?.clips || []).filter(clip => !clip.error && clip.number !== a.active)
                .map(clip => a.captionVocabulary?.get(clip.number) || '').join(' '), 12);
            this.personalLearner?.flush(false);
            const personal = words((this.personalStore?.snapshot?.(this.learningProfile()) || [])
                .filter(record => record.to && record.hits?.length >= 2 && !record.misses)
                .map(record => record.to).join(' '), 8);
            return { active, video, personal };
        }

        _failLocalStream(message, { toast = true } = {}) {
            void this.stop({ clearAutoPreference: false, silent: true });
            this.status(message, { toast });
        }

        async _releaseWarmCapture() {
            clearTimeout(this.warmIdleTimer);
            this.warmIdleTimer = null;
            this.warmRing = [];
            const warm = this.warmCapture;
            this.warmCapture = null;
            if (warm) { try { await warm.stop(); } catch {} }
        }

        async _closeLocalStream({ keepWarm = false } = {}) {
            clearTimeout(this.localFlushTimer);
            this.localFlushTimer = null;
            this.localFlushContextId = null;
            const capture = this.localCapture;
            const ws = this.localWs;
            this.localCapture = null;
            this.localWs = null;
            this.localReady = false;
            this.localSendingAudio = false;
            this.localUtteranceActive = false;
            if (ws) {
                // Detach the old socket before awaiting microphone shutdown.
                ws.onmessage = null;
                try {
                    if (ws.readyState === WebSocket.CONNECTING) {
                        ws.onopen = () => { try { ws.close(); } catch {} };
                    } else if (ws.readyState === WebSocket.OPEN) ws.close();
                } catch {}
            }
            if (capture) {
                if (keepWarm && !this.warmCapture) {
                    this.warmRing = [];
                    capture.setSink({
                        onLevel: () => {},
                        onPacket: pkt => {
                            this.warmRing.push(pkt);
                            if (this.warmRing.length > 10) this.warmRing.shift();
                        }
                    });
                    this.warmCapture = capture;
                    clearTimeout(this.warmIdleTimer);
                    this.warmIdleTimer = setTimeout(() => { void this._releaseWarmCapture(); }, 60000);
                } else { try { await capture.stop(); } catch {} }
            }
            if (!keepWarm) await this._releaseWarmCapture();
        }

        async _openLocalStream({ continuous = true, directInsert = false } = {}) {
            const speakerId = this.activeLocalSpeakerId();
            if (this.localFilter && !speakerId) throw new Error('Enroll the selected user first, or turn off the voice filter.');
            const epoch = ++this.localSessionEpoch;
            const reusedWarm = this.warmCapture;
            const warmPkts = reusedWarm ? this.warmRing.splice(0, this.warmRing.length) : [];
            if (reusedWarm) {
                this.warmCapture = null;
                clearTimeout(this.warmIdleTimer);
                this.warmIdleTimer = null;
            }
            await this._closeLocalStream();
            if (!this.active || epoch !== this.localSessionEpoch) {
                if (reusedWarm) { try { await reusedWarm.stop(); } catch {} }
                return false;
            }
            const wsMode = this._localWsMode();
            const contextId = this.localContextId;
            this.localSendingAudio = true;
            const ws = new WebSocket(VOICE_LOCAL_WS_URL);
            this.localWs = ws;
            this.localReady = false;
            let openedReady = false;
            const prePackets = warmPkts.slice(-10);
            const sinkHandlers = {
                onLevel: rms => {
                    if (epoch === this.localSessionEpoch) this.volumeGuard.pushExternalLevel(rms);
                },
                onPacket: pkt => {
                    if (epoch !== this.localSessionEpoch) return;
                    if (openedReady && ws.readyState === WebSocket.OPEN) {
                        if (!this.localSendingAudio) return; // Capture ended at the PTT flush boundary.
                        if (ws.bufferedAmount + pkt.byteLength > 64000) {
                            this._failLocalStream('Audio connection cannot keep up. Listening stopped; please retry.');
                            return;
                        }
                        ws.send(pkt);
                    } else if (prePackets.length < 100) {
                        prePackets.push(pkt);
                    } else {
                        this._failLocalStream('Microphone startup buffer is full. Listening stopped; please retry.');
                    }
                }
            };
            try {
                // Reuse warm mic capture across rapid PTT holds (0 ms wake + 200 ms pre-roll) or open fresh.
                this.volumeGuard.beginUtterance({ continuous, external: true });
                let capturePromise;
                if (reusedWarm) {
                    reusedWarm.setSink(sinkHandlers);
                    this.localCapture = reusedWarm;
                    capturePromise = Promise.resolve(reusedWarm);
                } else {
                    capturePromise = openLocalPcmCapture(sinkHandlers);
                }
                capturePromise = capturePromise.then(async capture => {
                    if (!this.active || epoch !== this.localSessionEpoch || this.localWs !== ws) {
                        await capture.stop();
                        throw Object.assign(new Error('Local stream superseded'), { superseded: true });
                    }
                    this.localCapture = capture;
                    return capture;
                });
                const wsReadyPromise = new Promise((resolve, reject) => {
                    const timer = setTimeout(() => reject(new Error('Local WebSocket handshake timed out')), 2000);
                    ws.onopen = () => {
                        if (epoch !== this.localSessionEpoch || this.localWs !== ws) {
                            clearTimeout(timer);
                            try { ws.close(); } catch {}
                            reject(Object.assign(new Error('Local stream superseded'), { superseded: true }));
                            return;
                        }
                        ws.send(JSON.stringify({
                            speaker_id: speakerId,
                            sample_rate: 16000,
                            channels: 1,
                            mode: wsMode,
                            context_id: contextId,
                            vocabulary: this._localVocabulary(),
                            endpointing: this.listenType === 'ptt' ? 'manual' : 'auto'
                        }));
                    };
                    ws.onerror = () => {
                        clearTimeout(timer);
                        reject(Object.assign(
                            new Error('Local VoiceProcessor WebSocket failed'),
                            { superseded: epoch !== this.localSessionEpoch }
                        ));
                    };
                    ws.onclose = ev => {
                        clearTimeout(timer);
                        if (!openedReady) {
                            reject(Object.assign(
                                new Error(`Local stream closed (${ev.code})`),
                                { superseded: epoch !== this.localSessionEpoch }
                            ));
                        } else if (this.localWs === ws) {
                            this.localReady = false;
                            if (this.active && epoch === this.localSessionEpoch) {
                                this._failLocalStream('Local voice connection closed (' + ev.code + '). Start listening to reconnect.');
                            }
                        }
                    };
                    ws.onmessage = ({ data }) => {
                        if (this.localWs !== ws || epoch !== this.localSessionEpoch) return;
                        let ev = null;
                        try { ev = JSON.parse(data); } catch { return; }
                        if (ev.type === 'ping') {
                            if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'pong' }));
                            return;
                        }
                        if (ev.type === 'ready') {
                            if (ev.voice_protocol_version !== VOICE_LOCAL_PROTOCOL_VERSION) {
                                clearTimeout(timer);
                                reject(new Error('Restart VoiceProcessor to load the updated voice protocol.'));
                                return;
                            }
                            openedReady = true;
                            this.localReady = true;
                            clearTimeout(timer);
                            while (prePackets.length && ws.readyState === WebSocket.OPEN) {
                                ws.send(prePackets.shift());
                            }
                            resolve();
                            return;
                        }
                        this._handleLocalEvent(ev, epoch);
                    };
                });
                const [capture] = await Promise.all([capturePromise, wsReadyPromise]);
                if (!this.active || epoch !== this.localSessionEpoch || this.localWs !== ws) {
                    if (this.localWs === ws) await this._closeLocalStream();
                    else await capture.stop();
                    return false;
                }
                this.localCapture = capture;
                this.micLive = true;
                const filterNote = speakerId ? `${speakerId}` : (this.localUser ? `${this.localUser} (not enrolled)` : 'unfiltered');
                this.lastStatus = this.listenType === 'ptt'
                    ? (directInsert ? 'Speak text to insert now…' : `Speak now (${filterNote})…`)
                    : `Local listening (${filterNote})`;
                if (tutorialManager.active) tutorialManager.onMicStateChange();
                this.renderUI();
                if (this.listenType === 'ptt' && !this.pttHeld && this.pttFlushing && this.pttTailTimer === null) {
                    this._flushLocalPttNow();
                }
                return true;
            } catch (err) {
                if (this.localWs === ws) await this._closeLocalStream();
                throw err;
            }
        }

        _flushLocalPttNow() {
            if (!this.localReady || !this.localCapture || this.localWs?.readyState !== WebSocket.OPEN) return;
            if (this.localFlushContextId != null) return;
            this.localSendingAudio = false;
            this.localFlushContextId = this.localContextId;
            try { this.localWs.send(JSON.stringify({ type: 'flush' })); }
            catch (error) { this._failLocalStream(error.message || 'Could not finish voice request.'); return; }
            clearTimeout(this.localFlushTimer);
            // Slow recognition is still in flight. Only an acknowledgement, cancellation or connection failure ends it.
            this.localFlushTimer = setTimeout(() => {
                if (this.pttFlushing) this.status('Still processing speech… wait or press Stop to cancel.', { toast: false });
            }, 4500);
        }

        _finishLocalPttCleanup() {
            clearTimeout(this.localFlushTimer);
            this.localFlushTimer = null;
            this.localFlushContextId = null;
            const keepBorrowed = this.pttBorrowedContinuous && this.autoWanted && this.localWs?.readyState === WebSocket.OPEN;
            this.pttBorrowedContinuous = false;
            this.pttDirectInsert = false;
            this.pttFlushing = false;
            this.localUtteranceActive = false;
            if (keepBorrowed) {
                this.listenType = 'continuous';
                this.localContextId++;
                this._syncLocalMode();
                this.localSendingAudio = true;
                this.micLive = true;
                this._resetAutoDictateIdle();
                this.renderUI();
                return;
            }
            this.micLive = false;
            this.listenType = 'off';
            this.volumeGuard.stopMeasuring({ releaseNow: true });
            const epoch = this.localSessionEpoch;
            void this._closeLocalStream({ keepWarm: !this.autoWanted }).then(() => {
                if (epoch === this.localSessionEpoch && this.autoWanted && this.annotator && !document.hidden) {
                    void this.startContinuous({ silent: true });
                }
            });
            this.renderUI();
        }

        _handleLocalEvent(event, epoch) {
            if (epoch !== this.localSessionEpoch) return;
            if (event.type === 'error') {
                this._failLocalStream(event.message || 'Local voice error.');
                return;
            }
            if (event.type === 'flushed') {
                if (this.pttFlushing && event.context_id === this.localFlushContextId) this._finishLocalPttCleanup();
                return;
            }
            if (event.context_id !== this.localContextId) {
                VoiceTrace.emit('LOCAL_DROPPED', () => ({ reason: 'stale context', event: event.type,
                    context: event.context_id, current: this.localContextId }));
                return;
            }
            if (event.type === 'speech_start') {
                this._syncLocalMode();
                this.captureLiveSelection();
                this.localUtteranceActive = true;
                clearTimeout(this.autoDictateIdleTimer);
                this.autoDictateIdleTimer = null;
                this.autoUtteranceLoud = false;
                this.autoLoudPeakDb = -60;
                this.volumeGuard.beginUtterance({ continuous: this.listenType === 'continuous', external: true });
                this.status('Listening…', { toast: false });
                return;
            }
            if (event.type === 'partial_transcript') {
                if (event.text) {
                    if (tutorialManager.active) tutorialManager.onVoiceInterim(event.text);
                    this.status('… ' + event.text, { toast: false });
                }
                return;
            }
            if (event.type === 'speaker_status') {
                this.localLastSimilarity = event.similarity;
                return;
            }
            if (event.type === 'rejected') {
                this.localUtteranceActive = false;
                this._resetAutoDictateIdle();
                VoiceTrace.emit('LOCAL_REJECTED', () => ({ ...event }));
                if (event.detail === 'speaker_mismatch') {
                    this.localLastSimilarity = event.similarity ?? null;
                    const who = event.speaker_id || this.localUser || 'speaker';
                    this.status('Voice mismatch for "' + who + '" (' + event.similarity + ' / ' + event.speaker_threshold + '). Check profile or Add sample in Cmds.', { toast: false });
                } else if (event.detail === 'low_volume') {
                    this.status('Too quiet (' + event.speech_rms_dbfs + ' dBFS; minimum ' + event.min_speech_rms_dbfs + '). Move closer to the microphone.', { toast: false });
                } else if (event.detail === 'utterance_too_long') {
                    this._failLocalStream('Voice request is too long. Please retry with a shorter command.');
                } else if (event.detail === 'no_speech' && event.volume_gate_open_dbfs != null) {
                    this.status('No speech above the voice start level (' + event.volume_gate_open_dbfs + ' dBFS). Check microphone placement.', { toast: false });
                } else this.status(event.detail === 'insufficient_speech' ? 'Too brief — speak clearly.' : 'No words heard.', { toast: false });
                return;
            }
            if (event.type !== 'final_result') return;
            this.localUtteranceActive = false;
            this._resetAutoDictateIdle();
            if (event.mode !== this._localWsMode()) return;
            const text = String(event.response?.command || '').trim();
            const action = event.response?.action;
            if (!text || !['route_command', 'dictate'].includes(action)) {
                this.status('Unrecognized command: "' + (event.transcript || '') + '"', { toast: false });
                return;
            }
            if ((event.mode === 'dictation') !== (action === 'dictate')) return;
            VoiceTrace.emit('LOCAL_RESULT', () => ({ transcript: event.transcript, command: text,
                recognizer: event.recognizer, context_terms: event.context_terms,
                speaker_id: event.speaker_id, similarity: event.similarity,
                speaker_threshold: event.speaker_threshold, speaker_checks: event.speaker_checks,
                audio_signal: event.audio_signal,
                context_id: event.context_id, metrics: event.metrics }));
            const wasLoud = this.volumeGuard.enabled && (this.autoUtteranceLoud || this.volumeGuard.tripped);
            const loudPeak = Math.round(Math.max(this.autoLoudPeakDb, this.volumeGuard.trippedPeakDb));
            const directInsert = this.listenType === 'ptt' && this.pttDirectInsert;
            this.autoUtteranceLoud = false;
            this.autoLoudPeakDb = -60;
            if (tutorialManager.active) {
                tutorialManager.onVoiceUtterance({ text, wasTooLoud: wasLoud, directInsert,
                    peakDb: loudPeak, maxDb: this.volumeGuard.maxDb });
                return;
            }
            if (wasLoud) {
                this._flashTooLoud('Too loud (' + loudPeak + ' dB; max ' + this.volumeGuard.maxDb + ') — speak softer.');
                return;
            }
            if (!this.annotator) return;
            const picked = { text, source: 'local-voiceprocessor', edits: [] };
            this.pttDidDictate = false;
            this.runVoiceMutation(event.transcript, picked, directInsert, () => {
                if (directInsert) this.dictateText(text);
                else VoiceCommandRouter.route(text, this, { requireSpellEnd: true, serverCommand: true });
            });
            if (this.mode === 'DICTATE' && this.pttDidDictate && (this.dictateOneShot || this.listenType === 'ptt')) {
                this.setMode('COMMAND');
                this.status('Dictation done · Command mode', { toast: false });
            }
            this.pttDidDictate = false;
        }

        async _startLocalContinuous({ silent = false } = {}) {
            try { await this._openLocalStream({ continuous: true }); }
            catch (error) {
                if (error?.superseded || !this.active || this.listenType !== 'continuous') return;
                this._failLocalStream(error.message || 'Could not open the local voice connection.', { toast: !silent });
            }
        }

        async _startLocalPtt({ directInsert = false } = {}) {
            try { await this._openLocalStream({ continuous: false, directInsert }); }
            catch (error) {
                if (error?.superseded || !this.active || this.listenType !== 'ptt') return;
                if (/WebSocket|timed out|closed/i.test(String(error?.message || ''))) {
                    this.localHealthCheckedAt = 0;
                    this.backendMode = 'checking';
                }
                this._failLocalStream(error.message || 'Could not open the local voice connection.');
            }
        }

        attach(annotator) {
            this.personalLearner?.clear();
            this.voiceLearningEpoch++;
            clearTimeout(this.detachTimer);
            this.detachTimer = null;
            this.annotator = annotator;
            this.undoStacks.clear();
            this.voiceSelection = null;
            this.setMode('COMMAND');
            void this.probeLocalBackend();
            if (this.autoWanted && this.supported && this.listenType === 'off' && !document.hidden) {
                void this.startContinuous({ silent: true });
            }
            this.renderUI();
        }

        detach(annotator) {
            if (this.annotator !== annotator) return;
            this.personalLearner?.flush(true);
            this.personalLearner?.clear();
            this.voiceLearningEpoch++;
            this.annotator = null;
            void this.stop({ clearAutoPreference: false, silent: true });
            this.undoStacks.clear();
            this.voiceSelection = null;
        }

        stopIfDetached() {
            if (this.annotator) return;
            if (this.active) void this.stop({ clearAutoPreference: false, silent: true });
            else this.volumeGuard.release();
        }

        startPushToTalk(source, releaseSpec = null, { directInsert = false } = {}) {
            if (!this.supported) { this.annotator?.message('Microphone capture is unavailable in this browser.'); return; }
            if (this.pttHeld) return;
            if (this.pttFlushing) { this.status('Still processing the previous request. Wait or press Stop to cancel.'); return; }
            clearTimeout(this.pttTailTimer);
            clearTimeout(this.autoDictateIdleTimer);
            this.autoDictateIdleTimer = null;
            const canBorrow = this.listenType === 'continuous' && this.localReady && this.localWs?.readyState === WebSocket.OPEN;
            this.captureLiveSelection();
            this.localContextId++;
            this.localUtteranceActive = false;
            this.pttHeld = true;
            this.pttFlushing = false;
            this.pttBorrowedContinuous = canBorrow;
            this.pttDirectInsert = Boolean(directInsert);
            this.pttDidDictate = false;
            this.pttSource = source;
            this.pttReleaseSpec = releaseSpec;
            this.listenType = 'ptt';
            this.tooLoudActive = false;
            clearTimeout(this.tooLoudFlashTimer);
            VoiceTrace.emit('PTT_START', () => ({ ...VoiceTrace.state(this), source, canBorrow }));
            if (canBorrow) {
                this._syncLocalMode();
                this.localSendingAudio = true;
                this.status(directInsert ? 'Speak text to insert…' : 'Speak command…', { toast: false });
                return;
            }
            this.micLive = false;
            this.status('Starting microphone…', { toast: false });
            const context = this.localContextId;
            void (async () => {
                if (this.backendMode !== 'local') {
                    const ready = await this.probeLocalBackend({ timeout: 900 });
                    if (!this.active || this.listenType !== 'ptt' || context !== this.localContextId) return;
                    if (!ready) { this._failLocalStream(this.backendError); return; }
                }
                await this._startLocalPtt({ directInsert: this.pttDirectInsert });
            })();
        }

        endPushToTalk(source = null) {
            if (!this.pttHeld) return;
            if (source && source !== 'blur' && this.pttSource && source !== this.pttSource) return;
            VoiceTrace.emit('PTT_RELEASE', () => ({ ...VoiceTrace.state(this), source }));
            this.pttHeld = false;
            this.pttSource = null;
            this.pttReleaseSpec = null;
            if (this.listenType !== 'ptt') return;
            this.pttFlushing = true;
            this.renderUI();
            clearTimeout(this.pttTailTimer);
            const context = this.localContextId;
            this.pttTailTimer = setTimeout(() => {
                this.pttTailTimer = null;
                if (this.pttFlushing && context === this.localContextId) this._flushLocalPttNow();
            }, source === 'blur' ? 0 : VOICE_PTT_TAIL_MS);
        }

        shouldReleasePttKey(event) {
            if (!this.pttHeld || this.pttSource !== 'key') return false;
            const spec = this.pttReleaseSpec;
            if (!spec) return true;
            if (spec.code && event.code === spec.code) return true;
            if (spec.key && event.key.toLowerCase() === spec.key.toLowerCase()) return true;
            if (spec.altKey && event.key === 'Alt') return true;
            if (spec.ctrlKey && event.key === 'Control') return true;
            if (spec.metaKey && event.key === 'Meta') return true;
            if (spec.shiftKey && event.key === 'Shift') return true;
            return false;
        }

        _resetAutoDictateIdle() {
            clearTimeout(this.autoDictateIdleTimer);
            this.autoDictateIdleTimer = null;
            // A pending replacement survives rejected attempts and recognition latency until completed or cancelled.
            if (this.listenType !== 'continuous' || this.mode !== 'DICTATE' || this.dictateOneShot || this.localUtteranceActive) return;
            const context = this.localContextId;
            this.autoDictateIdleTimer = setTimeout(() => {
                this.autoDictateIdleTimer = null;
                if (context !== this.localContextId || this.localUtteranceActive || this.mode !== 'DICTATE') return;
                this.setMode('COMMAND');
                this.status('Dictation idle · Command mode', { toast: false });
            }, VOICE_AUTO_DICTATE_IDLE_MS);
        }

        onClipChanged(clipNumber) {
            this.personalLearner?.flush(true);
            this.personalLearner?.clear();
            this.voiceLearningEpoch++;
            if (this.voiceSelection?.clipNumber !== clipNumber) this.voiceSelection = null;
            this.mode = 'COMMAND';
            this.dictateOneShot = false;
            this.invalidateVoiceInput();
            this.renderUI();
        }

        invalidateVoiceInput() {
            this.localContextId++;
            this.localUtteranceActive = false;
            clearTimeout(this.autoDictateIdleTimer);
            this.autoDictateIdleTimer = null;
            if (this.listenType === 'ptt') {
                const resume = this.autoWanted;
                const closing = this.stop({ clearAutoPreference: false, silent: true });
                const epoch = this.localSessionEpoch;
                void closing.then(() => {
                    if (resume && epoch === this.localSessionEpoch && this.annotator && !document.hidden) void this.startContinuous({ silent: true });
                });
            } else this._syncLocalMode();
        }

        toggle() {
            if (this.listenType === 'continuous') this.stop();
            else this.startContinuous();
        }

        async startContinuous({ silent = false, delayMs = 0 } = {}) {
            if (!this.supported) {
                if (!silent) this.annotator?.message('Microphone capture is unavailable in this browser.');
                return;
            }
            if (this.listenType === 'continuous' && this.localReady) return;
            if (this.listenType === 'ptt') await this.stop({ clearAutoPreference: false, silent: true });
            this.autoWanted = true;
            session(VOICE_AUTO_SESSION_KEY, 'true');
            this.listenType = 'continuous';
            this.localContextId++;
            const context = this.localContextId;
            this.status('Connecting to local VoiceProcessor…', { toast: false });
            if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
            if (!this.active || context !== this.localContextId) return;
            const ready = await this.probeLocalBackend({ force: true, timeout: 900 });
            if (this.listenType !== 'continuous' || context !== this.localContextId) return;
            if (!ready) { this._failLocalStream(this.backendError, { toast: !silent }); return; }
            await this._startLocalContinuous({ silent });
            this._resetAutoDictateIdle();
        }

        stop({ clearAutoPreference = true, silent = false } = {}) {
            if (clearAutoPreference) {
                this.autoWanted = false;
                session(VOICE_AUTO_SESSION_KEY, 'false');
            }
            this.localSessionEpoch++;
            this.localContextId++;
            this.localUtteranceActive = false;
            this.pttHeld = false;
            this.pttFlushing = false;
            this.pttBorrowedContinuous = false;
            this.pttDirectInsert = false;
            this.pttDidDictate = false;
            this.pttSource = null;
            this.pttReleaseSpec = null;
            this.dictateOneShot = false;
            this.micLive = false;
            this.listenType = 'off';
            this.mode = 'COMMAND';
            for (const timer of ['detachTimer', 'autoDictateIdleTimer', 'pttTailTimer', 'tooLoudFlashTimer']) {
                clearTimeout(this[timer]); this[timer] = null;
            }
            this.tooLoudActive = false;
            this.volumeGuard.stopMeasuring({ releaseNow: true });
            const closing = this._closeLocalStream();
            this.lastStatus = 'Mic off';
            this.renderUI();
            if (!silent) this.annotator?.message('Voice assistant stopped.');
            return closing;
        }

        setMode(nextMode, { oneShot = false } = {}) {
            VoiceTrace.emit('MODE_CHANGE', () => ({ ...VoiceTrace.state(this), from: this.mode, to: nextMode, requestedOneShot: oneShot }));
            this.mode = nextMode;
            this.dictateOneShot = nextMode === 'DICTATE' && Boolean(oneShot);
            this.localContextId++;
            this.localUtteranceActive = false;
            this._syncLocalMode();
            this._resetAutoDictateIdle();
            this.renderUI();
        }

        toggleDictateMode() {
            this.setMode(this.mode === 'DICTATE' ? 'COMMAND' : 'DICTATE', { oneShot: false });
            this.status(this.mode === 'DICTATE' ? 'Dictation mode' : 'Command mode');
        }

        learningProfile() {
            if(!VOICE_PERSONAL_LEARNING)return null;
            const account=platformAccount()||storedName();
            return account?hashText('pronunciation|'+account.trim().toLowerCase()):null;
        }

        learningScope(a=this.annotator,clipNumber=a?.active) {
            if(!a||a!==this.annotator||clipNumber==null||a.active!==clipNumber||!a.mediaIsCurrent()||a.submittingBatch||tutorialManager.active)return null;
            const clip=a.current();
            if(!clip||clip.error||!clip.editable)return null;
            const profile=this.learningProfile();
            if(!profile)return null;
            // No task identifiers, username or source URL stored. Clip hash
            // separates independent evidence without retaining the media data.
            const assigned=mediaSource(a.video);
            if(!assigned||!a.source||mediaKey(assigned)!==mediaKey(a.source))return null;
            const clipKey=hashText(profile+'|'+a.identity+'|'+mediaKey(assigned)+'|'+clipNumber);
            return {owner:a,profile,clipKey,clipNumber};
        }

        isLearningScopeCurrent(scope) {
            const now=this.learningScope(scope?.owner,scope?.clipNumber);
            return !!now&&now.profile===scope.profile&&now.clipKey===scope.clipKey;
        }

        runVoiceMutation(primary,picked,direct,fn) {
            this.personalLearner?.flush(true);
            this.personalLearner?.clear();
            const epoch=++this.voiceLearningEpoch;
            const source=VoicePersonalMemory.intent(primary,picked,this.mode,direct);
            const scope=this.learningScope();
            this.voiceLearningIntent=scope&&source?{scope,source,epoch}:null;
            this.voiceLearningAttempt=scope&&!direct&&this.mode!=='AWAITING_ERROR'?{scope,primary,epoch}:null;
            try{
                return VoiceTrace.scope(()=>{
                    let before;
                    VoiceTrace.emit('PROCESS_START',()=>({...(before=VoiceTrace.snapshot(this)),primary,chosen:picked,direct}));
                    let outcome='returned';
                    try{return fn();}
                    catch(error){outcome='exception';VoiceTrace.emit('PROCESS_EXCEPTION',()=>({name:error?.name,message:error?.message}));throw error;}
                    finally{VoiceTrace.emit('PROCESS_END',()=>{
                        const after=VoiceTrace.snapshot(this);
                        const sameField=before&&before.clip===after.clip&&before.fieldClip===after.fieldClip&&before.field===after.field;
                        const captionChanged=sameField&&typeof before.caption==='string'&&typeof after.caption==='string'
                            ?before.caption!==after.caption:null;
                        return {...after,outcome,status:this.lastStatus,captionChanged,modeChanged:before?before.mode!==after.mode:null};
                    });}
                });
            }finally{this.voiceLearningIntent=null;this.voiceLearningAttempt=null;}
        }

        captureFailedHandEdit(caption,cmd) {
            const attempt=this.voiceLearningAttempt;
            if(!attempt||attempt.epoch!==this.voiceLearningEpoch||!this.isLearningScopeCurrent(attempt.scope)||
                this.getCaptionText()!==caption||this.personalLearner?.pending)return;
            const failed=VoicePersonalMemory.failedIntent(attempt.primary,cmd);
            if(failed)this.personalLearner?.armFailed(attempt.scope,caption,failed);
        }

        captureVoiceMutation(field,clipNumber,before,after,source) {
            if(!source||source.epoch!==this.voiceLearningEpoch||before===after||!field||String(field.value)!==after||
                clipNumber!==source.scope.clipNumber||!this.isLearningScopeCurrent(source.scope))return;
            this.personalLearner?.arm(source.scope,before,after,source.source);
        }

        manualLearningEvent(a,field,event,phase) {
            if(!VOICE_PERSONAL_LEARNING||this.annotator!==a||!event?.isTrusted||event.isComposing)return;
            let number=null;
            if(field===a.overlayInput&&a.editor)number=a.editor.number;
            else if(field.matches?.('textarea')&&field.closest?.(CARD)&&a.root.contains(field))number=clipNumber(field.closest(CARD));
            if(number==null)return;
            const scope=this.learningScope(a,number);
            if(!scope)return;
            if(phase==='before')this.personalLearner?.before(scope,field,event);
            else if(phase==='input')this.personalLearner?.input(scope,field,event);
            else if(phase==='blur'&&this.personalLearner?.pending?.field===field)this.personalLearner.flush(true);
        }

        reportVoiceCorrection(picked) {
            if(!picked?.edits?.length||picked.source==='personal-history'||picked.source==='command-recovery')return;
            const info=picked.edits.map(e=>e.from+' → '+e.to).join(', ');
            this.annotator?.message('Voice vocabulary: '+info+' · Undo if incorrect');
        }

        status(message, { toast = true } = {}) {
            this.lastStatus = String(message || '');
            if(VoiceTrace.id()!==null||toast)VoiceTrace.emit('STATUS',()=>({...VoiceTrace.state(this),message:this.lastStatus,toast}));
            this.renderUI();
            if (toast && this.lastStatus) this.annotator?.message(this.lastStatus);
        }

        noteCaretFromElement(element) {
            const clipNum = this.annotator?.active;
            if (clipNum == null || !element) return;
            if (typeof element.selectionStart === 'number' && typeof element.selectionEnd === 'number') {
                const previous = this.voiceSelection;
                this.voiceSelection = { clipNumber: clipNum, start: element.selectionStart, end: element.selectionEnd };
                if (this.mode === 'DICTATE' && this.localUtteranceActive && (!previous || previous.clipNumber !== clipNum ||
                    previous.start !== element.selectionStart || previous.end !== element.selectionEnd)) {
                    this.invalidateVoiceInput();
                }
            }
        }

        captureLiveSelection() {
            const target = this._activeCaptionField({ allowFocusedAny: true });
            if (!target) return;
            const { field, overlay } = target;
            const clipNum = target.clipNumber ?? this.annotator?.active;
            if (clipNum == null) return;
            if (typeof field.selectionStart === 'number' && typeof field.selectionEnd === 'number' &&
                (document.activeElement === field || field.selectionStart !== field.selectionEnd)) {
                this.voiceSelection = { clipNumber: clipNum, start: field.selectionStart, end: field.selectionEnd };
                if (overlay) this.annotator.typingCaret = [field.selectionStart, field.selectionEnd];
            }
        }

        hasActiveSelection() {
            const sel = this.getSelection();
            return Boolean(sel && sel.start !== sel.end);
        }

        _handleTooLoud(peakDb, maxDb) {
            if (this.listenType === 'continuous') {
                this.autoUtteranceLoud = true;
                this.autoLoudPeakDb = Math.max(this.autoLoudPeakDb, peakDb);
            }
            this._flashTooLoud(`🔇 Too loud (${peakDb} > ${maxDb} dB) — speak softer!`);
        }

        _flashTooLoud(msg) {
            this.tooLoudActive = true;
            clearTimeout(this.tooLoudFlashTimer);
            this.tooLoudFlashTimer = setTimeout(() => {
                this.tooLoudActive = false;
                this.renderUI();
            }, 2200);
            this.status(msg, { toast: true });
        }

        cycleMaxDbLimit() {
            if (this.volumeGuard.locked) {
                this.status(`Volume limit locked at ${this.volumeGuard.maxDb} dB`);
                return;
            }
            const next = this.volumeGuard.cyclePreset();
            if (!next) return;
            if (this.active && this.volumeGuard.enabled) this.volumeGuard.beginUtterance({ continuous: this.listenType === 'continuous', external: true });
            this.status(next.db === null ? 'Volume limit: Off' : `Max voice volume: ${next.label} (${next.db} dB)`);
        }

        _updateMeterUI(db, maxDb, tripped) {
            if (tutorialManager.active) tutorialManager.onMeterLevel(db, maxDb, tripped);
            const ui = this.annotator?.ui;
            if (!ui) return;
            const fill = ui.querySelector('.la-voice-meter-fill');
            const limitTick = ui.querySelector('.la-voice-meter-limit');
            const dbBtn = ui.querySelector('[data-voice-db]');
            const pct = Math.max(0, Math.min(100, ((db + 60) / 60) * 100));
            if (fill) {
                fill.style.width = `${pct.toFixed(1)}%`;
                const over = maxDb !== null && (tripped || db > maxDb);
                const near = maxDb !== null && !over && db > maxDb - 5;
                fill.style.backgroundColor = over ? '#ef4444' : near ? '#f59e0b' : '#22c55e';
            }
            if (limitTick) {
                limitTick.hidden = maxDb === null;
                if (maxDb !== null) {
                    const limPct = Math.max(0, Math.min(100, ((maxDb + 60) / 60) * 100));
                    limitTick.style.left = `${limPct.toFixed(1)}%`;
                }
            }
            if (dbBtn) {
                const lockPrefix = this.volumeGuard.locked ? '🔒 ' : '';
                if (this.volumeGuard.unavailable) {
                    setText(dbBtn, 'dB N/A');
                } else if (maxDb === null) {
                    setText(dbBtn, 'dB Off');
                } else if (this.active && db > -59) {
                    setText(dbBtn, `${lockPrefix}${Math.round(db)}/${maxDb} dB`);
                } else {
                    setText(dbBtn, `${lockPrefix}≤${maxDb} dB`);
                }
            }
        }

        renderUI() {
            const a = this.annotator;
            if (!a?.ui) return;
            const pttBtn = a.ui.querySelector('[data-action="voice-ptt"]');
            if (pttBtn) {
                const pttOn = this.listenType === 'ptt' && !this.pttDirectInsert;
                pttBtn.setAttribute('aria-pressed', String(pttOn));
                pttBtn.disabled = !this.supported;
                setText(pttBtn, pttOn ? (this.pttHeld ? (this.micLive ? '🔴 Speak' : '⏳ Starting…') : '⏳ Finishing…') : '🎙 Hold');
            }
            const dictBtn = a.ui.querySelector('[data-action="voice-dictate"]');
            if (dictBtn) {
                const dictOn = this.listenType === 'ptt' && this.pttDirectInsert;
                dictBtn.setAttribute('aria-pressed', String(dictOn));
                dictBtn.disabled = !this.supported;
                setText(dictBtn, dictOn ? (this.pttHeld ? (this.micLive ? '🔴 Insert' : '⏳ Starting…') : '⏳ Inserting…') : '🎙 Insert');
            }
            const autoBtn = a.ui.querySelector('[data-action="voice"]');
            if (autoBtn) {
                const autoOn = this.listenType === 'continuous';
                autoBtn.setAttribute('aria-pressed', String(autoOn));
                autoBtn.disabled = !this.supported;
                setText(autoBtn, autoOn ? '🎙 Auto: On' : 'Auto');
            }
            const effectiveMode = (this.listenType === 'ptt' && this.pttDirectInsert) ? 'DICTATE' : this.mode;
            a.ui.dataset.voiceActive = String(this.active);
            a.ui.dataset.voiceMode = effectiveMode;
            a.ui.dataset.voiceLoud = String(this.tooLoudActive);
            const hud = a.ui.querySelector('.la-voice-hud');
            if (!hud) return;
            const showHud = this.active || this.mode !== 'COMMAND' || this.tooLoudActive;
            hud.hidden = !showHud;
            if (!showHud) return;
            const dbBtn = hud.querySelector('[data-voice-db]');
            if (dbBtn) {
                dbBtn.disabled = this.volumeGuard.locked;
                dbBtn.title = this.volumeGuard.unavailable
                    ? 'Mic dB meter unavailable on this origin'
                    : this.volumeGuard.locked
                        ? `Office max voice limit locked at ${this.volumeGuard.maxDb} dB`
                        : 'Click to change max voice volume limit (Whisper / Quiet / Low / Moderate / Normal / Off)';
            }
            this._updateMeterUI(this.volumeGuard.smoothedDb, this.volumeGuard.maxDb, this.volumeGuard.tripped);
            const pttKey = bindingKey(SHORTCUTS.find(s => s.context === 'workspace' && s.action === 'voice-ptt'));
            const modeLabel = (this.listenType === 'ptt' && this.pttDirectInsert) ? 'Insert'
                : this.mode === 'DICTATE' ? 'Dictate'
                : this.mode === 'AWAITING_ERROR' ? 'Error?' : 'Command';
            setText(hud.querySelector('.la-voice-mode'), modeLabel);
            const localPill = hud.querySelector('[data-voice-local]');
            if (localPill) {
                localPill.dataset.backend = this.backendMode;
                if (this.backendMode === 'local') {
                    const speaker = this.activeLocalSpeakerId();
                    setText(localPill, speaker ? `Local: ${speaker}` : (this.localUser ? `Local: ${this.localUser} (unfiltered)` : 'Local: Open'));
                    localPill.title = speaker
                        ? `Local VoiceProcessor active · filtering for ${speaker} (click to configure)`
                        : 'Local VoiceProcessor active · click Cmds to enroll your voice filter';
                } else if (this.backendMode === 'offline') {
                    setText(localPill, 'Local offline');
                    localPill.title = this.backendError;

                } else {
                    setText(localPill, 'Checking local…');
                }
            }
            const fallbackHint = this.active
                ? (this.listenType === 'ptt' ? 'Listening (release to run)…' : 'Auto listening…')
                : `Ready · Hold ${pttKey} or 🎙 Hold`;
            setText(hud.querySelector('.la-voice-text'), this.lastStatus || fallbackHint);
        }

        _activeCaptionField({ allowFocusedAny = false } = {}) {
            const a = this.annotator;
            if (!a) return null;
            if (a.editor && !a.editorView.hidden) return { field: a.overlayInput, overlay: true, clipNumber: a.editor.number };
            if (allowFocusedAny) {
                const focused = document.activeElement;
                if (focused && !focused.disabled && !focused.readOnly) {
                    if (focused.matches?.('textarea') && focused.closest?.(CARD) && a.root.contains(focused)) {
                        const focusedClip = clipNumber(focused.closest(CARD));
                        return { field: focused, overlay: false, clipNumber: focusedClip ?? a.active, directFocused: true };
                    }
                    if (focused.matches?.('.la-scene input, .meta-input-core')) {
                        return { field: focused, overlay: false, isScene: true, directFocused: true };
                    }
                }
            }
            const native = a.description();
            if (native && native.isConnected) return { field: native, overlay: false, clipNumber: a.active };
            return null;
        }

        getVoiceVocabulary(target = this._activeCaptionField({ allowFocusedAny: true })) {
            const a = this.annotator;
            if (!a || target?.isScene) return false;
            a.captureCaptionVocabulary();
            const active = target?.field?.value ?? a.captionVocabulary?.get(a.active) ?? '';
            const activeNumber = target?.clipNumber ?? a.active;
            const captions = (a.clips || []).filter(c => !c.error && c.number !== activeNumber)
                .map(c=>a.captionVocabulary?.get(c.number)||'');
            const context=VoiceVocabulary.build(captions, active);
            const scope=this.learningScope?.(a,activeNumber);
            if(scope){
                // Make a completed manual correction available to the very
                // next utterance, even before the idle debounce expires.
                this.personalLearner?.flush(false);
                context.personal=this.personalStore?.snapshot(scope.profile)||[];
                if(target?.field)context.slotKind=VoicePersonalMemory.selectionKind(active,target.field);
            }
            VoiceTrace.emit('CONTEXT',()=>({...VoiceTrace.state(this),activeCaption:active,activeClip:activeNumber,
                otherCaptionCount:captions.length,currentTerms:context.current?.size,objects:context.objects?.size,
                actions:context.actions?.size,personalEntries:context.personal?.length??0,slotKind:context.slotKind}));
            return context;
        }

        getCaptionText() {
            const target = this._activeCaptionField();
            return target ? target.field.value : '';
        }

        getSelection({ allowFocusedAny = false } = {}) {
            const target = this._activeCaptionField({ allowFocusedAny });
            if (!target) return null;
            const { field, overlay } = target;
            const clipNum = target.clipNumber ?? this.annotator?.active;

            // 1. Respect an explicit highlighted text selection in the focused field
            if (document.activeElement === field && typeof field.selectionStart === 'number' &&
                field.selectionStart !== field.selectionEnd) {
                return { start: field.selectionStart, end: field.selectionEnd };
            }
            if (overlay && Array.isArray(this.annotator?.typingCaret) &&
                this.annotator.typingCaret[0] !== this.annotator.typingCaret[1]) {
                return { start: this.annotator.typingCaret[0], end: this.annotator.typingCaret[1] };
            }

            // 2. If the user is actively focused inside this field with a live caret, trust the live caret!
            if (document.activeElement === field && typeof field.selectionStart === 'number') {
                return { start: field.selectionStart, end: field.selectionEnd };
            }

            // 3. Use the tracked voice selection/caret for this clip
            if (this.voiceSelection && this.voiceSelection.clipNumber === clipNum) {
                const start = Math.max(0, Math.min(field.value.length, this.voiceSelection.start));
                const end = Math.max(start, Math.min(field.value.length, this.voiceSelection.end));
                return { start, end };
            }

            // 4. Default: end of caption
            return { start: field.value.length, end: field.value.length };
        }

        focusSelection(start, end, { openEditor = true } = {}) {
            const a = this.annotator;
            if (!a || !a.mediaIsCurrent()) return false;
            const clip = a.current();
            if (!clip) return false;
            if (openEditor && (!a.editor || a.editorView.hidden)) {
                if (!clip.editable && !a.canUnlockForEdit(clip)) {
                    this.status('Current clip is locked or not editable.');
                    return false;
                }
                this.voiceSelection = { clipNumber: clip.number, start, end };
                a.editCaption(() => this.focusSelection(start, end, { openEditor: false }));
                return true;
            }
            const target = this._activeCaptionField();
            if (!target) return false;
            const { field, overlay } = target;
            const s = Math.max(0, Math.min(field.value.length, start));
            const e = Math.max(s, Math.min(field.value.length, end));
            this.voiceSelection = { clipNumber: clip.number, start: s, end: e };
            if (overlay) a.typingCaret = [s, e];
            try {
                field.focus({ preventScroll: true });
                field.setSelectionRange(s, e);
            } catch {}
            return true;
        }

        deleteCurrentSelection() {
            const sel = this.getSelection();
            if (!sel || sel.start === sel.end) return false;
            const result = VoiceCaptionOps.deleteSpan(this.getCaptionText(), sel.start, sel.end);
            if (!result) return false;
            if (this.applyCaptionText(result.text, { caret: result.caret })) {
                this.status(`Deleted "${result.matched}"`);
                return true;
            }
            return false;
        }

        applyCaptionText(nextText, { recordUndo = true, caret = null, targetOverride = null, learnIntent = this.voiceLearningIntent } = {}) {
            const a = this.annotator;
            VoiceTrace.emit('CAPTION_REQUEST',()=>({...VoiceTrace.state(this),requested:nextText,caret,recordUndo,
                targetClip:targetOverride?.clipNumber,field:targetOverride?.isScene?'scene':targetOverride?.directFocused?'focused':'active'}));
            if (!a || !a.mediaIsCurrent()) {
                VoiceTrace.emit('CAPTION_BLOCKED',()=>({...VoiceTrace.state(this),reason:'media not current or no annotator'}));
                console.warn('[LABOUR Voice][APPLY FAILED] mediaIsCurrent=false');
                return false;
            }

            if (targetOverride?.directFocused && targetOverride.field?.isConnected &&
                !targetOverride.field.disabled && !targetOverride.field.readOnly) {
                const { field, isScene, clipNumber: targetClipNum } = targetOverride;
                const pos = caret === null ? nextText.length : Math.max(0, Math.min(nextText.length, caret));
                if (isScene) {
                    const beforeScene=VOICE_DEBUG?field.value:undefined;
                    field.value = nextText;
                    try { field.setSelectionRange(pos, pos); } catch {}
                    field.dispatchEvent(new Event('input', { bubbles: true }));
                    field.dispatchEvent(new Event('change', { bubbles: true }));
                    VoiceTrace.emit('CAPTION_READBACK',()=>({field:'scene',before:beforeScene,requested:nextText,after:field.value,
                        changed:beforeScene!==field.value,matchesRequest:field.value===nextText}));
                    return true;
                }
                const prev = field.value;
                if (recordUndo && targetClipNum != null && prev !== nextText) {
                    const stack = this.undoStacks.get(targetClipNum) || [];
                    stack.push(prev);
                    if (stack.length > 25) stack.shift();
                    this.undoStacks.set(targetClipNum, stack);
                }
                this.voiceSelection = { clipNumber: targetClipNum ?? a.active, start: pos, end: pos };
                coverageState(a, readClips(a.root));
                nativeSetValue.call(field, nextText);
                try { field.setSelectionRange(pos, pos); } catch {}
                field.dispatchEvent(new Event('input', { bubbles: true }));
                field.dispatchEvent(new Event('change', { bubbles: true }));
                if (targetClipNum != null) {
                    a.captionVocabulary.set(targetClipNum, nextText);
                    a.checked.delete(targetClipNum);
                }
                a.queueTypingVocabulary();
                a.renderCaption();
                if(recordUndo)this.captureVoiceMutation(field,targetClipNum,prev,nextText,learnIntent);
                VoiceTrace.emit('CAPTION_READBACK',()=>({field:'focused',clip:targetClipNum,before:prev,requested:nextText,
                    after:field.value,changed:prev!==field.value,matchesRequest:field.value===nextText,connected:field.isConnected}));
                return true;
            }

            // Refresh live clip state if cached clip looks non-editable (e.g. just unlocked natively)
            let clip = a.current();
            if (clip && !clip.editable) {
                const live = readClips(a.root).find(c => c.number === clip.number);
                if (live) {
                    clip = live;
                    a.clips = a.clips.map(c => c.number === live.number ? live : c);
                }
            }
            if (!clip) {
                VoiceTrace.emit('CAPTION_BLOCKED',()=>({...VoiceTrace.state(this),reason:'no active clip'}));
                console.warn('[LABOUR Voice][APPLY FAILED] no active clip');
                this.status('No active clip selected.');
                return false;
            }
            if (!clip.editable && !a.canUnlockForEdit(clip)) {
                VoiceTrace.emit('CAPTION_BLOCKED',()=>({reason:'clip locked or not editable',clip:clip.number,approved:clip.approved,error:clip.error,locked:clip.locked}));
                console.warn('[LABOUR Voice][APPLY FAILED] clip locked/not editable', { clip: clip.number, approved: clip.approved, error: clip.error, locked: clip.locked });
                this.status('Current clip is locked or not editable (say "cancel confirm" first).');
                return false;
            }

            const target = this._activeCaptionField();
            if (!target || target.field.disabled || target.field.readOnly) {
                VoiceTrace.emit('CAPTION_DEFERRED',()=>({...VoiceTrace.state(this),reason:'field unavailable or read-only; opening editor'}));
                const traceId=VoiceTrace.id();
                a.editCaption(() => VoiceTrace.scope(()=>this.applyCaptionText(nextText, { recordUndo, caret, learnIntent }),{id:traceId}));
                return true;
            }

            const { field, overlay } = target;
            const prev = field.value;
            const pos = caret === null ? nextText.length : Math.max(0, Math.min(nextText.length, caret));
            this.voiceSelection = { clipNumber: clip.number, start: pos, end: pos };

            if (prev === nextText) {
                VoiceTrace.emit('CAPTION_NO_CHANGE',()=>({clip:clip.number,field:overlay?'overlay':'native',caption:prev,caret:pos}));
                try { field.setSelectionRange(pos, pos); } catch {}
                if (overlay) a.typingCaret = [pos, pos];
                return true;
            }

            if (recordUndo) {
                const stack = this.undoStacks.get(clip.number) || [];
                stack.push(prev);
                if (stack.length > 25) stack.shift();
                this.undoStacks.set(clip.number, stack);
            }

            coverageState(a, readClips(a.root));
            nativeSetValue.call(field, nextText);
            try { field.setSelectionRange(pos, pos); } catch {}
            if (overlay) a.typingCaret = [pos, pos];

            field.dispatchEvent(new Event('input', { bubbles: true }));
            if (!overlay) {
                field.dispatchEvent(new Event('change', { bubbles: true }));
                a.captionVocabulary.set(a.active, nextText);
                a.queueTypingVocabulary();
                a.checked.delete(a.active);
                a.renderCaption();
            }
            if(recordUndo)this.captureVoiceMutation(field,clip.number,prev,nextText,learnIntent);
            VoiceTrace.emit('CAPTION_READBACK',()=>({field:overlay?'overlay':'native',clip:clip.number,before:prev,
                requested:nextText,after:field.value,changed:prev!==field.value,matchesRequest:field.value===nextText,connected:field.isConnected}));
            return true;
        }

        dictateText(spoken,{learnIntent=this.voiceLearningIntent}={}) {
            const a = this.annotator;
            if (!a || !a.mediaIsCurrent()) {
                VoiceTrace.emit('DICTATE_BLOCKED',()=>({...VoiceTrace.state(this),spoken,reason:'media not current or no annotator'}));
                console.warn('[LABOUR Voice][DICTATE FAILED] mediaIsCurrent=false');
                return false;
            }
            const target = this._activeCaptionField({ allowFocusedAny: true });
            // If card is collapsed or caption textarea isn't open/enabled yet, open the editor FIRST
            // so we read the real existing caption text instead of overwriting with "".
            if (!target || target.field.disabled || target.field.readOnly) {
                let clip = a.current();
                if (clip && !clip.editable) {
                    const live = readClips(a.root).find(c => c.number === clip.number);
                    if (live) {
                        clip = live;
                        a.clips = a.clips.map(c => c.number === live.number ? live : c);
                    }
                }
                if (!clip || (!clip.editable && !a.canUnlockForEdit(clip))) {
                    VoiceTrace.emit('DICTATE_BLOCKED',()=>({...VoiceTrace.state(this),spoken,reason:'clip locked or unavailable'}));
                    console.warn('[LABOUR Voice][DICTATE FAILED] clip locked or unavailable');
                    this.status('Current clip is locked or not editable (say "cancel confirm" first).');
                    return false;
                }
                VoiceTrace.emit('DICTATE_DEFERRED',()=>({...VoiceTrace.state(this),spoken,reason:'editor not available'}));
                const traceId=VoiceTrace.id();
                a.editCaption(() => VoiceTrace.scope(()=>this.dictateText(spoken,{learnIntent}),{id:traceId}));
                this.pttDidDictate = true;
                return true;
            }

            const baseText = target.field.value;
            const sel = this.getSelection({ allowFocusedAny: true });
            const result = VoiceCaptionOps.applyDictatedText(baseText, sel, spoken);
            VoiceTrace.emit('DICTATE_PLAN',()=>({...VoiceTrace.state(this),spoken,selection:sel,before:baseText,
                proposed:result.text,caret:result.caret,field:target.isScene?'scene':target.overlay?'overlay':'native'}));
            if (this.applyCaptionText(result.text, { caret: result.caret, targetOverride: target.directFocused ? target : null, learnIntent })) {
                this.pttDidDictate = true;
                this.status(`Dictated: "${spoken}"`, { toast: false });
                return true;
            }
            return false;
        }

        undo() {
            const clip = this.annotator?.current();
            const stack = clip && this.undoStacks.get(clip.number);
            if (!stack?.length) return false;
            const previous = stack.pop();
            return this.applyCaptionText(previous, { recordUndo: false });
        }

        getClipCaption(clipNumber) {
            const a = this.annotator;
            if (!a) return '';
            const clip = a.clips?.find(c => c.number === clipNumber);
            const live = clip?.card?.querySelector('textarea')?.value;
            if (typeof live === 'string' && live.trim()) return live;
            return a.captionVocabulary?.get(clipNumber) || '';
        }

        resolveDescriptionSource(rawSource) {
            const a = this.annotator;
            if (!a || !a.clips?.length) return { ok: false, error: 'No clips loaded' };
            const s = VoiceCaptionOps.cleanCommand(rawSource).toLowerCase()
                .replace(/^the\s+/, '').trim();
            const descApi = a.ui?.__labourDescriptions;

            const activeIdx = a.clips.findIndex(c => c.number === a.active);
            const fromOffset = (delta, labelFallback) => {
                const idx = activeIdx + delta;
                if (activeIdx < 0 || idx < 0 || idx >= a.clips.length) {
                    return { ok: false, error: delta < 0 ? 'No earlier clip available' : 'No next clip available' };
                }
                const target = a.clips[idx];
                const text = this.getClipCaption(target.number);
                if (!text.trim()) return { ok: false, error: `Clip ${target.number} has no description` };
                return { ok: true, clipNumber: target.number, text, label: labelFallback || `Clip ${target.number}` };
            };

            if (s === 'default') {
                if (descApi?.isOpen?.()) {
                    const sel = descApi.getSelected?.();
                    if (sel?.text?.trim()) return { ok: true, clipNumber: sel.number, text: sel.text, label: sel.title || `Clip ${sel.number}` };
                }
                return fromOffset(-1);
            }

            if (/^(?:selected(?:\s+(?:description|clip|one))?|highlighted(?:\s+(?:description|clip))?|that\s+(?:description|clip|one)|this\s+(?:description|clip))$/.test(s)) {
                const sel = descApi?.getSelected?.();
                if (descApi?.isOpen?.() && sel?.text?.trim()) {
                    return { ok: true, clipNumber: sel.number, text: sel.text, label: sel.title || `Clip ${sel.number}` };
                }
                if (s.startsWith('that') || s.startsWith('this')) return fromOffset(-1);
                return { ok: false, error: 'Open Descriptions panel first, or say "one before it" / "clip N"' };
            }

            const nBefore = s.match(/^(two|three|four|five|\d+)\s+(?:clips?\s+)?(?:from\s+)?before(?:\s+it)?$/);
            if (nBefore) {
                const n = VoiceCaptionOps.parseSpokenNumber(nBefore[1]);
                if (Number.isInteger(n) && n >= 1) return fromOffset(-n);
            }

            if (/^(?:(?:one|clip|description)\s+(?:from\s+)?before(?:\s+it)?|from\s+before(?:\s+it)?|previous(?:\s+(?:clip|description|one))?|prev(?:\s+(?:clip|description|one))?|last(?:\s+(?:clip|description|one))?|earlier(?:\s+(?:clip|description|one))?|preceding(?:\s+(?:clip|description))?|prior(?:\s+(?:clip|description))?|above|one\s+above)$/.test(s)) {
                return fromOffset(-1);
            }

            if (/^(?:next(?:\s+(?:clip|description|one))?|(?:one|clip|description)\s+(?:from\s+)?after(?:\s+it)?|below)$/.test(s)) {
                return fromOffset(1);
            }

            const numMatch =
                s.match(/^(?:clip|description|number)\s+(.+)$/) ||
                s.match(/^([a-z0-9]+)\s+(?:clip|description)$/);
            if (numMatch) {
                const num = VoiceCaptionOps.parseSpokenNumber(numMatch[1]);
                if (Number.isInteger(num) && a.clips.some(c => c.number === num)) {
                    const text = this.getClipCaption(num);
                    if (!text.trim()) return { ok: false, error: `Clip ${num} has no description` };
                    return { ok: true, clipNumber: num, text, label: `Clip ${num}` };
                }
                return { ok: false, error: `Clip "${numMatch[1]}" not found` };
            }

            return { ok: false, error: `Unknown description source "${rawSource}"` };
        }

        controlDescriptions(action, arg = null) {
            const api = this.annotator?.ui?.__labourDescriptions;
            if (!api) return null;
            if (action === 'step') return api.step(arg);
            if (action === 'select') return api.selectClip(arg);
            if (action === 'marked') return api.toggleMarked();
            if (action === 'copy') return api.copy();
            if (action === 'jump') return api.jump();
            return null;
        }

        controlSuggestions(action, arg = null) {
            const a = this.annotator;
            if (!a) return null;
            if (action === 'category') {
                if (!a.typingExpanded) a.setTypingPanel(true, { focus: false });
                a.setTypingCategory(arg);
                return a.typingItems?.[a.typingSelected] || null;
            }
            if (action === 'step') {
                if (!a.typingExpanded) a.setTypingPanel(true, { focus: false });
                if (!a.typingItems?.length) return null;
                const nextIdx = (a.typingSelected + arg + a.typingItems.length) % a.typingItems.length;
                a.selectTypingItem(nextIdx, true);
                return a.typingItems[a.typingSelected] || null;
            }
            return null;
        }

        getSuggestionItem({ category = null, index = null } = {}) {
            const a = this.annotator;
            if (!a) return null;
            a.captureCaptionVocabulary();
            if (!a.typingTerms || a.typingRebuildTimer !== null) a.rebuildTypingVocabulary();

            let list;
            if (category) {
                if (category === 'templates') list = [...ERROR_TEXTS, ...HAND_TEXTS];
                else if (a.typingExpanded && a.typingCategory === category && a.typingItems?.length) list = a.typingItems;
                else list = (a.typingTerms?.[category] || []).slice(0, 40);
            } else if (a.typingExpanded && a.typingItems?.length) {
                list = a.typingItems;
            } else {
                const activeCat = a.typingCategory || 'actions';
                list = activeCat === 'templates' ? [...ERROR_TEXTS, ...HAND_TEXTS] : (a.typingTerms?.[activeCat] || []).slice(0, 40);
            }
            if (!list?.length) return null;
            const idx = Number.isInteger(index) ? index - 1 : (a.typingExpanded ? a.typingSelected : 0);
            if (idx < 0 || idx >= list.length) return null;
            return list[idx];
        }

        setScene(value) {
            const a = this.annotator;
            const native = a?.scene();
            if (!native || native.disabled || native.readOnly) {
                this.status('Scene field is unavailable for this clip.');
                return;
            }
            native.value = value;
            native.dispatchEvent(new Event('input', { bubbles: true }));
            native.dispatchEvent(new Event('change', { bubbles: true }));
            a.refreshActionButtons();
        }

        confirmCurrentClip() {
            const a = this.annotator;
            if (!a) return;
            if (a.allClipsDone()) {
                this.status('All clips checked — say "submit task" to submit');
                return;
            }
            a.action('advance');
            this.status('Confirming clip…');
        }

        submitOrConfirm() {
            const a = this.annotator;
            if (!a) return;
            if (a.allClipsDone()) this.status('All clips checked — use the native Submit button or say "submit task"');
            else this.confirmCurrentClip();
        }

        submitTask() {
            const a = this.annotator;
            if (!a) return;
            if (!a.allClipsDone()) {
                const remaining = a.clips.filter(item => !clipDone(item, a.checked)).length;
                this.status(`${remaining} clip(s) remaining before submit`);
                return;
            }
            a.submitBatch();
            this.status('Submitting task…');
        }

    }

    VoiceTrace.emit('READY',()=>({diagnostics:'server results, routes, caption readback',localConsole:true}));
    const voiceController = new VoiceController();
    // =========================================================================
    // INTERACTIVE GAME TUTORIAL MODE (v1.0 · Labour Voice annotation script)
    //   - 14 Complete Visual Quests with dedicated ⭐ MAIN EDITING core levels:
    //       L6: Selecting Hand, Adding, Removing & Swapping Left/Right Hand
    //       L7: Full vs. Partial Update of Left / Right Hand (hand-scoped edits!)
    //       L8: Going to a Specific Position (hand start/end, before/after word, insert)
    //   - Runs automatically once per PC when completedRev < TUTORIAL_REVISION
    //   - Stays OFF after completion until TUTORIAL_REVISION is bumped in a new
    //     version (or the annotator clicks "🎮 Tutorial" / says "start tutorial")
    // =========================================================================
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
                { cmd: 'in left hand remove [X] / append to left hand', desc: 'PARTIAL cut or extend inside Left Hand while keeping the rest intact', try: { kind: 'voice', value: 'In left hand remove on the table' } }
            ],
            sandboxCaption: 'Left hand: The left hand holds a white paper over a bowl on the table.\nRight hand: The right hand folds a white paper on the table.',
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
            this.autoTriggeredThisPage = false;
            this.sandbox = null;
            this.root = null;
            this.spotlightEl = null;
            this.cardEl = null;
            this.resizeHandler = () => this._positionSpotlight();
            this.keyHandler = event => this._onKey(event);
        }

        shouldAutoRun() {
            return TUTORIAL_AUTO_RUN && !this.autoTriggeredThisPage && tutorialCompletedRev() < TUTORIAL_REVISION;
        }

        maybeAutoStart(annotator) {
            if (!annotator || this.active || !this.shouldAutoRun()) return;
            this.autoTriggeredThisPage = true;
            setTimeout(() => {
                if (this.active || !annotator.root?.isConnected || tutorialCompletedRev() >= TUTORIAL_REVISION) return;
                this.open(annotator, { startAt: 0, autoStarted: true });
            }, 650);
        }

        open(annotator, { startAt = 0 } = {}) {
            this.annotator = annotator || workspace || null;
            if (this.annotator) {
                this.annotator.pause();
                this.annotator.showPanel(null, { restoreFocus: false });
            }
            this.active = true;
            this.finished = false;
            this.levelIndex = Math.max(0, Math.min(TUTORIAL_LEVELS.length - 1, startAt));
            this._mount();
            this._loadLevel(this.levelIndex);
            window.addEventListener('resize', this.resizeHandler);
            document.addEventListener('keydown', this.keyHandler, true);
            this.root.hidden = false;
            this._positionSpotlight();
        }

        close({ markDone = false } = {}) {
            if (!this.active) return;
            voiceController.endPushToTalk('blur');
            this.active = false;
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
                            <button type="button" class="la-tut-btn" data-tut-skip title="Mark tutorial complete so it will not auto-open until a future update">Skip &amp; Don't Show Again</button>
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
                    try { micBtn.setPointerCapture(event.pointerId); } catch {}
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
                if (event.target.closest('[data-tut-skip]')) { this.close({ markDone: true }); return; }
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
... [truncated for diff preview]