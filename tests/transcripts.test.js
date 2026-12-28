'use strict';
// Runs background.js with a fake chrome: videos saved from a phone, read in a background tab.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const VIDEO = { id: 5, video_id: 'dQw4w9WgXcQ' };

function area(data) {
  return {
    data,
    get: async (keys) => Object.fromEntries([].concat(keys).filter((k) => k in data).map((k) => [k, data[k]])),
    set: async (values) => { Object.assign(data, values); },
    remove: async (keys) => { for (const k of [].concat(keys)) delete data[k]; },
  };
}

function startWorker({ on = true, allowed = true, videos = [VIDEO], read, leftTab, refuse } = {}) {
  const listeners = {};
  const event = (name) => ({ addListener: (fn) => { listeners[name] = fn; } });
  const known = (names, rest) => new Proxy(rest, { get: (target, key) => (key in target ? target[key] : event(`${names}.${String(key)}`)) });
  const sent = [];
  const tabs = { opened: [], closed: [], muted: [] };
  const alarms = {};
  const context = vm.createContext({
    console: { warn: () => {} }, URL, URLSearchParams, AbortSignal, setTimeout, clearTimeout, TypeError, atob,
    fetch: async (url, init = {}) => {
      sent.push([init.method || 'GET', new URL(url).pathname, init.body && JSON.parse(init.body)]);
      const status = init.method === 'PUT' && new URL(url).pathname.includes(`/${refuse}/`) ? 404 : 200;
      return { status, ok: status === 200, headers: new Map(), json: async () => ({ videos }) };
    },
  });
  context.self = context;
  context.importScripts = (...files) => files.forEach((file) => vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), context));
  const accessToken = `h.${Buffer.from(JSON.stringify({ exp: Date.now() / 1000 + 3600 })).toString('base64')}.s`;
  context.chrome = {
    runtime: known('runtime', { id: 'x', getURL: () => 'chrome-extension://x/', sendMessage: async () => {} }),
    storage: {
      local: area({ refreshToken: 'r', userId: '1', ...(on ? { phoneTranscripts: true } : {}) }),
      session: area({ accessToken, ...(leftTab ? { transcriptTab: leftTab } : {}) }),
      onChanged: event('storage.onChanged'),
    },
    alarms: known('alarms', {
      get: async (name) => alarms[name], create: async (name, when) => { alarms[name] = when; }, clear: async (name) => { delete alarms[name]; },
    }),
    notifications: known('notifications', {}),
    contextMenus: known('contextMenus', {}),
    bookmarks: known('bookmarks', {}),
    permissions: known('permissions', { contains: async () => allowed }),
    tabs: {
      create: async ({ url, active }) => { tabs.opened.push([url, active]); return { id: 9 }; },
      update: async (id, { muted }) => { tabs.muted.push([id, muted]); },
      get: async () => ({ status: 'complete' }),
      remove: async (id) => { tabs.closed.push(id); },
    },
    scripting: { getRegisteredContentScripts: async () => [], executeScript: async () => [{ result: await read() }] },
  };
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8'), context);
  const settle = () => new Promise((resolve) => { setTimeout(resolve, 30); });
  return {
    sent, tabs, alarms, local: context.chrome.storage.local.data,
    ring: async () => { listeners['alarms.onAlarm']({ name: 'fuze-transcripts' }); await settle(); },
    startup: async () => { listeners['runtime.onStartup'](); await settle(); },
    changed: async () => { listeners['storage.onChanged']({ phoneTranscripts: {} }, 'local'); await settle(); },
  };
}

const page = (transcript) => async () => ({ captured: { text: 'Git', ...(transcript ? { transcript } : {}) } });

test('a waiting video is read in a muted background tab, which is closed again', async () => {
  const worker = startWorker({ read: page('0:00 hi') });
  await worker.ring();
  assert.deepEqual(worker.tabs, { opened: [['https://www.youtube.com/watch?v=dQw4w9WgXcQ', false]], muted: [[9, true]], closed: [9] });
  assert.deepEqual(worker.sent.at(-1), ['PUT', '/api/bookmarks/5/transcript', { transcript: '0:00 hi' }]);
});

test('a video without a transcript is reported, so the server reads it another way', async () => {
  const worker = startWorker({ read: page('') });
  await worker.ring();
  assert.deepEqual(worker.sent.at(-1)[2], { transcript: '' });
});

test('a page that could not be read is not reported, and its tab is closed', async () => {
  const worker = startWorker({ read: async () => { throw new Error('Frame with ID 0 was removed.'); } });
  await worker.ring();
  assert.deepEqual(worker.sent.map(([method]) => method), ['GET']);
  assert.deepEqual(worker.tabs.closed, [9]);
});

test('nothing happens unless the user turned it on and YouTube access is still granted', async () => {
  for (const options of [{ on: false }, { allowed: false }]) {
    const worker = startWorker({ ...options, read: page('0:00 hi') });
    await worker.ring();
    assert.deepEqual([worker.sent, worker.tabs.opened], [[], []]);
  }
});

test('one video the server refuses does not hold up the next', async () => {
  const worker = startWorker({ videos: [VIDEO, { id: 6, video_id: 'CzAOU3px0l0' }], refuse: 5, read: page('0:00 hi') });
  await worker.ring();
  assert.deepEqual(worker.sent.map((request) => request[1]).slice(1), ['/api/bookmarks/5/transcript', '/api/bookmarks/6/transcript']);
});

test('an id that is not a video id opens nothing', async () => {
  const worker = startWorker({ videos: [{ id: 5, video_id: '../redirect?q=' }], read: page('0:00 hi') });
  await worker.ring();
  assert.deepEqual(worker.tabs.opened, []);
});

test('a tab left open when Chrome stopped the worker is closed', async () => {
  const worker = startWorker({ videos: [], leftTab: 77 });
  await worker.ring();
  assert.deepEqual(worker.tabs.closed, [77]);
});

test('turning it on asks for videos at once, and turning it off does not', async () => {
  const worker = startWorker({ read: page('0:00 hi') });
  await worker.changed();
  assert.deepEqual(worker.sent.map((request) => request[1]), ['/api/bookmarks/videos-for-browser', '/api/bookmarks/5/transcript']);
  worker.local.phoneTranscripts = false;
  await worker.changed();
  assert.equal(worker.sent.length, 2);
});

test('a check that is due while another runs does not close its tab', async () => {
  let finish;
  const worker = startWorker({ read: () => new Promise((resolve) => { finish = resolve; }) });
  await worker.changed();
  await worker.ring();
  assert.deepEqual([worker.tabs.opened.length, worker.tabs.closed], [1, []]);
  finish({ captured: { text: 'Git', transcript: '0:00 hi' } });
  await worker.ring();
  assert.deepEqual(worker.sent.filter(([method]) => method === 'PUT').length, 1);
  await worker.ring();
  assert.equal(worker.tabs.opened.length, 2);
});

test('the half-hourly check follows the setting', async () => {
  const worker = startWorker();
  await worker.startup();
  assert.equal(worker.alarms['fuze-transcripts'].periodInMinutes, 30);
  delete worker.local.phoneTranscripts;
  await worker.changed();
  assert.deepEqual(worker.alarms, {});
});
