// Behaviour tests for the card, run in Node with small stand-ins for the
// browser objects it uses. No Home Assistant, Radarr, Sonarr or Trakt server is needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../dist/coming-soon-card.js', import.meta.url), 'utf8');

function makeElement() {
  return {
    style: { setProperty() {} },
    classList: { add() {}, remove() {} },
    textContent: '',
    innerHTML: '',
    src: '',
    onload: null,
    onerror: null,
    addEventListener() {},
    querySelector: () => makeElement(),
    querySelectorAll: () => [],
    appendChild() {},
    remove() {},
  };
}

function loadCard({ fetchImpl } = {}) {
  const timers = new Map();
  const images = [];
  let nextTimer = 1;
  const context = {
    console: { ...console, warn() {} },
    Promise,
    URL,
    Math,
    Date,
    setTimeout: (fn) => { const id = nextTimer++; timers.set(id, { fn, repeat: false }); return id; },
    clearTimeout: (id) => timers.delete(id),
    setInterval: (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms, repeat: true }); return id; },
    clearInterval: (id) => timers.delete(id),
    fetch: fetchImpl || (async () => { throw new Error('no network in tests'); }),
    document: { createElement: () => makeElement(), body: makeElement(), head: makeElement(), querySelector: () => null },
    customElements: { define(name, cls) { context.__card = cls; } },
  };
  context.window = context;
  context.Image = class {
    set src(v) { this._src = v; images.push(this); }
    get src() { return this._src; }
  };
  context.HTMLElement = class {
    constructor() {
      this.classList = { add() {}, remove() {} };
      this.style = { setProperty() {} };
      this.isConnected = true;
    }
    attachShadow() {
      const root = makeElement();
      let html = '';
      Object.defineProperty(root, 'innerHTML', { get: () => html, set: (v) => { html = v; } });
      this.shadowRoot = root;
      return root;
    }
  };
  vm.createContext(context);
  vm.runInContext(source, context);
  return { Card: context.__card, timers, images };
}

const baseConfig = { radarr_url: 'http://radarr.local:7878', radarr_api_key: 'k' };

test('restarts cycling and refreshing when Home Assistant re-attaches the card', () => {
  const { Card, timers } = loadCard();
  const card = new Card();
  card.setConfig(baseConfig);
  card._items = [{ title: 'A' }, { title: 'B' }];
  card._startCycle();
  assert.ok(card._cycleTimer, 'cycle timer running');
  card.disconnectedCallback();
  assert.equal(card._cycleTimer, null);
  assert.equal(card._refreshTimer, null);
  card.connectedCallback();
  assert.ok(card._cycleTimer && timers.has(card._cycleTimer), 'cycle timer restarted');
  assert.ok(card._refreshTimer && timers.has(card._refreshTimer), 'refresh timer restarted');
});

test('re-fetches the library on refresh_interval, and 0 turns it off', () => {
  const { Card, timers } = loadCard();
  const card = new Card();
  card.setConfig({ ...baseConfig, refresh_interval: 5 });
  const timer = timers.get(card._refreshTimer);
  assert.ok(timer, 'refresh timer set');
  assert.equal(timer.ms, 5 * 60000);
  let calls = 0;
  card._fetchData = () => { calls++; };
  timer.fn();
  assert.equal(calls, 1);

  const off = new Card();
  off.setConfig({ ...baseConfig, refresh_interval: 0 });
  assert.equal(off._refreshTimer, null);

  const dflt = new Card();
  dflt.setConfig(baseConfig);
  assert.equal(timers.get(dflt._refreshTimer).ms, 30 * 60000);
});

test('escapes the card title in its HTML', () => {
  const { Card } = loadCard();
  const card = new Card();
  card.setConfig({ ...baseConfig, title: '<img src=x onerror=alert(1)>' });
  assert.ok(!card.shadowRoot.innerHTML.includes('<img src=x'), 'raw tag not in HTML');
  assert.ok(card.shadowRoot.innerHTML.includes('&lt;img src=x onerror=alert(1)&gt;'));
});

test('an older fetch that finishes late does not overwrite newer results', async () => {
  const resolvers = [];
  const fetchImpl = () => new Promise((resolve) => resolvers.push(resolve));
  const { Card } = loadCard({ fetchImpl });
  const card = new Card();
  card._updateDisplay = () => {};
  card.setConfig(baseConfig); // first fetch, Radarr request pending
  card.setConfig(baseConfig); // second fetch supersedes it
  const json = (body) => ({ ok: true, json: async () => body });
  const settle = () => new Promise((r) => setImmediate(r));
  const movie = (title) => [{ id: 1, title, hasFile: false, digitalRelease: '2099-01-01T00:00:00Z' }];
  // Answer the newer fetch first, then the stale one.
  resolvers[1](json(movie('New film'))); await settle(); await settle();
  assert.equal(card._items[0]?.title, 'New film');
  resolvers[0](json(movie('Stale film'))); await settle(); await settle();
  assert.equal(card._items[0]?.title, 'New film', 'stale result discarded');
});

test('quotes background art URLs', () => {
  const { Card } = loadCard();
  const card = new Card();
  card.setConfig(baseConfig);
  const bg = { style: {}, classList: { add() {}, remove() {} } };
  card.shadowRoot.querySelector = (sel) => (sel === '.bg-art-next' ? bg : null);
  card._items = [{ title: 'Heat', type: 'movie', localFanartUrl: 'http://radarr.local:7878/api/v3/MediaCover/1/fanart.jpg?apikey=a"b' }];
  card._updateDisplay();
  assert.equal(bg.style.backgroundImage, 'url("http://radarr.local:7878/api/v3/MediaCover/1/fanart.jpg?apikey=a\\22 b")');
});

test('a slow fanart load does not replace the background of a later item', () => {
  const { Card, images } = loadCard();
  const card = new Card();
  card.setConfig(baseConfig);
  const bg = { style: {}, classList: { add() {}, remove() {} } };
  card.shadowRoot.querySelector = (sel) => (sel === '.bg-art-next' ? bg : null);
  card._items = [
    { title: 'A', type: 'movie', fanartUrl: 'http://img/a.jpg' },
    { title: 'B', type: 'movie', fanartUrl: 'http://img/b.jpg' },
  ];
  card._updateDisplay();
  const slow = images.find((img) => img.src === 'http://img/a.jpg');
  card._currentIndex = 1;
  card._updateDisplay();
  images.find((img) => img.src === 'http://img/b.jpg').onload();
  slow.onload(); // item A's probe finishes late
  assert.equal(bg.style.backgroundImage, 'url("http://img/b.jpg")');
});
