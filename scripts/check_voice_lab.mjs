// Optional browser integration test. Uses an isolated Chrome profile and a
// synthetic WAV as the microphone; it never opens the computer's real mic.
import {spawn} from 'node:child_process';
import {readFile, writeFile, mkdir} from 'node:fs/promises';
import path from 'node:path';

const base = process.argv[2] || 'http://127.0.0.1:19765';
const chrome = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const root = path.resolve('.');
const reportDir = path.join(root, 'reports');
const profileDir = path.join(root, '.cache', `voice-lab-browser-${Date.now()}`);
await mkdir(profileDir, {recursive: true}); await mkdir(reportDir, {recursive: true});
const env = await readFile(path.join(root, '.env'), 'utf8');
const key = process.env.VOICEPROCESSOR_API_KEY || env.match(/^VOICEPROCESSOR_API_KEY=(.+)$/m)?.[1].trim().replace(/^['"]|['"]$/g, '');
if (!key) throw new Error('Set VOICEPROCESSOR_API_KEY or create .env before testing');
const speaker = `ui_test_${Date.now()}`;
const audioFile = path.join(root, 'reports', 'samples', 'commands.wav');
const browserProcess = spawn(chrome, [
  '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profileDir}`,
  '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-sync',
  '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
  `--use-file-for-fake-audio-capture=${audioFile}`, '--autoplay-policy=no-user-gesture-required',
  'about:blank'
], {windowsHide: true, stdio: 'ignore'});
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
let socket, id = 0;
const pending = new Map(), errors = [], checks = [];
let enrolled = false;
async function call(method, params = {}) {
  const requestId = ++id;
  const result = new Promise((resolve, reject) => pending.set(requestId, {resolve, reject}));
  socket.send(JSON.stringify({id: requestId, method, params}));
  return result;
}
async function evaluate(expression) {
  const result = await call('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true});
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
  return result.result.value;
}
async function wait(expression, label, timeout = 25000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await evaluate(expression);
    if (value) return value;
    await pause(100);
  }
  const visible = await evaluate('document.body.innerText');
  throw new Error(`${label} timed out. Visible page: ${visible}`);
}
async function check(label, expression) {
  const value = await evaluate(expression);
  if (!value) throw new Error(`Failed: ${label}`);
  checks.push(label); console.log(`PASS ${label}`);
}
try {
  let port;
  for (let attempt = 0; attempt < 100; attempt++) {
    try { port = (await readFile(path.join(profileDir, 'DevToolsActivePort'), 'utf8')).split('\n')[0]; break; }
    catch { await pause(100); }
  }
  if (!port) throw new Error('Isolated Chrome did not start');
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const target = targets.find(item => item.type === 'page');
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  socket.onmessage = ({data}) => {
    const message = JSON.parse(data);
    if (message.id) {
      const waiter = pending.get(message.id); pending.delete(message.id);
      if (message.error) waiter?.reject(new Error(message.error.message)); else waiter?.resolve(message.result);
    } else if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.text);
  };
  await call('Page.enable'); await call('Runtime.enable');
  await call('Emulation.setDeviceMetricsOverride', {width: 1440, height: 1120, deviceScaleFactor: 1, mobile: false});
  await call('Page.navigate', {url: `${base}/test`});
  await wait("document.getElementById('server-status')?.textContent === 'Server ready'", 'Server ready');
  await check('test page loads without credentials', "document.querySelector('h1').textContent === 'Your voice. Understood.' && document.getElementById('api-key').value === ''");
  await evaluate(`document.getElementById('api-key').value = ${JSON.stringify(key)}; document.getElementById('connect-form').requestSubmit();`);
  await wait("!document.getElementById('listen-button').disabled", 'Authenticated connection');
  checks.push('authenticated server connection');
  await evaluate("document.getElementById('text-command').value='in left hand replace cup with mug'; document.getElementById('text-form').requestSubmit();");
  await wait("document.getElementById('text-result').textContent.includes('replace_text')", 'Text interpretation');
  await check('text interpretation extracts hand and replacement', "JSON.parse(document.getElementById('text-result').textContent).entities.hand === 'left' && JSON.parse(document.getElementById('text-result').textContent).entities.value === 'mug'");
  await wait("!document.getElementById('enroll-button').disabled", 'Controls ready');
  await evaluate(`document.getElementById('speaker-id').value=${JSON.stringify(speaker)}; document.getElementById('enroll-button').click();`);
  await wait("document.getElementById('mic-status').textContent === 'Get ready'", 'Guided enrollment preparation');
  await evaluate("document.getElementById('cancel-enroll').click()");
  await wait("document.getElementById('mic-status').textContent === 'Microphone off' && !document.getElementById('enroll-button').disabled", 'Enrollment pause cleanup');
  await check('guided enrollment can pause without saving', "document.getElementById('notice').textContent.includes('Enrollment paused') && document.getElementById('take-status-0').textContent === 'Not recorded'");
  // Inject one failed quality response to verify that the previous good take
  // survives. All other takes use the real backend and synthetic microphone.
  await evaluate(`window.originalEnrollmentFetch = window.fetch; window.enrollmentCheckCount = 0;
    window.fetch = (...args) => {
      if (String(args[0]).endsWith('/speakers/reference/check') && ++window.enrollmentCheckCount === 2)
        return Promise.resolve(new Response(JSON.stringify({accepted:false,issues:['Test recording is too quiet.']}), {headers:{'Content-Type':'application/json'}}));
      return window.originalEnrollmentFetch(...args);
    }; document.getElementById('enroll-button').click();`);
  await wait("document.getElementById('notice').textContent.includes('Earlier accepted phrases are kept')", 'Quality retry feedback', 30000);
  await wait("!document.getElementById('enroll-button').disabled", 'Quality retry cleanup');
  await check('failed take preserves the earlier accepted phrase', "document.getElementById('take-status-0').textContent.includes('Accepted') && document.getElementById('take-status-1').textContent.includes('Try this phrase again') && document.getElementById('enroll-button').textContent === 'Continue enrollment'");
  await evaluate("document.getElementById('enroll-button').click()");
  await wait("document.getElementById('notice').textContent.includes('Voice enrolled as')", 'Guided three-phrase microphone enrollment', 50000);
  enrolled = true;
  await evaluate("window.fetch = window.originalEnrollmentFetch");
  await check('reference microphone recording can be played back', "!document.getElementById('reference-player').hidden && document.getElementById('reference-player').src.startsWith('blob:')");
  await check('three guided takes pass quality checks and are saved together', "[0,1,2].every(i => document.getElementById('take-status-'+i).textContent.includes('Accepted')) && document.getElementById('enrollment-quality').textContent.includes('3 recordings')");
  await evaluate("document.querySelector('[data-retake=\"1\"]').click()");
  await wait("document.getElementById('mic-status').textContent === 'Recording phrase 2'", 'Individual retake starts');
  await wait("document.getElementById('notice').textContent.includes('Voice enrolled as')", 'Individual retake save', 25000);
  await check('individual retake keeps the other two recordings', "[0,1,2].every(i => document.getElementById('take-status-'+i).textContent.includes('Accepted')) && document.getElementById('enrollment-quality').textContent.includes('3 recordings')");
  await evaluate("document.getElementById('speaker-filter').checked=false; document.getElementById('keep-diagnostic').checked=true; document.getElementById('expected-phrase').value='next clip'; document.getElementById('listen-button').click();");
  await wait("document.getElementById('mic-status').textContent === 'Listening'", 'Continuous microphone start');
  await wait("Number(document.getElementById('result-count').textContent) >= 2", 'Continuous transcript results');
  await check('microphone produces streaming partials and final results', "document.getElementById('event-log').textContent.includes('partial_transcript') && document.getElementById('history').textContent.length > 50");
  await check('spoken commands produce annotation intents', "document.getElementById('history').textContent.includes('next_clip') && document.getElementById('history').textContent.includes('select_hand')");
  await evaluate("document.getElementById('stop-button').click()");
  await wait("document.getElementById('mic-status').textContent === 'Microphone off' && !document.getElementById('listen-button').disabled", 'Microphone stop cleanup');
  await check('optional diagnostic audio is available locally after stopping', "!document.getElementById('diagnostic-player').hidden && document.getElementById('diagnostic-download').href.startsWith('blob:')");
  await evaluate("document.getElementById('speaker-filter').checked=true; document.getElementById('listen-button').click();");
  await wait("document.getElementById('mic-status').textContent === 'Listening'", 'Filtered microphone start');
  await wait("document.getElementById('event-log').textContent.includes('\"matched\":true')", 'Speaker verification');
  checks.push('enrolled synthetic voice is accepted');
  await evaluate("document.getElementById('stop-button').click()");
  await wait("document.getElementById('mic-status').textContent === 'Microphone off' && !document.getElementById('listen-button').disabled", 'Filtered microphone cleanup');
  await evaluate("document.getElementById('speaker-filter').checked=false");
  const before = await evaluate("Number(document.getElementById('result-count').textContent)");
  const documentTree = await call('DOM.getDocument');
  const upload = await call('DOM.querySelector', {nodeId: documentTree.root.nodeId, selector: '#test-file'});
  await call('DOM.setFileInputFiles', {nodeId: upload.nodeId, files: [audioFile]});
  await wait(`Number(document.getElementById('result-count').textContent) > ${before}`, 'WAV processing');
  await check('WAV results and export control are available', "document.getElementById('history').textContent.includes('WAV upload') && !document.getElementById('export-button').disabled");
  await wait("!document.getElementById('test-file').disabled", 'WAV processing complete');
  await check('WAV hand-edit command extracts an actionable intent', "document.getElementById('history').textContent.includes('hand_field_edit')");
  const shot = await call('Page.captureScreenshot', {format: 'png', captureBeyondViewport: false});
  await writeFile(path.join(reportDir, 'voice-lab-desktop.png'), Buffer.from(shot.data, 'base64'));
  await call('Emulation.setDeviceMetricsOverride', {width: 390, height: 844, deviceScaleFactor: 1, mobile: true});
  await check('mobile layout has no horizontal overflow', 'document.documentElement.scrollWidth <= window.innerWidth');
  const mobile = await call('Page.captureScreenshot', {format: 'png', captureBeyondViewport: false});
  await writeFile(path.join(reportDir, 'voice-lab-mobile.png'), Buffer.from(mobile.data, 'base64'));
  if (errors.length) throw new Error(`Browser JavaScript errors: ${errors.join('; ')}`);
  await writeFile(path.join(reportDir, 'voice-lab-browser.json'), JSON.stringify({passed: true, checks, errors, synthetic_audio: true}, null, 2));
  console.log(`Browser checks passed (${checks.length}); screenshots saved to reports/`);
} finally {
  if (enrolled) {
    await fetch(`${base}/speakers/${speaker}`, {method: 'DELETE', headers: {Authorization: `Bearer ${key}`}}).catch(() => {});
  }
  if (socket?.readyState === WebSocket.OPEN) {
    await call('Browser.close').catch(() => {});
    socket.close();
  }
  browserProcess.kill();
}
