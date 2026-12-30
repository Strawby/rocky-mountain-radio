import test from 'node:test';
import assert from 'node:assert/strict';
import { $, ambience, broadcast, openPage, radio, second, server, settle, track } from './helpers/page.mjs';

const music = [track('song', { station: 'KGRG' })];
const playlist = (more = {}) => ({ music, combat: [], announcements: [], ambience: [track('wind')], ...more });
const said = () => $('audioHint').textContent;
const LOST = /does not know the current recording.*Reload the page/;
console.warn = () => {};

test('a page that is open and tuned in', async () => {
  await openPage(playlist());
  $('tuneButton').fire('click');
  await broadcast({ mode: 'music', trackId: 'song', ambience: 'wind' });
  assert.deepEqual([radio.paused, ambience.paused, server.requests], [false, false, 1]);
});

test('a broadcast added later plays without a reload of the page', async () => {
  server.playlist = playlist({ announcements: [track('news')] });
  const before = { loads: ambience.loads, pauses: ambience.pauses };
  await broadcast({ mode: 'announcement', trackId: 'news', ambience: 'wind' });
  assert.equal(server.requests, 2);
  assert.deepEqual([radio.dataset.trackId, radio.paused], ['news', false]);
  assert.equal($('trackTitle').textContent, 'news');
  assert.deepEqual([ambience.loads, ambience.pauses], [before.loads, before.pauses], 'the ambience plays on');
  assert.match(said(), /You are tuned in/);
  await broadcast({ mode: 'announcement', trackId: 'news', ambience: 'wind' });
  assert.equal(server.requests, 2, 'known from now on');
});

test('a track that stays unknown: one request, then the listener is told', async () => {
  await broadcast({ mode: 'announcement', trackId: 'lost', ambience: 'wind' });
  assert.equal(server.requests, 3);
  assert.equal(radio.paused, true);
  assert.equal(ambience.paused, false);
  assert.match(said(), LOST);
  for (let i = 0; i < 5; i++) await second();
  await broadcast({ mode: 'announcement', trackId: 'lost', ambience: 'wind' });
  assert.equal(server.requests, 3, 'no loop');
  $('tuneButton').fire('click');
  assert.doesNotMatch(said(), LOST);
  $('tuneButton').fire('click');
  await settle();
  assert.match(said(), LOST, 'also after tuning in again');
  await broadcast({ mode: 'music', trackId: 'song', ambience: 'wind' });
  assert.match(said(), /You are tuned in/, 'taken back once something known plays');
  await broadcast({ mode: 'announcement', trackId: 'lost' });
  await broadcast({ mode: 'off' });
  assert.doesNotMatch(said(), LOST);
});

test('ambience does the same, and the radio plays on', async () => {
  await broadcast({ mode: 'music', trackId: 'song', ambience: 'wind' });
  server.playlist = playlist({ ambience: [track('wind'), track('rain')] });
  const before = [radio.loads, radio.pauses], asked = server.requests;
  await broadcast({ mode: 'music', trackId: 'song', ambience: 'rain' });
  assert.deepEqual([ambience.dataset.trackId, ambience.paused, server.requests], ['rain', false, asked + 1]);
  await broadcast({ mode: 'music', trackId: 'song', ambience: 'hail' });
  assert.deepEqual([ambience.paused, server.requests], [true, asked + 2]);
  assert.match(said(), LOST);
  assert.deepEqual([radio.loads, radio.pauses, radio.paused], [...before, false]);
});

test('both layers new at once: one request is enough', async () => {
  server.playlist = playlist({ announcements: [track('storm')], ambience: [track('wind'), track('thunder')] });
  const asked = server.requests;
  await broadcast({ mode: 'announcement', trackId: 'storm', ambience: 'thunder' });
  assert.deepEqual([radio.dataset.trackId, ambience.dataset.trackId, radio.paused, ambience.paused, server.requests], ['storm', 'thunder', false, false, asked + 1]);
});

test('no connection, or a broken file: what was loaded stays', async () => {
  server.down = true;
  await broadcast({ mode: 'announcement', trackId: 'offline' });
  assert.match(said(), LOST);
  server.down = false;
  server.playlist = { music };
  await broadcast({ mode: 'announcement', trackId: 'broken' });
  assert.match(said(), LOST);
  await broadcast({ mode: 'announcement', trackId: 'storm', ambience: 'wind' });
  assert.deepEqual([radio.dataset.trackId, radio.paused, ambience.paused], ['storm', false, false]);
});
