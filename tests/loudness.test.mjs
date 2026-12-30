import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { $, ambience, broadcast, openPage, radio, track } from './helpers/page.mjs';
import { CEILING, TARGETS, gainFor, readSummary } from '../tools/measure-loudness.mjs';

const slide = (id, value) => { $(id).value = String(value); $(id).fire('input'); };
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);
const times = (db) => 10 ** (db / 20);

test('the gain and the listener\'s volume work together, on a new track and on the slider', async () => {
  await openPage({ music: [track('plain', { station: 'KGRG' }), track('loud', { station: 'KGRG', gain: -8.5 }), track('quiet', { station: 'KGRG', gain: 6 }), track('odd', { station: 'KGRG', gain: 'x' })],
    combat: [], announcements: [track('news', { gain: 2.5 })], ambience: [track('wind')] });
  $('tuneButton').fire('click');
  await broadcast({ mode: 'music', trackId: 'plain', ambience: 'wind' });
  near(radio.volume, 0.1); // 100% on the slider, as before
  await broadcast({ mode: 'music', trackId: 'loud', ambience: 'wind' });
  near(radio.volume, 0.1 * times(-8.5));
  slide('volumeSlider', 50);
  near(radio.volume, 0.05 * times(-8.5));
  await broadcast({ mode: 'announcement', trackId: 'news', ambience: 'wind' });
  near(radio.volume, 0.05 * times(2.5));
  await broadcast({ mode: 'music', trackId: 'odd', ambience: 'wind' });
  near(radio.volume, 0.05);
  await broadcast({ mode: 'music', trackId: 'quiet', ambience: 'wind' });
  slide('volumeSlider', 200);
  assert.equal(radio.volume, 1, 'never above 1');
  slide('volumeSlider', 0);
  assert.equal(radio.volume, 0);
  near(ambience.volume, 0.1);
  slide('ambientVolumeSlider', 200);
  near(ambience.volume, 1);
});

test('gains: down freely, up only as far as the peaks allow', () => {
  assert.deepEqual(gainFor({ loudness: -9.5, peak: 0.6 }, -18), { gain: -8.5, short: 0 });
  assert.deepEqual(gainFor({ loudness: -24.2, peak: -9 }, -18), { gain: 6.2, short: 0 });
  assert.deepEqual(gainFor({ loudness: -24.2, peak: -5 }, -18), { gain: 4, short: 2.2 });
  assert.deepEqual(gainFor({ loudness: -20, peak: 0.3 }, -18), { gain: 0, short: 2 }, 'never turned down for its peaks');
  assert.deepEqual(gainFor({ loudness: -18, peak: -3 }, -18), { gain: 0, short: 0 });
  for (let loudness = -30; loudness < -5; loudness += 0.7) for (let peak = -12; peak < 1; peak += 0.7) {
    const { gain } = gainFor({ loudness, peak }, -18);
    assert.ok(gain <= 0 || peak + gain <= CEILING + 1e-9, `${loudness} ${peak} ${gain}`);
  }
});

test('the summary of ffmpeg is read, and silence is not a loudness', () => {
  const text = (loudness, peak) => `[x] t: 1 M: -20 I: -99.0 LUFS\n[Parsed_ebur128_0] Summary:\n\n  Integrated loudness:\n    I:         ${loudness} LUFS\n    Threshold: -28.9 LUFS\n\n  Loudness range:\n    LRA:         3.1 LU\n\n  True peak:\n    Peak:       ${peak} dBFS\n`;
  assert.deepEqual(readSummary(text('-18.5', '-3.2')), { loudness: -18.5, peak: -3.2 });
  assert.equal(readSummary(text('-70.0', '-inf')), null);
  assert.equal(readSummary('Conversion failed!'), null);
});

test('playlist.json: every music, combat and announcement track has a gain, ambience has none', () => {
  const playlist = JSON.parse(readFileSync(new URL('../playlist.json', import.meta.url), 'utf8'));
  for (const kind of Object.keys(TARGETS)) assert.deepEqual(playlist[kind].filter((entry) => !Number.isFinite(entry.gain)).map((entry) => entry.title), [], `${kind}: run tools/measure-loudness.mjs`);
  assert.ok(playlist.ambience.every((entry) => entry.gain === undefined));
});

const script = fileURLToPath(new URL('../tools/measure-loudness.mjs', import.meta.url));
const noFfmpeg = spawnSync('ffmpeg', ['-version']).error ? 'ffmpeg is not installed' : false;
test('the script measures files, saves only gains, and leaves the audio alone', { skip: noFfmpeg }, () => {
  const folder = mkdtempSync(join(tmpdir(), 'radio-'));
  try {
    const sound = (name, volume) => execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=1000:duration=5', '-af', `volume=${volume}dB`, join(folder, name)]);
    sound('a loud one.wav', 10); sound('quiet.wav', -12); sound('wind.wav', -30);
    const entries = { music: [track('loud', { src: 'a%20loud%20one.wav', station: 'KGRG' }), track('gone', { src: 'gone.wav' })], combat: [], announcements: [track('quiet', { src: 'quiet.wav' })], ambience: [track('wind', { src: 'wind.wav' })] };
    const path = join(folder, 'playlist.json'), text = JSON.stringify(entries, null, 2).replace(/\n/g, '\r\n');
    writeFileSync(path, text);
    const audio = readFileSync(join(folder, 'quiet.wav'));
    const start = (...args) => spawnSync(process.execPath, [script, '--playlist', path, ...args], { encoding: 'utf8' });
    assert.match(start('--dry-run').stdout, /Nothing was saved/);
    assert.equal(readFileSync(path, 'utf8'), text);
    const { stdout, status } = start(), saved = readFileSync(path, 'utf8'), after = JSON.parse(saved);
    assert.equal(status, 1, 'a missing file is an error');
    assert.match(stdout, /Not measured[\s\S]*gone: the file is missing/);
    assert.ok(after.music[0].gain < 0 && after.announcements[0].gain > 0, JSON.stringify(after));
    assert.deepEqual([after.music[1].gain, after.ambience[0].gain], [undefined, undefined]);
    for (const entry of [after.music[0], after.announcements[0]]) delete entry.gain;
    assert.deepEqual(after, entries);
    assert.ok(!/[^\r]\n/.test(saved), 'line endings stay');
    assert.deepEqual(readFileSync(join(folder, 'quiet.wav')), audio);
    start();
    assert.equal(readFileSync(path, 'utf8'), saved, 'a second run changes nothing');
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('without ffmpeg it stops, says how to install it, and changes nothing', () => {
  const before = readFileSync(new URL('../playlist.json', import.meta.url));
  const { stderr, status } = spawnSync(process.execPath, [script], { encoding: 'utf8', env: { ...process.env, PATH: '', Path: '' } });
  assert.equal(status, 1);
  assert.match(stderr, /ffmpeg is not installed[\s\S]*winget install Gyan\.FFmpeg/);
  assert.deepEqual(readFileSync(new URL('../playlist.json', import.meta.url)), before);
});
