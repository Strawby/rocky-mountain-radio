/**
 * Measures every local track with ffmpeg and saves a `gain` in dB in playlist.json, so all of them sound about
 * equally loud. The audio files are only read. app.js applies the gain on top of each listener's own volume.
 *
 *   node tools/measure-loudness.mjs            measure and save
 *   node tools/measure-loudness.mjs --dry-run  measure and list only
 *   node tools/measure-loudness.mjs --playlist <file>
 *
 * Run it again whenever tracks were added or replaced. It always starts from the files, so running it twice
 * changes nothing.
 */
import { execFile, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

/** Loudness to aim for, in LUFS. Ambience is left as it is. */
export const TARGETS = { music: -18, combat: -18, announcements: -16 };
/** A boost never lifts the highest true peak above this, in dBTP. */
export const CEILING = -1;
const round = (n) => Math.round(n * 10) / 10 || 0;

/** The summary ffmpeg's ebur128 filter prints at the end: { loudness, peak }, or null for silence. */
export function readSummary(text) {
  const summary = text.slice(text.lastIndexOf('Summary:'));
  const loudness = Number(/\bI:\s+(-?[\d.]+) LUFS/.exec(summary)?.[1]), peak = Number(/\bPeak:\s+(-?[\d.]+) dBFS/.exec(summary)?.[1]);
  return summary.startsWith('Summary:') && Number.isFinite(loudness) && loudness > -70 && Number.isFinite(peak) ? { loudness, peak } : null;
}

/** Turning down is always fine. Turning up stops where the peaks would clip. `short` is what is then missing. */
export function gainFor({ loudness, peak }, target) {
  const wanted = round(target - loudness), room = Math.max(0, Math.floor((CEILING - peak) * 10 + 1e-6) / 10), gain = Math.min(wanted, room);
  return { gain, short: round(wanted - gain) };
}

const run = promisify(execFile);
async function measure(file) {
  const { stderr } = await run('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-map', '0:a:0', '-af', 'ebur128=peak=true:framelog=quiet', '-f', 'null', '-'], { maxBuffer: 1 << 26, windowsHide: true });
  const found = readSummary(stderr);
  if (!found) throw new Error('no loudness found, the file may be silent');
  return found;
}

function requireFfmpeg() {
  if (!spawnSync('ffmpeg', ['-version'], { windowsHide: true }).error) return;
  console.error(`ffmpeg is not installed, so nothing was measured or changed. Install it, open a new terminal, and try again:
  Windows:  winget install Gyan.FFmpeg
  macOS:    brew install ffmpeg
  Linux:    sudo apt install ffmpeg`);
  process.exit(1);
}

async function main(args) {
  requireFfmpeg();
  const at = args.indexOf('--playlist'), path = at < 0 ? fileURLToPath(new URL('../playlist.json', import.meta.url)) : args[at + 1];
  const text = await readFile(path, 'utf8'), playlist = JSON.parse(text);
  const jobs = Object.keys(TARGETS).flatMap((kind) => (playlist[kind] ?? []).map((track) => ({ kind, track }))), problems = [], total = jobs.length;
  const results = [];
  let done = 0;
  const work = async () => {
    for (let job; (job = jobs.shift());) {
      const { kind, track } = job;
      try {
        if (/^[a-z]+:\/\//i.test(track.src)) throw new Error('not a local file');
        const file = join(dirname(path), decodeURIComponent(track.src));
        if (!existsSync(file)) throw new Error('the file is missing');
        const { loudness, peak } = await measure(file), { gain, short } = gainFor({ loudness, peak }, TARGETS[kind]);
        Object.assign(job, { loudness, peak, short });
        track.gain = gain;
        results.push(job);
      } catch (error) { problems.push(`${track.title ?? track.id}: ${String(error.stderr || error.message).trim().split('\n').at(-1)}`); }
      if (++done % 25 === 0 || done === total) console.log(`${done} of ${total}`);
    }
  };
  // Half the processor, so the computer stays usable.
  await Promise.all(Array.from({ length: Math.max(1, Math.floor(availableParallelism() / 2)) }, work));

  for (const kind of Object.keys(TARGETS)) {
    const rows = results.filter((result) => result.kind === kind);
    if (!rows.length) continue;
    const range = (values) => `${round(Math.min(...values))} to ${round(Math.max(...values))}`;
    console.log(`\n${kind}: ${rows.length} tracks, target ${TARGETS[kind]} LUFS\n  before  ${range(rows.map((r) => r.loudness))} LUFS\n  after   ${range(rows.map((r) => r.loudness + r.track.gain))} LUFS\n  gain    ${range(rows.map((r) => r.track.gain))} dB`);
  }
  const short = results.filter((result) => result.short > 0).sort((a, b) => b.short - a.short);
  console.log(`\n${short.length ? `${short.length} tracks stay below the target, because louder would clip their peaks:` : 'Every measured track reaches its target.'}`);
  for (const { track, kind, short: missing, loudness, peak } of short) console.log(`  ${missing.toFixed(1)} dB short  ${track.title ?? track.id} (${track.artist ?? 'unknown'}, ${kind}): ${loudness} LUFS, peak ${peak} dBTP, gain ${track.gain}`);
  if (problems.length) console.log(`\nNot measured, left as they were:\n${problems.map((line) => `  ${line}`).join('\n')}`);

  if (args.includes('--dry-run')) console.log('\nNothing was saved (--dry-run).');
  else {
    // A complete file or the old one, never half of it.
    const saved = JSON.stringify(playlist, null, 2) + (text.endsWith('\n') ? '\n' : '');
    await writeFile(`${path}.new`, text.includes('\r\n') ? saved.replace(/\n/g, '\r\n') : saved);
    await rename(`${path}.new`, path);
    console.log(`\nSaved in ${path}`);
  }
  if (problems.length) process.exitCode = 1;
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main(process.argv.slice(2));
