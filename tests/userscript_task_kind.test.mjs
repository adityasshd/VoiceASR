import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../TargetJS.js', import.meta.url), 'utf8');
const start = source.indexOf('    const OVERVIEW_CACHE = ');
const end = source.indexOf('    function syncEvent(record)', start);
assert.ok(start > 0 && end > start, 'task-kind block bounds must be present in TargetJS.js');

function createHarness() {
  let now = 1_700_000_000_000;
  const localMap = new Map();
  const sessionMap = new Map();
  let statusText = 'Labeling';
  let statusClasses = [];
  let dailyRenders = 0;

  const pageWindow = {
    fetch: async () => {
      throw new Error('unexpected network fetch');
    },
    XMLHttpRequest: class FakeXHR {
      open() {}
      send() {}
      addEventListener() {}
    }
  };

  const context = {
    URL,
    Date: {
      now: () => now
    },
    location: {
      origin: 'http://120.79.192.226',
      href: 'http://120.79.192.226/workspace/label',
      pathname: '/workspace/label'
    },
    document: {
      visibilityState: 'visible',
      hasFocus: () => true
    },
    unsafeWindow: pageWindow,
    workspace: {
      renderDaily() {
        dailyRenders++;
      }
    },
    BATCH_CACHE: 'labour.annotator.batch-cache.v1',
    storage(key, value) {
      if (value === undefined) return localMap.get(key) ?? null;
      if (value === null) localMap.delete(key);
      else localMap.set(key, String(value));
      return null;
    },
    session(key, value) {
      if (value === undefined) return sessionMap.get(key) ?? null;
      if (value === null) sessionMap.delete(key);
      else sessionMap.set(key, String(value));
      return null;
    },
    readJSON(key, fallback) {
      try {
        const raw = localMap.get(key);
        return raw ? JSON.parse(raw) : fallback;
      } catch {
        return fallback;
      }
    },
    explicitId(value) {
      return (typeof value === 'string' || typeof value === 'number') && String(value).trim()
        ? String(value).trim()
        : null;
    },
    platformAccount: () => 'SSHD-Annotator1',
    batchCache() {
      const raw = localMap.get('labour.annotator.batch-cache.v1');
      return raw ? JSON.parse(raw) : { batches: {} };
    },
    batchForTask(id, cache, account) {
      if (!id) return null;
      const matches = Object.values(cache.batches || {}).filter(b => Object.hasOwn(b.tasks || {}, id));
      const current = matches.filter(b => account && b.tasks[id].platform_account === account);
      return (current.length ? current : matches)[0] || null;
    },
    taskDescriptor: () => ({
      platform_account: 'SSHD-Annotator1',
      assigned_task_id: 'session_WoJbQltrZ7Q7Tc_00019_task_0',
      batch_id: 'ab_6bcf3a5894704d8593ec09e6c9e727e8',
      key: 'assigned:session_WoJbQltrZ7Q7Tc_00019_task_0'
    })
  };

  // Patch workspaceStatus target via instance.root
  const instance = {
    identity: 'task-0',
    root: {
      closest: () => ({
        querySelector: selector => {
          if (selector !== '.workspace-meta-item .status-tag') return null;
          return {
            textContent: statusText,
            classList: {
              contains: cls => statusClasses.includes(cls)
            }
          };
        }
      })
    }
  };

  vm.runInNewContext(
    source.slice(start, end) +
      '\nthis.__api = { ingestTaskOverviewPayload, installTaskOverviewHooks, syncTaskEvidence, syncTaskKind, syncClock, invalidateTaskTracking, overviewTaskEntry, hasNewLatch };',
    context
  );

  return {
    api: context.__api,
    instance,
    pageWindow,
    localMap,
    sessionMap,
    setStatus(text, classes = []) {
      statusText = text;
      statusClasses = classes;
    },
    advance(ms) {
      now += ms;
    },
    get dailyRenders() {
      return dailyRenders;
    },
    currentTask() {
      return context.taskDescriptor();
    }
  };
}

test('mid-task flip from Labeling to Label Rework keeps task latched as new', () => {
  const h = createHarness();
  h.setStatus('Labeling');
  let clock = h.api.syncClock(h.instance, h.currentTask());
  assert.equal(clock.kind, 'new');
  assert.equal(clock.evidence.source, 'native');

  // Annotator returns a clip for multiple actions -> LABOUR flips DOM badge to Label Rework
  h.advance(1000);
  h.setStatus('Label Rework', ['status-tag-em-rework']);
  clock = h.api.syncClock(h.instance, h.currentTask());
  assert.equal(clock.kind, 'new');
  assert.equal(clock.evidence.source, 'native_latched');
  assert.equal(clock.evidence.native_status, 'Label Rework');
  assert.equal(clock.seconds, 0);
  assert.equal(h.api.syncTaskKind(h.instance, h.currentTask()), 'new');

  // Even after advancing 430s, rework_seconds remains 0
  for (let i = 0; i < 10; i++) {
    h.advance(1000);
    clock = h.api.syncClock(h.instance, h.currentTask());
  }
  assert.equal(clock.kind, 'new');
  assert.equal(clock.seconds, 0);
});

test('reloaded workspace preserves new classification via session latch even when DOM starts as Label Rework', () => {
  const h = createHarness();
  h.setStatus('Label Assigned');
  h.api.syncClock(h.instance, h.currentTask());

  // Simulate full workspace remount / new Annotator instance with no memory syncClock
  delete h.instance.syncClock;
  h.setStatus('Label Rework', ['status-tag-em-rework']);
  const clock = h.api.syncClock(h.instance, h.currentTask());
  assert.equal(clock.kind, 'new');
  assert.equal(clock.evidence.source, 'native_latched');
});

test('overview API payload with prior_return_count === 0 overrides Label Rework badge even without latch', () => {
  const h = createHarness();
  h.api.ingestTaskOverviewPayload({
    total: 1,
    items: [
      {
        task_desensitize_id: 'session_WoJbQltrZ7Q7Tc_00019_task_0',
        assignment_batch_id: 'ab_6bcf3a5894704d8593ec09e6c9e727e8',
        status: 'labeling',
        prior_return_count: 0,
        review_failed: false,
        auditor_wrong_action_count: 0,
        flagged_actions: 3
      }
    ]
  });

  h.setStatus('Label Rework', ['status-tag-em-rework']);
  const clock = h.api.syncClock(h.instance, h.currentTask());
  assert.equal(clock.kind, 'new');
  assert.equal(clock.evidence.source, 'overview_verified');
  assert.equal(h.api.syncTaskKind(h.instance, h.currentTask()), 'new');
});

test('genuine rework via overview API overrides any stale latch and counts rework_seconds', () => {
  const h = createHarness();
  h.setStatus('Labeling');
  let clock = h.api.syncClock(h.instance, h.currentTask());
  assert.equal(clock.kind, 'new');

  // Later returned by leader/auditor -> prior_return_count > 0
  h.api.ingestTaskOverviewPayload({
    items: [
      {
        task_desensitize_id: 'session_WoJbQltrZ7Q7Tc_00019_task_0',
        assignment_batch_id: 'ab_6bcf3a5894704d8593ec09e6c9e727e8',
        status: 'label_rework',
        prior_return_count: 1,
        review_failed: true,
        auditor_wrong_action_count: 0,
        flagged_actions: 1
      }
    ]
  });

  h.setStatus('Label Rework', ['status-tag-em-rework']);
  h.advance(1500);
  clock = h.api.syncClock(h.instance, h.currentTask());
  assert.equal(clock.kind, 'rework');
  assert.equal(clock.evidence.source, 'overview');
  assert.equal(h.api.hasNewLatch('SSHD-Annotator1', h.currentTask().key), false);
});

test('genuine rework without overview cache or prior new latch classifies as rework', () => {
  const h = createHarness();
  h.setStatus('Label Rework', ['status-tag-em-rework']);
  let clock = h.api.syncClock(h.instance, h.currentTask());
  assert.equal(clock.kind, 'rework');
  assert.equal(clock.evidence.source, 'native');

  h.advance(1500);
  clock = h.api.syncClock(h.instance, h.currentTask());
  assert.equal(clock.seconds, 1.5);
});

test('invalidateTaskTracking clears latch and overview cache on submission so later rework starts fresh', () => {
  const h = createHarness();
  h.api.ingestTaskOverviewPayload({
    items: [
      {
        task_desensitize_id: 'session_WoJbQltrZ7Q7Tc_00019_task_0',
        assignment_batch_id: 'ab_6bcf3a5894704d8593ec09e6c9e727e8',
        status: 'labeling',
        prior_return_count: 0,
        review_failed: false,
        flagged_actions: 3
      }
    ]
  });
  h.setStatus('Labeling');
  h.api.syncClock(h.instance, h.currentTask());
  assert.equal(h.api.hasNewLatch('SSHD-Annotator1', h.currentTask().key), true);

  h.api.invalidateTaskTracking(h.currentTask());
  assert.equal(h.api.hasNewLatch('SSHD-Annotator1', h.currentTask().key), false);
  assert.equal(h.api.overviewTaskEntry(h.currentTask()), null);

  delete h.instance.syncClock;
  h.setStatus('Label Rework', ['status-tag-em-rework']);
  const clock = h.api.syncClock(h.instance, h.currentTask());
  assert.equal(clock.kind, 'rework');
});

test('installTaskOverviewHooks passively captures fetch responses for /api/tasks/assigned/overview', async () => {
  const h = createHarness();
  const payload = {
    total: 1,
    items: [
      {
        task_desensitize_id: 'session_WoJbQltrZ7Q7Tc_00019_task_0',
        assignment_batch_id: 'ab_6bcf3a5894704d8593ec09e6c9e727e8',
        status: 'label_review',
        prior_return_count: 0,
        review_failed: false,
        flagged_actions: 3
      }
    ]
  };
  h.pageWindow.fetch = async () => ({
    ok: true,
    headers: { get: () => 'application/json' },
    clone() {
      return { json: async () => payload };
    }
  });

  h.api.installTaskOverviewHooks();
  await h.pageWindow.fetch('/api/tasks/assigned/overview?page=1&page_size=200');
  await new Promise(resolve => setTimeout(resolve, 0));

  const entry = h.api.overviewTaskEntry(h.currentTask());
  assert.equal(entry.prior_return_count, 0);
  assert.equal(entry.flagged_actions, 3);
  assert.ok(h.dailyRenders >= 1);
});

test('overview cache and session new latch expire before 24h unassignment window (12h TTL)', () => {
  const h = createHarness();
  h.api.ingestTaskOverviewPayload({
    items: [
      {
        task_desensitize_id: 'session_WoJbQltrZ7Q7Tc_00019_task_0',
        assignment_batch_id: 'ab_6bcf3a5894704d8593ec09e6c9e727e8',
        status: 'labeling',
        prior_return_count: 0,
        review_failed: false,
        flagged_actions: 1
      }
    ]
  });
  h.setStatus('Labeling');
  h.api.syncClock(h.instance, h.currentTask());
  assert.equal(h.api.hasNewLatch('SSHD-Annotator1', h.currentTask().key), true);
  assert.ok(h.api.overviewTaskEntry(h.currentTask()));

  // Advance 12h + 1ms (simulating task sitting unassigned ~24h and later returning as rework)
  h.advance(12 * 60 * 60 * 1000 + 1);
  assert.equal(h.api.hasNewLatch('SSHD-Annotator1', h.currentTask().key), false);
  assert.equal(h.api.overviewTaskEntry(h.currentTask()), null);

  delete h.instance.syncClock;
  h.setStatus('Label Rework', ['status-tag-em-rework']);
  const clock = h.api.syncClock(h.instance, h.currentTask());
  assert.equal(clock.kind, 'rework');
  assert.equal(clock.evidence.source, 'native');
});
