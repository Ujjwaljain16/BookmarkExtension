'use strict';
// Runs background.js with a fake chrome and server, and fires the bookmark events Chrome would.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

function area(data) {
  return {
    data,
    get: async (keys) => Object.fromEntries([].concat(keys).filter((k) => k in data).map((k) => [k, data[k]])),
    set: async (values) => { Object.assign(data, values); },
    remove: async (keys) => { for (const k of [].concat(keys)) delete data[k]; },
  };
}

function startWorker({ saved = {} } = {}) {
  const listeners = {};
  const event = (name) => ({ addListener: (fn) => { listeners[name] = fn; } });
  const requests = [];
  const notices = [];
  const json = (status, body) => ({ status, ok: status < 400, headers: new Map(), json: async () => body });
  let nextId = 100;

  const context = vm.createContext({
    console, URL, URLSearchParams, AbortSignal, setTimeout, clearTimeout, TypeError, atob,
    fetch: async (url, init = {}) => {
      const method = init.method || 'GET';
      requests.push(`${method} ${new URL(url).pathname}`);
      if (method === 'POST') {
        const { url: page } = JSON.parse(init.body);
        const wasDuplicate = page in saved;
        saved[page] = saved[page] || (nextId += 1);
        return json(200, { bookmark: { id: saved[page] }, wasDuplicate });
      }
      if (method === 'DELETE') return json(200, {});
      const page = new URL(url).searchParams.get('url');
      return page in saved ? json(200, { bookmark: { id: saved[page] } }) : json(404, {});
    },
  });
  const proxy = (known) => new Proxy(known, { get: (target, key) => (key in target ? target[key] : event(String(key))) });
  context.self = context;
  context.importScripts = (...files) => files.forEach((file) => vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), context));
  context.chrome = {
    runtime: proxy({ id: 'x', getURL: () => 'chrome-extension://x/', sendMessage: async () => {} }),
    storage: {
      local: area({ refreshToken: 'r', userId: '1' }),
      session: area({ accessToken: `h.${Buffer.from(JSON.stringify({ exp: Date.now() / 1000 + 3600 })).toString('base64')}.s` }),
      onChanged: event('storageChanged'),
    },
    alarms: proxy({ create: () => {}, clear: () => {} }),
    notifications: proxy({ create: ({ title }) => notices.push(title) }),
    contextMenus: proxy({ create: () => {}, removeAll: () => {} }),
    permissions: proxy({ contains: async () => false }),
    scripting: { getRegisteredContentScripts: async () => [] },
    bookmarks: {
      get: async () => [{ title: 'Folder' }],
      search: async () => [],
      ...Object.fromEntries(['onCreated', 'onRemoved', 'onImportBegan', 'onImportEnded'].map((n) => [n, event(`bookmarks.${n}`)])),
    },
  };
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8'), context);
  const settle = () => new Promise((resolve) => { setTimeout(resolve, 20); });
  return {
    requests, notices, local: context.chrome.storage.local.data,
    create: async (url) => { listeners['bookmarks.onCreated']('1', { url, title: 'T', parentId: '2' }); await settle(); },
    remove: async (url) => { listeners['bookmarks.onRemoved']('1', { node: { url, title: 'T' } }); await settle(); },
  };
}

test('a bookmark that sync saved goes away with its Chrome bookmark', async () => {
  const worker = startWorker();
  await worker.create('https://example.com/a');
  assert.deepEqual(worker.notices, ['Saved to Fuze']);
  await worker.remove('https://example.com/a');
  assert.ok(worker.requests.includes('DELETE /api/bookmarks/101'), worker.requests.join());
  assert.deepEqual(Object.keys(worker.local).filter((k) => k.startsWith('synced:')), []);
});

test('a page the user had saved in Fuze is never deleted by sync', async () => {
  const worker = startWorker({ saved: { 'https://example.com/mine': 7 } });
  await worker.create('https://example.com/mine'); // bookmarked in Chrome as well
  await worker.remove('https://example.com/mine');
  assert.deepEqual(worker.requests.filter((r) => r.startsWith('DELETE')), []);
  assert.deepEqual(worker.notices, []);
});
