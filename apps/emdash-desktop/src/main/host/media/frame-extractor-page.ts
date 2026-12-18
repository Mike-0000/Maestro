/**
 * The page the hidden frame-extraction window loads from the loopback server. It decodes the
 * video with Chromium's `<video>` element and posts JPEGs back to the same origin.
 *
 * The main process drives it with `executeJavaScript`:
 * - `probe()` resolves `{ ok: true, duration, width, height }` once metadata is loaded.
 * - `extract(job)` seeks to each timestamp, draws it, posts individual frames and finished
 *   sheets, and resolves `{ ok: true }`.
 * Neither rejects: failures resolve `{ ok: false, stage, message }` because Electron does not
 * pass a thrown error's message through `executeJavaScript`.
 */

/** Stage of a page failure: `decode` failures may succeed with ffmpeg instead. */
export type FramePageStage = 'decode' | 'seek' | 'draw' | 'upload';

export type FramePageFailure = { ok: false; stage: FramePageStage; message: string };

export type FramePageProbe =
  | { ok: true; duration: number; width: number; height: number }
  | FramePageFailure;

export type FramePageJob = {
  timestamps: number[];
  sheets: { firstFrame: number; lastFrame: number; columns: number; rows: number }[];
  frameWidth: number;
  individualFrames: boolean;
};

export type FramePageExtract = { ok: true } | FramePageFailure;

/** Per seek; a stalled seek fails the extraction instead of hanging it. */
export const SEEK_TIMEOUT_MS = 5000;
/** Waiting for metadata. */
export const PROBE_TIMEOUT_MS = 20000;

const SCRIPT = String.raw`
'use strict';
const video = document.getElementById('v');
const SEEK_TIMEOUT_MS = ${SEEK_TIMEOUT_MS};
const PROBE_TIMEOUT_MS = ${PROBE_TIMEOUT_MS};
const LABEL_HEIGHT = 22;
const GAP = 4;

function fail(stage, message) {
  return { ok: false, stage, message: String(message) };
}

function mediaErrorText() {
  const error = video.error;
  if (!error) return 'the video could not be loaded';
  const names = { 1: 'aborted', 2: 'network error', 3: 'decode error', 4: 'format not supported' };
  const name = names[error.code] || 'error ' + error.code;
  return error.message ? name + ': ' + error.message : name;
}

function waitFor(eventName, timeoutMs, onTimeout) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(onTimeout));
    }, timeoutMs);
    const done = () => {
      cleanup();
      resolve();
    };
    const failed = () => {
      cleanup();
      reject(new Error(mediaErrorText()));
    };
    function cleanup() {
      clearTimeout(timer);
      video.removeEventListener(eventName, done);
      video.removeEventListener('error', failed);
    }
    video.addEventListener(eventName, done);
    video.addEventListener('error', failed);
  });
}

async function knownDuration() {
  if (Number.isFinite(video.duration)) return video.duration;
  // Recorded WebM and fragmented MP4 can report Infinity until the end has been seen.
  const changed = waitFor('durationchange', SEEK_TIMEOUT_MS, 'the duration could not be read');
  video.currentTime = 1e101;
  await changed;
  const duration = video.duration;
  const back = waitFor('seeked', SEEK_TIMEOUT_MS, 'seeking back to the start stalled');
  video.currentTime = 0;
  await back;
  return duration;
}

window.probe = async () => {
  try {
    if (video.error) return fail('decode', mediaErrorText());
    if (video.readyState < 1) {
      await waitFor('loadedmetadata', PROBE_TIMEOUT_MS, 'the video metadata did not load');
    }
    const duration = await knownDuration();
    if (!video.videoWidth || !video.videoHeight) {
      return fail('decode', 'the file has no video track Chromium can decode');
    }
    return { ok: true, duration, width: video.videoWidth, height: video.videoHeight };
  } catch (error) {
    return fail('decode', error && error.message ? error.message : error);
  }
};

async function seekTo(time) {
  const seeked = waitFor('seeked', SEEK_TIMEOUT_MS, 'seeking to ' + time.toFixed(3) + 's stalled');
  video.currentTime = time;
  await seeked;
}

function toJpeg(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('the canvas could not be encoded'))),
      'image/jpeg',
      0.85
    );
  });
}

async function post(route, blob) {
  const response = await fetch(route, { method: 'POST', body: blob });
  if (!response.ok) throw new Error('saving ' + route + ' failed with HTTP ' + response.status);
}

function label(ctx, x, y, width, frame, time) {
  ctx.fillStyle = '#000';
  ctx.fillRect(x, y, width, LABEL_HEIGHT);
  ctx.fillStyle = '#fff';
  ctx.font = 'bold 14px sans-serif';
  ctx.textBaseline = 'middle';
  ctx.fillText('#' + frame + '  ' + time.toFixed(2) + 's', x + 6, y + LABEL_HEIGHT / 2);
}

window.extract = async (job) => {
  const width = job.frameWidth;
  const height = Math.max(1, Math.round((width * video.videoHeight) / video.videoWidth));
  const frameCanvas = document.createElement('canvas');
  frameCanvas.width = width;
  frameCanvas.height = height;
  const frameCtx = frameCanvas.getContext('2d');
  const cellHeight = height + LABEL_HEIGHT;

  for (let s = 0; s < job.sheets.length || (s === 0 && job.sheets.length === 0); s++) {
    const sheet = job.sheets[s];
    const first = sheet ? sheet.firstFrame : 1;
    const last = sheet ? sheet.lastFrame : job.timestamps.length;
    let sheetCanvas = null;
    let sheetCtx = null;
    if (sheet) {
      sheetCanvas = document.createElement('canvas');
      sheetCanvas.width = sheet.columns * width + (sheet.columns + 1) * GAP;
      sheetCanvas.height = sheet.rows * cellHeight + (sheet.rows + 1) * GAP;
      sheetCtx = sheetCanvas.getContext('2d');
      sheetCtx.fillStyle = '#1b1b1b';
      sheetCtx.fillRect(0, 0, sheetCanvas.width, sheetCanvas.height);
    }
    for (let frame = first; frame <= last; frame++) {
      const time = job.timestamps[frame - 1];
      try {
        await seekTo(time);
      } catch (error) {
        return fail(video.error ? 'decode' : 'seek', error.message);
      }
      try {
        frameCtx.drawImage(video, 0, 0, width, height);
      } catch (error) {
        return fail('draw', error && error.message ? error.message : error);
      }
      try {
        if (job.individualFrames) await post('frame/' + frame, await toJpeg(frameCanvas));
      } catch (error) {
        return fail('upload', error.message);
      }
      if (sheetCtx) {
        const slot = frame - first;
        const x = GAP + (slot % sheet.columns) * (width + GAP);
        const y = GAP + Math.floor(slot / sheet.columns) * (cellHeight + GAP);
        sheetCtx.drawImage(frameCanvas, x, y);
        label(sheetCtx, x, y + height, width, frame, time);
      }
    }
    if (sheetCanvas) {
      try {
        await post('sheet/' + (s + 1), await toJpeg(sheetCanvas));
      } catch (error) {
        return fail('upload', error.message);
      }
    }
  }
  return { ok: true };
};
`;

/** The full page: a muted `<video>` on the same origin and the driver script. */
export const FRAME_EXTRACTOR_PAGE = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>frames</title></head>
<body>
<video id="v" src="video" preload="auto" muted playsinline></video>
<script>${SCRIPT}</script>
</body>
</html>
`;
