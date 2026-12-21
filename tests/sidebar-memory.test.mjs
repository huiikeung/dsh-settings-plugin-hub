/**
 * 主侧栏「取消固定」记忆（浏览器本地持久化）的行为测试。
 *
 * 覆盖的是真正会被浏览器执行的产物 lib/client.js（经 load-client.mjs 的 vm 装载），
 * 配一个假的 localStorage 与一个复刻官方 createPanelPins 语义的 pin store：
 * 官方 setPinned 的规则是「id === 'plugins' 或 pinned !== current.includes(id) 时直接 return」，
 * 也就是只有「目标状态与当前状态相反」时才真正改集合 —— 假 store 必须一致，
 * 否则回放会被静默吞掉（这正是第一版测试写反后暴露的问题）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadClientBundle } from './load-client.mjs';

const KEY_ON = 'dsh-settings-plugin-hub:sidebar-memory-enabled';
const KEY_LIST = 'dsh-settings-plugin-hub:sidebar-unpinned';

function makeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
  };
}

function makePins() {
  let unpinned = [];
  const subs = new Set();
  return {
    face: {
      setPinned: (id, pinned) => {
        if (id === 'plugins') return;
        const has = unpinned.includes(id);
        if (pinned !== has) return;
        unpinned = pinned ? unpinned.filter((x) => x !== id) : [...unpinned, id];
        subs.forEach((fn) => { try { fn(); } catch { /* 订阅者异常不影响 store */ } });
      },
      hooks: {
        entryPins: {
          getSnapshot: () => unpinned,
          subscribe: (fn) => { subs.add(fn); return () => subs.delete(fn); },
        },
      },
    },
    raw: () => unpinned.slice(),
  };
}

function mount(storage, pins) {
  const { exports } = loadClientBundle({ window: { localStorage: storage } });
  const entry = { options: { id: 'sidebar' }, inject: () => pins.face };
  const cleanups = [];
  const scope = {
    slots: {
      entriesOfSlot: (name) => (name === 'sidebar' ? [entry] : []),
      entries: (name) => (name === 'sidebar' ? [entry] : []),
      inject: () => () => {},
      register: () => () => {},
      subscribe: () => () => {},
    },
    effect: (fn) => { cleanups.push(fn()); },
  };
  exports.apply({ inject: (deps, fn) => fn(scope), effect: (fn) => { cleanups.push(fn()); } });
  return { api: exports.__internals, cleanups };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const readList = (storage) => JSON.parse(storage.getItem(KEY_LIST) || '[]');

test('默认开关为开，且启动时回放已保存的取消固定', async () => {
  const storage = makeStorage({ [KEY_LIST]: JSON.stringify(['media-desk']) });
  const pins = makePins();
  const { api } = mount(storage, pins);
  await sleep(120);
  assert.equal(api.memReadEnabled(), true);
  assert.ok(pins.raw().includes('media-desk'), '保存的取消固定应被回放：' + JSON.stringify(pins.raw()));
});

test('在主侧栏再取消固定一个面板后，防抖写回本地存储', async () => {
  const storage = makeStorage({ [KEY_LIST]: JSON.stringify(['media-desk']) });
  const pins = makePins();
  mount(storage, pins);
  await sleep(120);
  pins.face.setPinned('guizang-design', false);
  await sleep(500);
  const saved = readList(storage);
  assert.ok(saved.includes('media-desk') && saved.includes('guizang-design'), JSON.stringify(saved));
});

test('关掉开关后清空记录，且不再写入', async () => {
  const storage = makeStorage({ [KEY_LIST]: JSON.stringify(['media-desk']) });
  const pins = makePins();
  const { api } = mount(storage, pins);
  await sleep(120);
  api.memSetEnabled(false);
  assert.equal(storage.getItem(KEY_ON), '0');
  assert.deepEqual(readList(storage), []);
  pins.face.setPinned('dsh-context', false);
  await sleep(500);
  assert.deepEqual(readList(storage), [], '关闭后不应再写');
});

test('重新打开开关时立刻保存当前的取消固定状态', async () => {
  const storage = makeStorage({ [KEY_LIST]: JSON.stringify(['media-desk']) });
  const pins = makePins();
  const { api } = mount(storage, pins);
  await sleep(120);
  api.memSetEnabled(false);
  pins.face.setPinned('dsh-context', false);
  await sleep(400);
  api.memSetEnabled(true);
  const saved = readList(storage);
  assert.ok(saved.includes('media-desk') && saved.includes('dsh-context'), JSON.stringify(saved));
});

test('开关关闭时启动不回放', async () => {
  const storage = makeStorage({ [KEY_ON]: '0', [KEY_LIST]: JSON.stringify(['media-desk']) });
  const pins = makePins();
  mount(storage, pins);
  await sleep(120);
  assert.deepEqual(pins.raw(), []);
});

test('卸载（dispose）后不再写存储', async () => {
  const storage = makeStorage({});
  const pins = makePins();
  const { cleanups } = mount(storage, pins);
  await sleep(120);
  cleanups.forEach((fn) => { if (typeof fn === 'function') fn(); });
  pins.face.setPinned('mcp-connector', false);
  await sleep(500);
  assert.deepEqual(readList(storage), []);
});

test('本地存储里的脏数据不会让插件抛错', async () => {
  const storage = makeStorage({ [KEY_LIST]: '{not json' });
  const pins = makePins();
  await assert.doesNotReject(async () => {
    mount(storage, pins);
    await sleep(120);
  });
});

test('normalizeUnpinned 去重、修剪空白并丢弃 plugins', () => {
  const storage = makeStorage({});
  const pins = makePins();
  const { api } = mount(storage, pins);
  // 产物跑在 vm realm 里，返回的数组原型与本 realm 不同，strict deepEqual 会误判；
  // 先摊成本 realm 的数组再比。
  const normalized = [...api.normalizeUnpinned(['a', 'a', 'plugins', '  b  ', 42, ''])];
  assert.deepEqual(normalized, ['a', 'b']);
});
