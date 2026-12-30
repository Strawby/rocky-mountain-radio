/**
 * app.js without a browser: just enough of a page for it to run, in demo mode. One page per test file, because
 * app.js starts by itself when it is loaded. In a real browser: tests/browser/check.mjs.
 */
import { registerHooks } from 'node:module';

registerHooks({
  resolve: (specifier, context, next) => (specifier === './config.js'
    ? { url: 'data:text/javascript,export const CONFIG = { stationId: "test" };', shortCircuit: true } : next(specifier, context))
});

class Element {
  constructor() { Object.assign(this, { dataset: {}, style: {}, handlers: {}, children: [], textContent: '', value: '', hidden: false, className: '' }); }
  classList = { add() {}, remove() {}, toggle() {} };
  addEventListener(name, run) { (this.handlers[name] ??= []).push(run); }
  fire(name, event = {}) { for (const run of this.handlers[name] ?? []) run({ target: this, ...event }); }
  setAttribute() {}
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren() { this.children = []; }
  querySelector() { return new Element(); }
}
class Player extends Element {
  constructor() { super(); Object.assign(this, { paused: true, volume: 1, readyState: 4, duration: 100, currentTime: 0, loads: 0, pauses: 0 }); }
  load() { this.loads++; this.currentTime = 0; }
  pause() { if (!this.paused) this.pauses++; this.paused = true; }
  async play() { this.paused = false; }
}

const elements = new Map(['stationAudio', 'ambientAudio'].map((id) => [id, new Player()]));
export const $ = (id) => { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); };
export const radio = $('stationAudio');
export const ambience = $('ambientAudio');
const windowHandlers = {}, stored = new Map();
let tick = null;

/** What the server has now, and how often it was asked. `down` makes it fail. */
export const server = { playlist: null, requests: 0, down: false };
export const track = (id, more = {}) => ({ id, title: id, src: `media/${id}.mp3`, duration: 100, ...more });
export const settle = async () => { for (let i = 0; i < 20; i++) await null; await new Promise((done) => setTimeout(done, 5)); };

let revision = 0;
/** What the GM broadcasts. */
export async function broadcast(next) {
  revision++;
  const layer = { playing: true, positionMs: 0, startedAt: Date.now(), revision };
  const value = { mode: 'off', station: 'KGRG', trackId: null, ...layer, ...next, ambience: { ...layer, playing: Boolean(next.ambience), trackId: next.ambience ?? null } };
  for (const run of windowHandlers.storage) run({ key: 'rmr-demo-test', newValue: JSON.stringify(value) });
  await settle();
}
/** One second later on every page. */
export const second = async () => { tick(); await settle(); };

export async function openPage(playlist) {
  server.playlist = playlist;
  Object.assign(globalThis, {
    document: { getElementById: $, querySelector: () => new Element(), querySelectorAll: () => [], createElement: () => new Element(), body: new Element(), baseURI: 'https://radio.test/', addEventListener() {}, hidden: false },
    window: { addEventListener: (name, run) => { (windowHandlers[name] ??= []).push(run); } },
    localStorage: { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => { stored.set(key, value); } },
    HTMLMediaElement: { HAVE_METADATA: 1 },
    fetch: async () => { server.requests++; if (server.down) throw new Error('offline'); return { ok: true, json: async () => structuredClone(server.playlist) }; },
    setInterval: (run) => { tick = run; }
  });
  await import('../../app.js');
  await settle();
}
