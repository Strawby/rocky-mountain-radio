import { CONFIG } from './config.js';

/* Rocky Mountain Radio: static site + optional Firebase Realtime Database.
   Only the GM sends transport commands. Every client computes the same playhead
   from a server timestamp and periodically corrects small audio clock drift. */

const $ = (id) => document.getElementById(id);
const audio = $('stationAudio');
const ambientAudio = $('ambientAudio');
const stationId = CONFIG.stationId || 'rocky-mountain-radio';
const demoKey = `rmr-demo-${stationId}`;
const hasFirebase = Boolean(CONFIG.gmUid && CONFIG.firebase &&
  ['apiKey', 'authDomain', 'databaseURL', 'projectId', 'appId'].every((k) => CONFIG.firebase[k]));

/* FOUR RADIO STATIONS - 2026 */
const STATIONS = [
  { code: 'KGRG', name: 'High Country Radio', frequency: '680', needle: '25%' },
  { code: 'KDEN', name: 'Denver Continental', frequency: '900', needle: '50%' },
  { code: 'KATOM', name: 'Atomic Jukebox', frequency: '1200', needle: '75%' },
  { code: 'KBLK', name: 'Blackout Radio', frequency: '1600', needle: 'calc(100% - 2px)' }
];
const DEFAULT_STATION = 'KGRG';
const stationIsValid = (value) => STATIONS.some((s) => s.code === value);
let library = { music: [], combat: [], announcements: [], ambience: [] };
let state = null;
let tuned = false;
let isGM = !hasFirebase;
let controlsOpen = !hasFirebase;
let offsetMs = 0;
let firebase = null;
let auth = null;
let dataRef = null;
let connected = false;
let advancingRevision = null;
let busyWriting = false;
let toastTimeout = null;
let seekDragging = false;
let ambienceSeekDragging = false;
let demoChannel = null;

const defaultAmbience = () => ({ trackId: null, playing: false,
  positionMs: 0, startedAt: Date.now(), revision: 0 });
const defaultState = () => ({ mode: 'off', station: DEFAULT_STATION, trackId: null, playing: false,
  positionMs: 0, startedAt: Date.now(), revision: 0, resume: null,
  combatActive: false, combatReturn: null, ambience: defaultAmbience() });
// Existing Firebase stations without an ambience field remain compatible.
const normalizeState = (value) => {
  const fallback = defaultState();
  if (!value || typeof value !== 'object') return fallback;
  return { ...fallback, ...value,
    station: stationIsValid(value.station) ? value.station : DEFAULT_STATION,
    // Older deployments have no combat flag or stored pre-combat radio snapshot.
    combatActive: value.combatActive === true || (value.combatActive == null && value.mode === 'combat'),
    combatReturn: value.combatReturn && typeof value.combatReturn === 'object' ? value.combatReturn : null,
    ambience: { ...fallback.ambience, ...(value.ambience && typeof value.ambience === 'object' ? value.ambience : {}) } };
};
const now = () => Date.now() + offsetMs;
const currentPosition = (s = state) => {
  if (!s || !s.playing) return Math.max(0, Number(s?.positionMs || 0));
  return Math.max(0, Number(s.positionMs || 0) + Math.max(0, now() - Number(s.startedAt || now())));
};
const list = (kind) => kind === 'announcement' ? library.announcements
  : kind === 'ambience' ? library.ambience : kind === 'combat' ? library.combat
  : library.music.filter((track) => track.station === (state?.station || DEFAULT_STATION));
const activeRotation = (s = state) => s?.combatActive ? 'combat' : 'music';
const trackFor = (s = state) => s ? list(s.mode).find((t) => t.id === s.trackId) : undefined;
const ambientTrackFor = (s = state?.ambience) => s ? library.ambience.find((t) => t.id === s.trackId) : undefined;
const ambientPosition = (s = state?.ambience) => {
  if (!s) return 0;
  const elapsed = currentPosition(s);
  const duration = durationMs(ambientTrackFor(s), ambientAudio);
  return duration > 0 ? elapsed % duration : elapsed;
};
const durationMs = (track, element = audio) => {
  if (!track) return 0;
  if (track.id === element.dataset.trackId && Number.isFinite(element.duration) && element.duration > 0) return element.duration * 1000;
  return Math.max(0, Number(track.duration || 0) * 1000);
};
const fmt = (ms) => {
  const secs = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
};
const notify = (message) => {
  const el = $('toast'); el.textContent = message; el.classList.add('visible');
  clearTimeout(toastTimeout); toastTimeout = setTimeout(() => el.classList.remove('visible'), 3800);
};
const hint = (message, warning = false) => {
  $('audioHint').textContent = message;
  $('audioHint').classList.toggle('warning', warning);
};
const updateConnection = (label, online = false, offline = false) => {
  $('connectionBadge').innerHTML = '<span class="dot"></span> ' + label;
  $('connectionBadge').classList.toggle('online', online);
  $('connectionBadge').classList.toggle('offline', offline);
};

// quiet: a later look at the file. If it fails, the tracks already loaded stay as they are.
async function loadLibrary(quiet = false) {
  try {
    const response = await fetch('./playlist.json', { cache: 'no-store' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    const loaded = {};
    for (const kind of ['music', 'combat', 'announcements', 'ambience']) {
      if (!Array.isArray(data[kind])) throw new Error(`playlist.json must contain a ${kind} array`);
      const ids = new Set();
      loaded[kind] = data[kind].filter((t) => {
        if (typeof t.id !== 'string' || typeof t.src !== 'string' || !t.id || !t.src || ids.has(t.id)) return false;
        ids.add(t.id); return true;
      });
    }
    library = loaded;
    renderLibrary();
  } catch (error) {
    if (quiet) { console.warn('Could not reload playlist.json', error); return; }
    notify('Could not load playlist.json. Serve the folder over HTTP (see README).');
    hint(`Playlist load error: ${error.message}`, true);
  }
}

// Tracks added after this page was opened. The GM can broadcast one before this page has heard of it, so
// playlist.json is loaded again, once per track. Each layer looks for its own and leaves the other alone.
const LOST = 'This page does not know the current recording yet. Reload the page, then press TUNE IN again.';
const TUNED = 'You are tuned in. GM controls the broadcast.';
const layers = {
  radio: { id: () => (state && state.mode !== 'off' && !trackFor() ? state.trackId : null), sync: () => syncAudio(), looked: new Map() },
  ambience: { id: () => (ambientTrackFor() ? null : state?.ambience?.trackId), sync: () => syncAmbience(), looked: new Map() }
};
let lookups = Promise.resolve(); // one at a time, so an older answer never replaces a newer one

function lookForTrack(layer) {
  const id = layer.id();
  if (!id || layer.looked.has(id)) return;
  layer.looked.set(id, 'looking');
  lookups = lookups.then(async () => {
    if (layer.id() === id) {
      await loadLibrary(true);
      layer.looked.set(id, 'done');
    } else layer.looked.delete(id); // found by the other layer's look, or the GM has moved on
    if (!layer.id()) layer.sync();
    updateDisplay();
    showLost();
  });
}
const isLost = () => tuned && Object.values(layers).some((layer) => layer.looked.get(layer.id()) === 'done');
/** Say so when a track cannot be found, and take it back once that is over. */
function showLost() {
  if (isLost()) hint(LOST, true);
  else if (tuned && $('audioHint').textContent === LOST) hint(TUNED);
}

function renderLibrary() {
  for (const [kind, destination] of [['music', 'musicList'], ['combat', 'combatList'], ['announcement', 'announcementList'], ['ambience', 'ambienceList']]) {
    const root = $(destination); root.replaceChildren();
    if (!list(kind).length) {
      const empty = document.createElement('p'); empty.textContent = 'No recordings added yet.'; root.append(empty); continue;
    }
    for (const track of list(kind)) {
      const row = document.createElement('div'); row.className = 'track-row';
      row.dataset.kind = kind; row.dataset.trackId = track.id;
      if ((kind === 'ambience' ? state?.ambience?.trackId : state?.mode === kind ? state?.trackId : null) === track.id) row.classList.add('active');
      const info = document.createElement('div'); info.className = 'track-info';
      const name = document.createElement('strong'); name.textContent = track.title || track.id;
      const artist = document.createElement('small'); artist.textContent = track.artist || 'Unknown artist';
      info.append(name, artist);
      const button = document.createElement('button'); button.className = 'track-play';
      button.type = 'button'; button.title = `Broadcast ${track.title || track.id}`;
      button.setAttribute('aria-label', `Broadcast ${track.title || track.id}`); button.textContent = '▶';
      button.addEventListener('click', () => kind === 'ambience' ? playAmbience(track.id) : playTrack(kind, track.id));
      row.append(info, button); root.append(row);
    }
  }
}

function updatePanel() {
  $('gmPanel').hidden = !controlsOpen;
  $('controlPanel').hidden = !isGM;
  $('loginPanel').hidden = isGM || !hasFirebase;
  $('demoWarning').hidden = hasFirebase;
  $('signOutButton').hidden = !hasFirebase || !auth?.currentUser || auth.currentUser.isAnonymous;
  $('gmBadge').textContent = !hasFirebase ? 'LOCAL DEMO' : isGM ? 'GM CONNECTED' : 'AUTHENTICATION REQUIRED';
  $('gmAccessButton').textContent = controlsOpen ? '✕ CLOSE CONSOLE' : '⚙ GM CONTROLS';
  $('resumeNotice').hidden = !(isGM && state?.mode === 'announcement' && state.resume);
  $('resumeNoticeText').textContent = state?.resume?.mode === 'combat'
    ? 'ANNOUNCEMENT INTERRUPTING COMBAT MUSIC' : 'ANNOUNCEMENT INTERRUPTING MUSIC';
  $('combatToggle').textContent = state?.combatActive ? '◀ END COMBAT · RESTORE RADIO' : '⚔ ENGAGE COMBAT · SWITCH PLAYLIST';
  $('combatToggle').setAttribute('aria-pressed', String(Boolean(state?.combatActive)));
  $('combatToggle').classList.toggle('active', Boolean(state?.combatActive));
  $('combatToggle').disabled = busyWriting || (!state?.combatActive && !library.combat.length);
  $('normalMusicSection').hidden = Boolean(state?.combatActive);
  $('stationSelect').disabled = busyWriting || !isGM || Boolean(state?.combatActive);
  $('combatMusicSection').hidden = !state?.combatActive;
  $('pauseButton').querySelector('span').textContent = state?.playing ? 'PAUSE RADIO' : 'RESUME RADIO';
  $('ambientPauseButton').querySelector('span').textContent = state?.ambience?.playing ? 'PAUSE AMBIENCE' : 'RESUME AMBIENCE';
  const noAudio = !trackFor();
  $('pauseButton').disabled = noAudio || busyWriting;
  $('backButton').disabled = !list(activeRotation()).length || busyWriting;
  $('nextButton').disabled = !list(activeRotation()).length || busyWriting;
  $('stopButton').disabled = !state || state.mode === 'off' || busyWriting;
  const hasAmbient = Boolean(ambientTrackFor());
  $('ambientPauseButton').disabled = !hasAmbient || busyWriting;
  $('ambientBackButton').disabled = !library.ambience.length || busyWriting;
  $('ambientNextButton').disabled = !library.ambience.length || busyWriting;
  $('ambientStopButton').disabled = !hasAmbient || busyWriting;
}

function updateDisplay() {
  const station = STATIONS.find((entry) => entry.code === state?.station) || STATIONS[0];
  $('currentStationCode').textContent = station.code === 'KATOM' ? 'K-ATOM' : station.code;
  $('currentStationName').textContent = station.name;
  $('stationSelect').value = station.code;
  const frequency = document.querySelector('.freq-number');
  frequency.textContent = station.frequency;
  frequency.classList.toggle('freq-four-digits', station.frequency.length > 3);
  document.querySelector('.freq-scale .needle').style.left = station.needle;
  document.body.classList.toggle('combat-active', Boolean(state?.combatActive));
  $('combatStatus').hidden = !state?.combatActive;
  const track = trackFor();
  const broadcasting = Boolean(state?.mode !== 'off' && track && state?.playing);
  $('onAirLight').classList.toggle('lit', broadcasting);
  $('radioState').textContent = broadcasting ? 'ON AIR' : track ? 'PAUSED' : 'OFF AIR';
  $('radioSubstate').textContent = broadcasting ? 'TRANSMITTING LIVE' : track ? 'SIGNAL ON HOLD' : 'AWAITING TRANSMISSION';
  $('programLabel').textContent = state?.mode === 'announcement' ? 'SPECIAL BULLETIN'
    : state?.combatActive ? 'COMBAT FREQUENCY · ALERT' : broadcasting ? 'LIVE TRANSMISSION' : 'BROADCAST STATUS';
  $('trackTitle').textContent = track?.title || 'Waiting for a transmission';
  $('trackArtist').textContent = track?.artist || '';
  document.querySelector('.record-art').classList.toggle('spinning', broadcasting && tuned);
  $('stationMessage').textContent = state?.mode === 'announcement'
    ? 'Announcement playing. The previous track will resume afterward.'
    : state?.combatActive ? 'Combat music selected. Ambient playback continues independently.'
    : broadcasting ? 'Broadcast playing. Adjust each audio layer independently.'
    : 'Select a track to begin playback.';
  $('tuneLabel').textContent = tuned ? 'LEAVE FREQUENCY' : 'TUNE IN';
  $('tuneIcon').textContent = tuned ? '■' : '▶';
  const ambiance = ambientTrackFor();
  $('ambientTitle').textContent = ambiance?.title || 'No ambient soundscape selected';
  $('ambientArtist').textContent = ambiance?.artist || 'Start an ambient track from the GM console.';
  $('ambientState').textContent = ambiance ? (state.ambience.playing ? 'PLAYING · LOOPING' : 'PAUSED') : 'OFF';
  $('ambientLive').classList.toggle('lit', Boolean(ambiance && state.ambience.playing));
  updatePanel();
  // Avoid rebuilding the library when nothing has changed.
  document.querySelectorAll('.track-row').forEach((row) => {
    const activeId = row.dataset.kind === 'ambience' ? state?.ambience?.trackId
      : state?.mode === row.dataset.kind ? state?.trackId : null;
    row.classList.toggle('active', Boolean(activeId && row.dataset.trackId === activeId));
  });
  updateProgress();
  updateAmbientProgress();
}
function updateProgress() {
  const track = trackFor();
  const duration = durationMs(track);
  const elapsed = track ? currentPosition() : 0;
  $('elapsedLabel').textContent = fmt(elapsed);
  $('durationLabel').textContent = duration ? fmt(duration) : '—:——';
  $('progressFill').style.width = duration ? `${Math.min(100, elapsed / duration * 100)}%` : '0%';
  if (duration && !seekDragging) $('gmSeek').value = String(Math.min(1000, Math.floor(elapsed / duration * 1000)));
  $('gmSeek').disabled = !(isGM && duration);
  updateWave(Boolean(track && state?.playing && tuned));
}
function updateAmbientProgress() {
  const track = ambientTrackFor();
  const duration = durationMs(track, ambientAudio);
  const elapsed = track ? ambientPosition() : 0;
  $('ambientElapsedLabel').textContent = fmt(elapsed);
  $('ambientDurationLabel').textContent = duration ? fmt(duration) : '—:——';
  if (!ambienceSeekDragging) $('ambientSeek').value = duration ? String(Math.min(1000, Math.floor(elapsed / duration * 1000))) : '0';
  $('ambientSeek').disabled = !(isGM && duration && track);
  $('ambientProgressFill').style.width = duration ? `${Math.min(100, elapsed / duration * 100)}%` : '0%';
}
function updateWave(active) {
  const width = 100, sections = 32;
  let d = '';
  for (let i = 0; i <= sections; i++) {
    const x = i * width / sections;
    const envelope = Math.pow(Math.sin(Math.PI * i / sections), 1.2);
    const y = active ? 30 + Math.sin(i * 1.55 + Date.now() / 150) * Math.cos(i * .71 + Date.now() / 420) * envelope * 21 : 30;
    d += `${i ? ' L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`;
  }
  $('wavePath').setAttribute('d', d);
}

// What a listener hears: their own slider, times the track's gain from playlist.json (tools/measure-loudness.mjs).
// A track without a gain plays exactly at the slider's volume.
const volumes = new Map([[audio, { level: 1, gain: 0 }], [ambientAudio, { level: 1, gain: 0 }]]);
function setVolume(player, change) {
  const volume = Object.assign(volumes.get(player), change);
  player.volume = Math.max(0, Math.min(1, volume.level * 10 ** (volume.gain / 20)));
}
const gainOf = (track) => (Number.isFinite(track.gain) ? track.gain : 0);

function syncAudio() {
  lookForTrack(layers.radio);
  const track = trackFor();
  if (!tuned || !track || state?.mode === 'off') { audio.pause(); return; }
  let src;
  try { src = new URL(track.src, document.baseURI).href; }
  catch { hint('Invalid audio URL in playlist.json', true); return; }
  const changed = audio.dataset.trackId !== track.id || audio.dataset.audioSrc !== src;
  if (changed) {
    audio.pause(); audio.dataset.trackId = track.id; audio.dataset.audioSrc = src;
    setVolume(audio, { gain: gainOf(track) });
    audio.src = src; audio.load();
  }
  const expected = currentPosition() / 1000;
  if (audio.readyState >= HTMLMediaElement.HAVE_METADATA && Number.isFinite(expected)) {
    const max = Number.isFinite(audio.duration) && audio.duration > 0 ? Math.max(0, audio.duration - .16) : expected;
    const target = Math.max(0, Math.min(max, expected));
    if (changed || Math.abs(audio.currentTime - target) > .65) {
      try { audio.currentTime = target; } catch { /* Wait for metadata. */ }
    }
  }
  if (state.playing) {
    if (audio.paused) {
      audio.play().then(() => {
        // A pending play() may finish after LEAVE FREQUENCY was clicked.
        if (!tuned) { audio.pause(); return; }
        if (!isLost()) hint(TUNED);
      }).catch(() => {
        if (tuned) hint('Your browser blocked playback. Tap LEAVE FREQUENCY, then TUNE IN again.', true);
      });
    }
  } else { audio.pause(); }
}

// A second HTMLAudioElement plays ambience concurrently with the radio.
// It uses its own independent clock so changing radio transport cannot reset it.
function syncAmbience() {
  lookForTrack(layers.ambience);
  const ambient = state?.ambience;
  const track = ambientTrackFor();
  if (!tuned || !track) { ambientAudio.pause(); return; }
  let src;
  try { src = new URL(track.src, document.baseURI).href; }
  catch { hint('Invalid ambience URL in playlist.json.', true); return; }
  const changed = ambientAudio.dataset.trackId !== track.id || ambientAudio.dataset.audioSrc !== src;
  ambientAudio.loop = true;
  if (changed) {
    ambientAudio.pause();
    ambientAudio.dataset.trackId = track.id; ambientAudio.dataset.audioSrc = src;
    setVolume(ambientAudio, { gain: gainOf(track) });
    ambientAudio.src = src; ambientAudio.load();
  }
  const expected = ambientPosition() / 1000;
  if (ambientAudio.readyState >= HTMLMediaElement.HAVE_METADATA && Number.isFinite(expected)) {
    const max = Number.isFinite(ambientAudio.duration) && ambientAudio.duration > 0 ? Math.max(0, ambientAudio.duration - .08) : expected;
    const target = Math.max(0, Math.min(max, expected));
    if (changed || Math.abs(ambientAudio.currentTime - target) > .65) {
      try { ambientAudio.currentTime = target; } catch { /* metadata pending */ }
    }
  }
  if (ambient.playing) {
    if (ambientAudio.paused) ambientAudio.play().then(() => {
      if (!tuned) ambientAudio.pause();
    }).catch(() => {
      if (tuned) hint('Your browser blocked audio. Click LEAVE FREQUENCY, then TUNE IN again.', true);
    });
  } else { ambientAudio.pause(); }
}

function onState(next) {
  const previous = state;
  state = normalizeState(next);
  if (advancingRevision !== null && state.revision !== advancingRevision) advancingRevision = null;
  if (!previous || previous.revision !== state.revision || previous.trackId !== state.trackId || previous.playing !== state.playing) syncAudio();
  if (!previous || previous.ambience.revision !== state.ambience.revision || previous.ambience.trackId !== state.ambience.trackId || previous.ambience.playing !== state.ambience.playing) syncAmbience();
  if (!previous || previous.station !== state.station) renderLibrary();
  updateDisplay();
  showLost();
}
function setTuned(value) {
  tuned = value;
  if (tuned) {
    // This is triggered by an actual click; a browser gesture unlocks audio.
    syncAudio();
    syncAmbience();
    if (!trackFor() && !ambientTrackFor()) hint('Tuned in. Waiting for the GM to start playback.');
    showLost();
  } else { audio.pause(); ambientAudio.pause(); hint('Audio muted on this device. The shared radio and ambience keep going.'); }
  updateDisplay();
}

// Each command updates only the requested layer's transport clock/revision.
// We write a single station snapshot so local demo and Firebase see an atomic mix.
async function send(next, layer = 'radio') {
  if (!isGM || busyWriting) return;
  busyWriting = true; updatePanel();
  const base = normalizeState(state);
  const timestamp = hasFirebase ? firebase.serverTimestamp() : Date.now();
  const payload = layer === 'ambience'
    ? { ...base, ambience: {
        trackId: next.trackId ?? null, playing: Boolean(next.playing),
        positionMs: Math.max(0, Number(next.positionMs) || 0),
        revision: Number(base.ambience.revision || 0) + 1,
        startedAt: timestamp
      } }
    : { ...base,
        station: stationIsValid(next.station) ? next.station : base.station,
        mode: next.mode, trackId: next.trackId ?? null, playing: Boolean(next.playing),
        positionMs: Math.max(0, Number(next.positionMs) || 0),
        resume: next.resume ?? null,
        combatActive: next.combatActive === undefined ? base.combatActive : Boolean(next.combatActive),
        combatReturn: next.combatReturn === undefined ? base.combatReturn : (next.combatReturn ?? null),
        revision: Number(base.revision || 0) + 1,
        startedAt: timestamp
      };
  try {
    if (!hasFirebase) {
      localStorage.setItem(demoKey, JSON.stringify(payload));
      onState(payload);
      demoChannel?.postMessage(payload);
    } else {
      await firebase.set(dataRef, payload);
    }
  } catch (error) { notify(`Broadcast command failed: ${error.message}`); advancingRevision = null; }
  finally { busyWriting = false; updatePanel(); }
}
// Combat takes over only Channel A. We save the exact radio state to restore on exit;
// Channel B's playing soundscape, playhead, and revision are never touched.
function radioSnapshot(s = state) {
  return { mode: s?.mode || 'off', trackId: s?.trackId ?? null,
    playing: Boolean(s?.playing), positionMs: currentPosition(s), resume: s?.resume || null };
}
async function toggleCombat() {
  if (!isGM || busyWriting) return;
  if (state?.combatActive) {
    const previous = state.combatReturn;
    const target = previous && ['music', 'announcement', 'off'].includes(previous.mode)
      ? previous : { mode: 'off', trackId: null, playing: false, positionMs: 0, resume: null };
    await send({ ...target, combatActive: false, combatReturn: null });
    return;
  }
  if (!library.combat.length) { notify('Add combat tracks to playlist.json first.'); return; }
  // Broadcast commands must not silently opt this device back into audio.
  await send({ mode: 'combat', trackId: library.combat[0].id, playing: true,
    positionMs: 0, resume: null, combatActive: true, combatReturn: radioSnapshot() });
}
async function playTrack(kind, trackId) {
  if (!isGM || !list(kind).some((t) => t.id === trackId)) return;
  // Explicit Tune In is the only way to enable local listening.
  let resume = null;
  if (kind === 'announcement') {
    if (state?.mode === 'announcement') resume = state.resume || null;
    else if (['music', 'combat'].includes(state?.mode) && trackFor())
      resume = { mode: state.mode, trackId: state.trackId,
        positionMs: currentPosition(), playing: state.playing };
  }
  await send({ mode: kind, trackId, playing: true, positionMs: 0, resume });
}
async function pauseResume() {
  if (!trackFor()) return;
  await send({ ...state, positionMs: currentPosition(), playing: !state.playing });
}
async function stop() { await send({ mode: 'off', trackId: null, playing: false, positionMs: 0, resume: null }); }
async function adjacentMusic(direction) {
  const kind = activeRotation();
  const tracks = list(kind);
  if (!tracks.length) return;
  const currentId = state?.mode === 'announcement' ? state.resume?.trackId : state?.trackId;
  const currentIndex = tracks.findIndex((t) => t.id === currentId);
  const nextIndex = currentIndex < 0 ? 0 : (currentIndex + direction + tracks.length) % tracks.length;
  await playTrack(kind, tracks[nextIndex].id);
}
async function restoreRadio() {
  if (!isGM || state?.mode !== 'announcement') return;
  const resume = state.resume;
  const mode = resume?.mode === 'combat' ? 'combat' : 'music'; // Supports old saved bulletins.
  if (!resume || !list(mode).some((t) => t.id === resume.trackId)) { await stop(); return; }
  await send({ mode, trackId: resume.trackId,
    playing: resume.playing !== false, positionMs: Number(resume.positionMs) || 0, resume: null });
}
// Ambient files loop locally and never trigger radio's auto-next logic.
async function playAmbience(trackId) {
  if (!isGM || !library.ambience.some((t) => t.id === trackId)) return;
  // Keep the GM's local audio muted when they have left the frequency.
  await send({ trackId, playing: true, positionMs: 0 }, 'ambience');
}
async function pauseResumeAmbience() {
  if (!ambientTrackFor()) return;
  await send({ ...state.ambience, positionMs: ambientPosition(), playing: !state.ambience.playing }, 'ambience');
}
async function stopAmbience() {
  await send({ ...defaultAmbience(), playing: false }, 'ambience');
}
async function adjacentAmbience(direction) {
  if (!library.ambience.length) return;
  const index = library.ambience.findIndex((t) => t.id === state?.ambience?.trackId);
  const nextIndex = index < 0 ? 0 : (index + direction + library.ambience.length) % library.ambience.length;
  await playAmbience(library.ambience[nextIndex].id);
}

async function ended() {
  if (!isGM || !state?.playing || advancingRevision === state.revision || busyWriting) return;
  advancingRevision = state.revision;
  if (state.mode === 'announcement') await restoreRadio();
  else if (state.mode === 'music' || state.mode === 'combat') await adjacentMusic(1);
  else advancingRevision = null;
}

function hookButtons() {
  $('tuneButton').addEventListener('click', () => setTuned(!tuned));
  // Two-segment volume scale: new 100% = former 10% loudness;
  // new 200% = former 100% (browser audio volume 1.0).
  // Neither slider changes the Firebase broadcast: volumes are local per listener.
  const volumeGain = (level) => {
    const value = Math.max(0, Math.min(200, Number(level) || 0));
    return value <= 100 ? value / 1000 : 0.1 + (value - 100) * 0.009;
  };
  const safeVolume = (level) => Math.max(0, Math.min(200, Math.round(Number(level) || 0)));
  const initializeVolume = (sliderId, labelId, player, savedKey, previousKey) => {
    // Old saved values ranged 0–100 in actual loudness. Preserve quiet
    // preferences <=10%, but cap louder old values at the safer new 100%.
    const saved = localStorage.getItem(savedKey);
    const oldValue = localStorage.getItem(previousKey);
    const initial = saved !== null ? safeVolume(saved)
      : oldValue !== null ? safeVolume(Math.min(10, Math.max(0, Number(oldValue) || 0)) * 10)
      : 100;
    const slider = $(sliderId);
    slider.value = String(initial);
    setVolume(player, { level: volumeGain(initial) });
    $(labelId).textContent = `${initial}%`;
    localStorage.setItem(savedKey, String(initial));
    // Gentle pointer-only detent around normal volume (100%).
    // Keyboard arrows bypass the detent so fine adjustments remain possible.
    let pointerDragging = false;
    slider.addEventListener('pointerdown', () => { pointerDragging = true; });
    for (const eventName of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      slider.addEventListener(eventName, () => { pointerDragging = false; });
    }
    slider.addEventListener('input', (event) => {
      const raw = safeVolume(event.target.value);
      const selected = pointerDragging && Math.abs(raw - 100) <= 4 ? 100 : raw;
      slider.value = String(selected);
      setVolume(player, { level: volumeGain(selected) });
      $(labelId).textContent = `${selected}%`;
      localStorage.setItem(savedKey, String(selected));
    });
  };
  initializeVolume('volumeSlider', 'volumeLabel', audio, 'rmr-volume-v2', 'rmr-volume');
  initializeVolume('ambientVolumeSlider', 'ambientVolumeLabel', ambientAudio,
    'rmr-ambience-volume-v2', 'rmr-ambience-volume');
  $('gmAccessButton').addEventListener('click', () => {
    controlsOpen = !controlsOpen; updatePanel();
    if (controlsOpen) $('gmPanel').scrollIntoView({ block: 'start', behavior: 'smooth' });
  });
  $('combatToggle').addEventListener('click', toggleCombat);
  $('stationSelect').addEventListener('change', async (event) => {
    const selected = event.target.value;
    if (!isGM || busyWriting || state?.combatActive || !stationIsValid(selected)) {
      event.target.value = state?.station || DEFAULT_STATION;
      return;
    }
    if (selected === state?.station) return;
    const tracks = library.music.filter((track) => track.station === selected);
    if (!tracks.length) {
      notify('No songs are assigned to that station.');
      event.target.value = state?.station || DEFAULT_STATION;
      return;
    }
    // Change both station and selected song in one synchronized Firebase write.
    await send({ station: selected, mode: 'music', trackId: tracks[0].id,
      playing: true, positionMs: 0, resume: null });
  });
  $('pauseButton').addEventListener('click', pauseResume);
  $('backButton').addEventListener('click', () => adjacentMusic(-1));
  $('nextButton').addEventListener('click', () => adjacentMusic(1));
  $('stopButton').addEventListener('click', stop);
  $('resumeMusicButton').addEventListener('click', restoreRadio);
  $('ambientPauseButton').addEventListener('click', pauseResumeAmbience);
  $('ambientBackButton').addEventListener('click', () => adjacentAmbience(-1));
  $('ambientNextButton').addEventListener('click', () => adjacentAmbience(1));
  $('ambientStopButton').addEventListener('click', stopAmbience);
  $('ambientSeek').addEventListener('pointerdown', () => { ambienceSeekDragging = true; });
  $('ambientSeek').addEventListener('pointerup', () => { ambienceSeekDragging = false; });
  $('ambientSeek').addEventListener('change', async (event) => {
    ambienceSeekDragging = false;
    const dur = durationMs(ambientTrackFor(), ambientAudio);
    if (dur > 0 && isGM) await send({ ...state.ambience, positionMs: dur * (Number(event.target.value) / 1000) }, 'ambience');
  });
  $('gmSeek').addEventListener('pointerdown', () => { seekDragging = true; });
  $('gmSeek').addEventListener('pointerup', () => { seekDragging = false; });
  $('gmSeek').addEventListener('change', async (event) => {
    seekDragging = false;
    const dur = durationMs(trackFor());
    if (dur > 0 && isGM) await send({ ...state, positionMs: dur * (Number(event.target.value) / 1000) });
  });
  $('loginForm').addEventListener('submit', async (event) => {
    event.preventDefault(); $('loginError').textContent = '';
    try {
      if (!auth || !firebase) throw new Error('Firebase is not connected.');
      await firebase.signInWithEmailAndPassword(auth, $('gmEmail').value.trim(), $('gmPassword').value);
      $('gmPassword').value = '';
      if (auth.currentUser?.uid !== CONFIG.gmUid) {
        $('loginError').textContent = 'This account is not the configured GM UID. See README.';
        return;
      }
      notify('Broadcast console unlocked.');
    } catch (error) { $('loginError').textContent = `Sign-in failed: ${error.message}`; }
  });
  $('signOutButton').addEventListener('click', async () => {
    try { await firebase.signOut(auth); notify('Signed out of the console.'); }
    catch (error) { notify(`Could not sign out: ${error.message}`); }
  });
  // Never let a delayed media event restart local audio while disconnected.
  audio.addEventListener('play', () => { if (!tuned) audio.pause(); });
  ambientAudio.addEventListener('play', () => { if (!tuned) ambientAudio.pause(); });
  audio.addEventListener('loadedmetadata', () => { syncAudio(); updateProgress(); });
  ambientAudio.addEventListener('loadedmetadata', () => { syncAmbience(); updateAmbientProgress(); });
  ambientAudio.addEventListener('error', () => {
    if (ambientAudio.src) hint('The ambience file could not be loaded. Check playlist.json.', true);
  });
  audio.addEventListener('ended', ended);
  audio.addEventListener('error', () => {
    if (audio.src) hint('The recording could not be loaded. Check its path/URL in playlist.json.', true);
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { syncAudio(); syncAmbience(); } });
  window.addEventListener('storage', (event) => {
    if (!hasFirebase && event.key === demoKey && event.newValue) {
      try { onState(JSON.parse(event.newValue)); } catch { /* ignore malformed storage */ }
    }
  });
}

function startDemo() {
  updateConnection('LOCAL DEMO', false);
  $('modeDescription').textContent = 'LOCAL PREVIEW • SAME-BROWSER TABS ONLY';
  $('gmPanel').hidden = false;
  try { onState(JSON.parse(localStorage.getItem(demoKey) || 'null') || defaultState()); }
  catch { onState(defaultState()); }
  if ('BroadcastChannel' in window) {
    demoChannel = new BroadcastChannel(demoKey);
    demoChannel.onmessage = (event) => { if (event.data) onState(event.data); };
  }
}

async function startFirebase() {
  updateConnection('CONNECTING');
  $('modeDescription').textContent = 'SHARED FREQUENCY • LIVE SYNC ENABLED';
  try {
    const ver = '11.10.0';
    const [{ initializeApp }, authModule, dbModule] = await Promise.all([
      import(`https://www.gstatic.com/firebasejs/${ver}/firebase-app.js`),
      import(`https://www.gstatic.com/firebasejs/${ver}/firebase-auth.js`),
      import(`https://www.gstatic.com/firebasejs/${ver}/firebase-database.js`)
    ]);
    const app = initializeApp(CONFIG.firebase);
    auth = authModule.getAuth(app);
    const db = dbModule.getDatabase(app);
    firebase = { ...authModule, ...dbModule };
    dataRef = dbModule.ref(db, `stations/${stationId}`);
    dbModule.onValue(dbModule.ref(db, '.info/serverTimeOffset'), (snapshot) => {
      offsetMs = Number(snapshot.val()) || 0;
    });
    dbModule.onValue(dbModule.ref(db, '.info/connected'), (snapshot) => {
      connected = snapshot.val() === true;
      updateConnection(connected ? 'LIVE CONNECTION' : 'RECONNECTING', connected, !connected);
    });
    let stationUnsubscribe = null;
    authModule.onAuthStateChanged(auth, async (user) => {
      isGM = Boolean(user && !user.isAnonymous && user.uid === CONFIG.gmUid);
      updatePanel();
      // Re-subscribe on identity changes. A listener started before auth or
      // surviving a sign-out can fail permanently with permission_denied.
      if (stationUnsubscribe) { stationUnsubscribe(); stationUnsubscribe = null; }
      if (user) {
        stationUnsubscribe = dbModule.onValue(dataRef, (snapshot) => onState(snapshot.val()), (error) => {
          updateConnection('ACCESS ERROR', false, true);
          notify(`Database read failed: ${error.message}. Check your rules.`);
        });
      }
      if (!user) {
        try { await authModule.signInAnonymously(auth); }
        catch (error) { notify(`Anonymous sign-in failed: ${error.message}. Enable it in Firebase.`); }
      }
      if (user && !user.isAnonymous && !isGM) {
        $('loginError').textContent = 'Signed in, but this account UID is not listed as the GM in config.js.';
      }
    });
  } catch (error) {
    updateConnection('SETUP ERROR', false, true);
    $('modeDescription').textContent = 'FIREBASE SETUP ERROR • SEE README';
    hint(`Could not connect to Firebase: ${error.message}`, true);
    notify('Firebase connection failed. Double-check config.js and the Firebase console.');
  }
}

async function main() {
  hookButtons();
  await loadLibrary();
  if (hasFirebase) await startFirebase(); else startDemo();
  setInterval(() => {
    updateProgress();
    updateAmbientProgress();
    if (tuned && state?.playing && trackFor()) syncAudio();
    if (tuned && state?.ambience?.playing && ambientTrackFor()) syncAmbience();
    if (isGM && state?.playing && trackFor()) {
      const duration = durationMs(trackFor());
      if (duration > 0 && currentPosition() >= duration - 150) ended();
    }
  }, 1000);
}
main();
