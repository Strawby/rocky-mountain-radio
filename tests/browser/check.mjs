/**
 * The real page in Chromium, in demo mode, with short generated sounds. One tab is the GM, the other a listener who
 * tuned in before a broadcast was added. Nothing outside this folder is contacted.
 *   PLAYWRIGHT_CORE=<path to playwright-core> CHROME_PATH=<Chromium> node tests/browser/check.mjs [screenshot folder]
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const root = fileURLToPath(new URL('../../', import.meta.url)), shots = process.argv[2];
if (shots) await mkdir(shots, { recursive: true });
const HOST = 'https://radio.invalid';

/** A quiet tone as a WAV file. */
function tone(seconds, hertz) {
  const rate = 8000, n = seconds * rate, wav = Buffer.alloc(44 + n * 2);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + n * 2, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) wav.writeInt16LE(Math.round(Math.sin(i / rate * 2 * Math.PI * hertz) * 3000), 44 + i * 2);
  return wav;
}
const sound = tone(60, 440), track = (id, more) => ({ id, title: `Track ${id}`, artist: 'Test', src: `media/${id}.wav`, duration: 60, ...more });
const playlist = { music: [track('song', { station: 'KGRG' })], combat: [], announcements: [], ambience: [track('wind')] };
let requests = 0;

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, args: ['--mute-audio'] });
try {
  const context = await browser.newContext({ viewport: { width: 1100, height: 900 } }), errors = [];
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== HOST) return route.abort();
    if (url.pathname === '/playlist.json') { requests++; return route.fulfill({ json: playlist }); }
    if (url.pathname === '/config.js') return route.fulfill({ contentType: 'text/javascript', body: 'export const CONFIG = { stationId: "check" };' });
    if (url.pathname.startsWith('/media/')) return route.fulfill({ body: sound, contentType: 'audio/wav', headers: { 'accept-ranges': 'bytes' } });
    const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    return ['index.html', 'app.js', 'styles.css', 'favicon.svg'].includes(name) ? route.fulfill({ path: root + name }) : route.fulfill({ status: 404 });
  });
  const open = async () => { const page = await context.newPage(); page.on('pageerror', (e) => errors.push(e.message)); await page.goto(HOST); await page.waitForSelector('.track-row'); return page; };
  const sounds = (page) => page.evaluate(() => Object.fromEntries(['stationAudio', 'ambientAudio'].map((id) => { const a = document.getElementById(id); return [id, { track: a.dataset.trackId, playing: !a.paused, at: a.currentTime, volume: a.volume }]; })));
  const until = async (page, id, name) => page.waitForFunction(([el, want]) => { const a = document.getElementById(el); return a.dataset.trackId === want && !a.paused && a.currentTime > 0; }, [id, name], { timeout: 8000 });
  const play = (page, name) => page.locator(`.track-row[data-track-id="${name}"] .track-play`).click();

  const listener = await open();
  await listener.click('#tuneButton');
  let gm = await open();
  await play(gm, 'song'); await play(gm, 'wind');
  await until(listener, 'stationAudio', 'song'); await until(listener, 'ambientAudio', 'wind');
  // The listener's ambience must not stop or start again while the page looks for a new broadcast.
  await listener.evaluate(() => { globalThis.stops = 0; for (const name of ['pause', 'emptied', 'loadstart']) document.getElementById('ambientAudio').addEventListener(name, () => { stops++; }); });

  playlist.announcements.push(track('news', { gain: -6 }));
  await gm.close(); gm = await open();
  requests = 0;
  await play(gm, 'news');
  await until(listener, 'stationAudio', 'news');
  assert.equal(requests, 1, 'the listener asked once');
  assert.equal(await listener.textContent('#trackTitle'), 'Track news');
  const volume = async (expected) => { const { stationAudio } = await sounds(listener); assert.ok(Math.abs(stationAudio.volume - expected) < 1e-3, `${stationAudio.volume} is not ${expected}`); };
  await volume(0.1 * 10 ** (-6 / 20));
  await listener.focus('#volumeSlider'); await listener.keyboard.press('End');
  await volume(10 ** (-6 / 20));
  await listener.keyboard.press('Home');
  await volume(0);
  await listener.locator('#volumeSlider').fill('100');
  assert.deepEqual([(await sounds(listener)).ambientAudio.playing, await listener.evaluate(() => stops)], [true, 0], 'the ambience was never interrupted');

  // One that only the GM's page knows.
  playlist.announcements.push(track('ghost'));
  await gm.close(); gm = await open();
  playlist.announcements.pop();
  requests = 0;
  await play(gm, 'ghost');
  await listener.waitForFunction(() => /Reload the page/.test(document.getElementById('audioHint').textContent));
  await listener.waitForTimeout(2500);
  assert.equal(requests, 1, 'and does not keep asking');
  assert.deepEqual([(await sounds(listener)).ambientAudio.playing, await listener.evaluate(() => stops)], [true, 0]);
  if (shots) await listener.screenshot({ path: `${shots}/radio-reload.png` });
  await play(gm, 'song');
  await until(listener, 'stationAudio', 'song');
  assert.match(await listener.textContent('#audioHint'), /You are tuned in/);
  await volume(0.1);

  assert.deepEqual(errors, []);
  console.log('browser check passed');
} finally { await browser.close(); }
