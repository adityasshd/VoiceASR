import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

const load = file => readFile(new URL('../' + file, import.meta.url), 'utf8');
const main = await load('TargetJS.v1.1.6.js');
const companion = await load('TargetJS.tutorial.user.js');
const block = (start, end) => main.slice(main.indexOf(start), main.indexOf(end, main.indexOf(start)));
const host = [
  'let practice = null;',
  block('    const SHORTCUT_STORAGE =', '    const FULLSCREEN_KEY ='),
  block('    function setText(', '    function taskIdentity('),
  block('    const CAPTION_ACTIONS = [', '    const VoicePersonalMemory ='),
  block('    const VoiceErrorFlow =', '    function localPrefGet('),
  block('    function offerPracticeHost()', '    class Annotator {'),
  '({get practice() {return practice;}, route: VoiceCommandRouter.route});'
].join('\n');

function element() {
  const children = new Map();
  return Object.assign(new EventTarget(), {
    isConnected: true, style: {}, dataset: {}, append(child) { this.child = child; },
    setAttribute() {},
    getBoundingClientRect() { return {width: 10, height: 10, left: 0, top: 0}; },
    querySelector(selector) {
      if (selector === '[data-practice-launcher]') return this.child ?? null;
      if (!children.has(selector)) children.set(selector, element());
      return children.get(selector);
    }
  });
}

function setup() {
  const document = Object.assign(new EventTarget(), {head: element(), body: element(), createElement: element});
  const workspace = {ui: element(), pause() {}, showPanel() {}, message() {}};
  const voiceController = {volumeGuard: {maxDb: -15}, invalidateVoiceInput() { this.invalidations++; }, invalidations: 0};
  const context = {document, CustomEvent, window: new EventTarget(), storage: () => null};
  return {
    document, workspace, voiceController,
    installMain: () => vm.runInNewContext(host, {...context, workspace, voiceController, VOICE_DEBUG: false,
      SPEEDS: [0.5, 1, 2], VOICE_MAX_DB_DEFAULT: -15}),
    installCompanion: () => vm.runInNewContext(
      companion.replace('    const tutorialManager =', '    globalThis.levels = TUTORIAL_LEVELS;\n    const tutorialManager ='),
      context
    ),
    get levels() { return context.levels; }
  };
}

test('main script alone installs no tutorial, styles, or launcher', () => {
  const env = setup();
  assert.equal(env.installMain().practice, null);
  assert.equal(env.document.head.child, undefined);
  assert.equal(env.workspace.ui.querySelector('.la-toolbar').child, undefined);
  assert.doesNotMatch(main, /TUTORIAL_LEVELS|class TutorialManager|\.la-tut-|maybeAutoStart/);
});

for (const companionFirst of [false, true]) {
  test('optional tutorial connects with ' + (companionFirst ? 'companion' : 'host') + ' first', () => {
    const env = setup();
    if (companionFirst) env.installCompanion();
    const api = env.installMain();
    if (!companionFirst) env.installCompanion();
    const practice = api.practice;
    assert.equal(practice.active, false);
    assert.equal(env.document.head.child.id, 'labour-practice-style');
    assert.equal(env.document.body.child, undefined);
    const button = env.workspace.ui.querySelector('.la-toolbar').child;
    button.dispatchEvent(new Event('click'));
    assert.equal(practice.active, true);
    assert.equal(env.document.body.child.hidden, false);
    assert.equal(env.voiceController.invalidations, 1);
    for (let level = 0; level < 14; level++) {
      practice._loadLevel(level);
      assert.match(practice.root.querySelector('.la-tut-level-pill').textContent, /\/ 14/);
      for (const card of env.levels[level].cards) {
        practice._resetSandbox();
        assert.doesNotThrow(() => practice._runSimulation(card.try), card.cmd);
      }
    }
    practice._loadLevel(6);
    const previous = practice.getSandboxCaption();
    practice.onVoiceUtterance({text: 'reverse right hand action'});
    assert.equal(practice.getSandboxCaption(), previous.replace('folds', 'unfolds'));
    practice.onVoiceUtterance({text: 'undo'});
    assert.equal(practice.getSandboxCaption(), previous);
    practice.close();
    assert.equal(practice.active, false);
    assert.equal(practice.root.hidden, true);
    assert.equal(env.voiceController.invalidations, 2);
    api.route('start tutorial', {mode: 'COMMAND', annotator: env.workspace});
    assert.equal(practice.active, true);
    practice.close();
  });
}
