import { chromium, type Page } from '@playwright/test';
import { ask, onAPageOfItsOwn } from './engine';
import { isMp4, readMp4, videoTrack } from './mp4';

export interface VideoFixtureOptions {
  width?: number;
  height?: number;
  seconds?: number;
  fps?: number;
  /**
   * Ask for WebM rather than MP4.
   *
   * The video tools read MP4 and MOV themselves and fall back to a slower
   * path - seek to each frame, draw it, re-encode - for anything else the
   * browser will merely play. A WebM is the way to reach that fallback on a
   * browser whose MP4 support is fine, and the fallback is worth reaching:
   * it is where the frame rate is guessed and where `duration` decides how
   * many frames get written.
   */
  prefer?: 'mp4' | 'webm';
  /**
   * Give the clip a soundtrack.
   *
   * A tone from an oscillator, mixed into the recording as a second track.
   * Off by default and cached separately, so every test that wants a picture
   * and nothing else goes on getting the silent clip it always had.
   *
   * It exists for extract-audio-from-video, where a clip with no sound in it
   * is not a fixture but a different test: the tool's whole job is to find
   * the audio track, and it would refuse a silent file for the correct
   * reason while proving nothing about the job.
   */
  withSound?: boolean;
}

/**
 * Recordings already made by this worker, by their settings.
 *
 * A recording is wall-clock: a three-second clip costs three seconds however
 * fast the machine is, and it is the one cost in this suite that parallelism
 * cannot touch. Most tests only need "a clip", not "a freshly recorded clip",
 * so identical settings return the same bytes rather than paying the three
 * seconds again. Each Playwright worker is its own process, so the cache is
 * per worker and needs no locking.
 *
 * A test that truly needs two distinct recordings has only to vary the
 * settings - and none currently does: the tests that compare two files
 * compare a source against what a tool made from it, which caching serves
 * better, not worse, since the source is bit-for-bit the same both times.
 */
const recordings = new Map<string, { bytes: Buffer; mimeType: string }>();

/**
 * The clips an engine under test recorded for itself, and which engine it was.
 *
 * canDecodeVideo() reads this; the last part of its note says what an
 * engine's no to its own recording is taken to mean.
 */
const recordedHere = new WeakMap<Buffer, string>();

function engineOf(page: Page): string {
  return page.context().browser()?.browserType().name() ?? 'unknown';
}

/**
 * A real video, recorded by the browser under test from a canvas animation.
 *
 * Encoding H.264 in Node would mean vendoring an encoder; the browser already
 * has one, and etoolbox's own JavaScript tests build their fixtures the same
 * way (see the fixture notes in tools/trim-video/README.md). MediaRecorder in
 * this Chromium reports support for video/mp4;codecs=avc1, which is the
 * container the video tools take their fast path on - it falls back to WebM
 * only if that ever stops being true, and returns which it produced so a test
 * can say so rather than guess.
 *
 * The picture is a colour that changes over time with a bar sweeping across
 * it, so a frame grabbed at two seconds is visibly not the frame at zero and a
 * trimmed section can be told from the part that was cut.
 *
 * Duration is wall-clock, so it lands near the number asked for rather than on
 * it. Tests assert with a tolerance, which is the honest way to treat it.
 */
export async function recordVideo(
  page: Page,
  options: VideoFixtureOptions = {},
): Promise<{ bytes: Buffer; mimeType: string }> {
  const settings = {
    width: options.width ?? 320,
    height: options.height ?? 240,
    seconds: options.seconds ?? 3,
    fps: options.fps ?? 20,
    prefer: options.prefer ?? 'mp4',
    withSound: options.withSound ?? false,
  };

  const key = JSON.stringify(settings);
  const cached = recordings.get(key);
  if (cached) return cached;

  // WebKit has no MediaRecorder, so the page under test cannot make the clip
  // when the suite is running in Safari's engine. The clip is only a fixture
  // - bytes handed to a tool - and the tool does not care which engine
  // encoded them, so one is borrowed from Chromium rather than giving up the
  // video tools on Safari entirely. That mattered: it was two hundred and
  // twenty-eight failures, none of them about the site.
  //
  // Once per worker, because the recording is cached above and a browser
  // launch is far more expensive than the recording it wraps.
  const canRecord = await page.evaluate(() => typeof MediaRecorder === 'function');
  if (!canRecord) {
    const lender = await chromium.launch();
    try {
      const borrowed = await lender.newPage();
      const made = await record(borrowed, settings);
      recordings.set(key, made);
      return made;
    } finally {
      await lender.close();
    }
  }

  const made = await record(page, settings);
  recordedHere.set(made.bytes, engineOf(page));
  recordings.set(key, made);
  return made;
}

/** The recording itself, wherever it is being done. */
async function record(
  page: Page,
  settings: {
    width: number; height: number; seconds: number; fps: number;
    prefer: string; withSound: boolean;
  },
): Promise<{ bytes: Buffer; mimeType: string }> {
  const result = await page.evaluate(async (opts) => {
    const canvas = document.createElement('canvas');
    canvas.width = opts.width;
    canvas.height = opts.height;
    const context = canvas.getContext('2d')!;

    const preferred = opts.prefer === 'webm'
      ? ['video/webm;codecs=vp8', 'video/webm']
      : [
        'video/mp4;codecs=avc1.42E01E',
        'video/mp4',
        'video/webm;codecs=vp8',
        'video/webm',
      ];
    const mimeType = preferred.find((type) => MediaRecorder.isTypeSupported(type)) ?? '';

    const stream = canvas.captureStream(opts.fps);

    // The soundtrack, when one was asked for. An oscillator through a
    // MediaStreamDestination is the only way to get a real audio track into a
    // MediaRecorder without a microphone, and a microphone is not something a
    // test runner has. 440 Hz at a quarter of full scale: loud enough to be
    // unmistakable in the samples that come back, quiet enough not to clip.
    let audio: { context: AudioContext; oscillator: OscillatorNode } | null = null;
    if (opts.withSound) {
      const context = new AudioContext();
      const oscillator = context.createOscillator();
      oscillator.frequency.value = 440;
      const level = context.createGain();
      level.gain.value = 0.25;
      const destination = context.createMediaStreamDestination();
      oscillator.connect(level).connect(destination);
      oscillator.start();
      for (const track of destination.stream.getAudioTracks()) stream.addTrack(track);
      audio = { context, oscillator };
    }

    const recorder = new MediaRecorder(stream, {
      mimeType,
      videoBitsPerSecond: 1_200_000,
    });

    const chunks: Blob[] = [];
    const hush = () => {
      if (!audio) return;
      audio.oscillator.stop();
      void audio.context.close();
      audio = null;
    };
    recorder.ondataavailable = (event) => {
      if (event.data.size > 0) chunks.push(event.data);
    };
    const stopped = new Promise<void>((resolve) => { recorder.onstop = () => resolve(); });

    // One frame drawn before recording starts, so the first captured frame is
    // never a blank canvas.
    const draw = (elapsed: number): void => {
      const progress = Math.min(1, elapsed / opts.seconds);
      context.fillStyle = `hsl(${Math.floor(progress * 300)} 80% 50%)`;
      context.fillRect(0, 0, opts.width, opts.height);
      context.fillStyle = '#000000';
      context.fillRect(progress * (opts.width - 24), 0, 24, opts.height);
      context.fillStyle = '#ffffff';
      context.font = '20px monospace';
      context.fillText(elapsed.toFixed(2), 8, opts.height - 10);
    };

    draw(0);
    recorder.start();

    const started = performance.now();
    await new Promise<void>((resolve) => {
      // A timer rather than requestAnimationFrame: rAF can be throttled in a
      // backgrounded or headless page, and a fixture that is sometimes half
      // the length asked for is worse than one a fraction of a frame off.
      const timer = setInterval(() => {
        const elapsed = (performance.now() - started) / 1000;
        if (elapsed >= opts.seconds) {
          clearInterval(timer);
          resolve();
          return;
        }
        draw(elapsed);
      }, Math.round(1000 / opts.fps));
    });

    recorder.stop();
    await stopped;
    stream.getTracks().forEach((track) => track.stop());
    // The oscillator outlives the recording otherwise, and an AudioContext
    // left open in a page the next test reuses is a page that never goes
    // quiet.
    hush();

    const blob = new Blob(chunks, { type: mimeType });
    const bytes = new Uint8Array(await blob.arrayBuffer());

    let binary = '';
    const CHUNK = 0x8000;
    for (let at = 0; at < bytes.length; at += CHUNK) {
      binary += String.fromCharCode(...bytes.subarray(at, at + CHUNK));
    }
    return { base64: btoa(binary), mimeType };
  }, settings);

  return { bytes: Buffer.from(result.base64, 'base64'), mimeType: result.mimeType };
}

/**
 * Skip a test that needs the browser to decode video, where it cannot.
 *
 * WebCodecs is how every video tool here reads frames, and the engine either
 * has it or does not: Playwright's WebKit build has no VideoDecoder,
 * VideoEncoder, MediaRecorder or OffscreenCanvas at all. The tools answer
 * that correctly - video-to-gif says "This browser has no WebCodecs, so
 * frames cannot be decoded" and stops - so there is nothing left to test
 * about turning a clip into anything.
 *
 * Worth saying that this is not a statement about Safari: 17 and newer do
 * have WebCodecs. It is a limit of the build this suite drives, so a skip
 * here means "this engine cannot", not "Safari cannot".
 *
 * The refusal itself is asserted in tests/tools/video.spec.ts, where it
 * belongs - a tool that cannot work should say so, and that is testable in
 * exactly the engine that cannot.
 */
export async function skipWithoutWebCodecs(page: Page): Promise<boolean> {
  return page.evaluate(() => typeof (globalThis as { VideoDecoder?: unknown }).VideoDecoder !== 'function');
}

/**
 * How long canDecodeVideo() watches a canvas for a picture a seek has
 * promised, in milliseconds. See its note for what was measured.
 */
const PATIENCE = 3_000;

/**
 * Can a page on this engine get pictures out of the fixture?
 *
 * A better question than `typeof VideoDecoder`, because the two come apart,
 * and the one the cases behind it need answered: their readers put a clip in
 * a <video>, draw it on a canvas and compare colours. Playwright's WebKit on
 * Windows can do neither half. It has no VideoDecoder, VideoEncoder,
 * MediaRecorder or OffscreenCanvas, and its <video> refuses the fixture,
 * which is the H.264 a browser MediaRecorder writes, as every fixture in this
 * suite is.
 *
 * Asked with a <video> and a canvas of its own, so the answer is the engine's
 * and not a tool's, and with that <video> in the document, which is where
 * the readers put theirs. AND A PLAYER THAT WAS NOT IN THE DOCUMENT, below,
 * says what leaving it out cost.
 *
 * Two different frames rather than one non-black frame. A decoder that
 * produces the first frame and then stops - or a <video> that reports a size
 * it never paints - would pass "is this black", and a tool asked to reverse
 * such a clip has nothing to work with.
 *
 * AND THE PICTURE THAT IS NOT ON THE CANVAS YET
 *
 * `seeked` says the player has the frame, not that a canvas can have it yet.
 * On the Chromium the runners use it comes 3 ms after the seek is asked for
 * at the median, and a drawImage in that same turn can still paint the
 * picture from before the seek. The first version of this read each picture
 * the moment its seek ended. Asked 222 times in two runs about clips that
 * were whole, it read the earlier picture for the later one 4 times, found
 * one picture twice, and answered that a Chromium which had just recorded
 * the clip could not decode it. In the one of the four that was watched
 * every 10 ms, the right picture was there at the next look
 * (A-Box-of-Tools/qa runs 45233553209 and 45235087909).
 *
 * The cost of that answer is not one case. It is remembered for the worker's
 * life and so is the clip, so every later case in that worker that reads a
 * frame skipped as well, with a reason naming a missing codec. One run of the
 * whole suite skipped eleven cases in the two Chrome projects with that
 * reason and stayed green (run 45221450728); the run twelve minutes before it
 * skipped none.
 *
 * So each picture is waited for: the first until the canvas shows anything,
 * the second until it shows something else, PATIENCE at most for each. That
 * is far longer than was measured, because how slow a runner is varies by
 * more than that, and the whole of it is only ever paid by a player that
 * never paints. There was one when this was written. WebKit on the runners
 * reported the clip's size and length, fired `seeked`, and painted nothing:
 * 209 answers out of 209 were no, and the 104 read with their alpha were
 * transparent. It fired requestVideoFrameCallback for those seeks all the
 * same, which is why the canvas is asked and not the callback.
 *
 * AND A PLAYER THAT WAS NOT IN THE DOCUMENT
 *
 * Those 209 were not a missing codec, though this note said so from August to
 * November 2026: that the WebKit build the runners use "has WebCodecs and
 * still cannot decode H.264". Every case that reads a frame skipped on it in
 * both Safari projects. The player this probe made was never put in the
 * document, and on that build a player outside the document gives a canvas
 * nothing.
 *
 * Measured on the runners in both Safari projects, with the player in the
 * document and out of it, read five ways at five moments each time
 * (A-Box-of-Tools/qa run 45499748042):
 *
 *   out of the document   a 2D canvas of either kind, an ImageBitmap and a
 *                         WebGL texture were empty in 60 reads of 60, and
 *                         play() left the clock where it was 12 times of 12
 *   in the document       each held the whole picture in 50 reads of 50,
 *                         1 to 8 ms after `seeked`, and the clock ran
 *
 * It made no difference whether the page was blank, a tool's, or in a browser
 * started for the question; whether the clip was the fixture or one the site
 * had written; or whether canPlayType was called first, which is what the
 * encoder needed (see askThePage below). The clip was being decoded all
 * along: a VideoFrame made from the player outside the document, and drawn,
 * was the right picture in 60 reads of 60.
 *
 * The readers behind those cases have put their players in the document
 * since the turn of October 2026, because a frame callback needs a player
 * that is painted. So for seven weeks they could read on that build what
 * this said nobody could. Now the probe's player goes where theirs do, and
 * comes out again when it has answered.
 *
 * AND A NO FROM THE ENGINE THAT MADE THE CLIP
 *
 * An engine that recorded the clip has the codec. If it then shows no two
 * pictures out of it, a skip would say "this engine cannot decode" about an
 * engine that can, and nobody reads a skip. So that no is thrown: the case
 * fails, with what the clip holds in the message. WebKit borrows its clips
 * from Chromium (see recordVideo above), so its no stays the skip it was.
 *
 * What the clip holds is in the message because there is a second way to
 * that error, found at a desk and not on a runner. A recording made while the
 * machine is starved lasts as long by the clock and can hold a single frame,
 * which is one picture twice whoever reads it. On the runners the thinnest
 * of 489 takes held 57 of the 60 frames asked for.
 */
export async function canDecodeVideo(
  page: Page,
  bytes: Buffer,
  mimeType = 'video/mp4',
): Promise<boolean> {
  // Bounded and remembered from out here, like every other probe - see ask()
  // in lib/engine.ts for why a deadline inside the page is not enough. The
  // fixture's length is in the key because this one is a question about
  // particular bytes, and a different clip is a different question.
  const can = await ask(page, `decode-video:${mimeType}:${bytes.length}`, () =>
    page.evaluate(async ({ data, mimeType, patience }) => {
    const url = URL.createObjectURL(new Blob([new Uint8Array(data)], { type: mimeType }));
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    // In the document, like the players of the readers this answers for: see
    // AND A PLAYER THAT WAS NOT IN THE DOCUMENT in the note above.
    video.style.cssText = 'position:fixed;top:0;left:0;width:320px;height:240px;z-index:2147483647;pointer-events:none';
    try {
      document.body.append(video);
      const ready = new Promise<boolean>((resolve) => {
        video.onloadeddata = () => resolve(true);
        video.onerror = () => resolve(false);
        setTimeout(() => resolve(false), 15_000);
      });
      video.src = url;
      if (!await ready) return false;
      if (!video.videoWidth || !video.duration || !Number.isFinite(video.duration)) return false;

      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const context = canvas.getContext('2d', { willReadFrequently: true });
      if (!context) return false;

      const seek = (time: number) => new Promise<void>((resolve) => {
        video.onseeked = () => resolve();
        setTimeout(resolve, 10_000);
        video.currentTime = time;
      });
      // The middle of what the player has to show, alpha included: a canvas
      // nothing was painted on reads as transparent, which is how a player
      // with no picture is told from one showing black.
      const look = () => {
        context.clearRect(0, 0, canvas.width, canvas.height);
        context.drawImage(video, 0, 0);
        return context.getImageData(
          Math.floor(canvas.width / 2), Math.floor(canvas.height / 2), 1, 1,
        ).data;
      };
      // Look until the canvas shows what is wanted or patience runs out, and
      // hand back what it showed last.
      const until = async (wanted: (seen: Uint8ClampedArray) => boolean) => {
        const deadline = performance.now() + patience;
        for (;;) {
          const seen = look();
          if (wanted(seen) || performance.now() >= deadline) return seen;
          await new Promise<void>((resolve) => { setTimeout(resolve, 50); });
        }
      };

      await seek(0.1);
      const first = await until((seen) => seen[3] > 0);
      if (first[3] === 0) return false;

      await seek(Math.max(0.2, video.duration - 0.2));
      const another = (seen: Uint8ClampedArray) => seen[3] > 0
        && Math.abs(first[0] - seen[0])
          + Math.abs(first[1] - seen[1])
          + Math.abs(first[2] - seen[2]) > 12;
      return another(await until(another));
    } finally {
      video.src = '';
      video.remove();
      URL.revokeObjectURL(url);
    }
  }, { data: Array.from(bytes), mimeType, patience: PATIENCE }), false, 45_000);

  if (can || recordedHere.get(bytes) !== engineOf(page)) return can;
  throw new Error(
    `this browser recorded the clip itself (${held(bytes)}) and then showed no two different `
    + 'pictures out of it. That is not a missing codec, which is what a skip here would say: it '
    + 'is a fault in the browser, the machine or this probe, so the case fails where it will be read');
}

/** What a clip holds by its own tables, for an error that has to say. */
function held(bytes: Buffer): string {
  if (!isMp4(bytes)) return `${bytes.length} bytes that are not an MP4`;
  try {
    const file = readMp4(bytes);
    const frames = videoTrack(file)?.samples ?? 0;
    return `${frames} ${frames === 1 ? 'frame' : 'frames'} in ${file.seconds.toFixed(1)} s`;
  } catch {
    return `${bytes.length} bytes of an MP4 that cannot be read`;
  }
}

/**
 * Can this engine write a video?
 *
 * The other half, for the tools that make one rather than read one. Either
 * road counts: images-to-video reaches for WebCodecs where it can and a
 * MediaRecorder where it cannot, so an engine with neither cannot produce a
 * file by any path open to the page.
 *
 * `isConfigSupported` is asked about H.264 at a small size because that is
 * what the tools ask for. An engine that has the class and supports no codec
 * is exactly the case a `typeof` check misses.
 *
 * AND THE ANSWER THAT NEVER COMES
 *
 * From here down to the function is how one build's silence was read until
 * November 2026. It is kept because each reading was acted on, and the skips
 * it led to are in this repository's history. What the silence was, and what
 * the probe does about it now, is on askThePage below.
 *
 * `VideoEncoder.isConfigSupported` does not always settle. On the WebKit build
 * CI runs it returns a promise that is still pending two minutes later - the
 * same build whose `VideoDecoder.isConfigSupported` answers immediately, which
 * is how video-to-gif passes there while nothing that encodes does.
 *
 * The first version of this awaited it and inherited the hang: nineteen tests
 * failed on a test timeout inside the probe that existed to skip them. So the
 * question is asked with a deadline, and no answer counts as no. That is the
 * right reading whatever the cause - a browser that cannot say within two
 * seconds whether it supports H.264 is not a browser that is about to encode
 * any.
 *
 * AND ON A PAGE NOBODY IS GOING TO USE AFTERWARDS
 *
 * "Still pending" was the wrong reading of it, and so was "blocks the main
 * thread". Measured on the Linux build CI runs, against a page of this site:
 *
 *   VideoEncoder      function      MediaRecorder   undefined
 *   isConfigSupported no answer, then the page is gone: Target crashed
 *   configure()       no answer, then the page is gone: Target crashed
 *
 * The same on Desktop Safari and Mobile Safari; on both Chromium projects all
 * three answer in milliseconds and a frame encodes. So it is not that one
 * method hangs. `VideoEncoder` is present on that build and unusable, and
 * touching it by any route takes the whole WebContent process down with it.
 *
 * A dedicated worker is no escape - in WebKit it shares that process, and a
 * worker given this question dies and takes the page with it, which was
 * checked before concluding it. The conclusion was wrong all the same. It
 * said that no arrangement of site code both uses WebCodecs and survives
 * here, which is why the tools were not asked to, and the site found one in
 * October 2026; see the skip in tests/tools/video-refusal.spec.ts.
 *
 * What follows for this probe is only that it must not ask on a page anybody
 * needs afterwards. It asks on a page of its own, so the caller's survives
 * whatever happens. One page per worker, because ask() caches per engine.
 *
 * The scratch page is onAPageOfItsOwn() in lib/engine.ts, which every probe
 * that needs a real origin now shares: navigated to the front page, so a
 * caller can ask before it has navigated anywhere, and closed where it can
 * be - where the process dies the evaluate is abandoned mid-flight, so the
 * close never runs and the page goes when its context does.
 *
 * WHAT "NO ANSWER, THEN THE PAGE IS GONE" WAS
 *
 * An abort, and then the wait for it to be cleared away. Measured again in
 * November 2026, with the browser's own output to read: the process stops at
 * `gst_register_core_elements: code should not be reached`, GStreamer never
 * having been started in it, and the runner then collected its core for 16
 * to 101 s before anything was told of a crash. The runners no longer collect
 * cores, and the page is gone 60 to 460 ms after the question. ask() takes a
 * page that dies under its question for silence, so the answer here is what
 * it was either way: no, and silent.
 */
export async function canEncodeVideo(page: Page): Promise<boolean> {
  return ask(page, 'encode-video', () => onAPageOfItsOwn(page, askThePage), false);
}

/**
 * The question itself, wherever it is being put.
 *
 * AND WHAT THE SITE DOES BEFORE IT ASKS, WHICH THIS NOW DOES TOO
 *
 * The build that never answered was being asked cold. Its page's process had
 * not started its media backend, and a VideoEncoder touched in that state
 * aborts the process: `gst_register_core_elements: code should not be
 * reached` is the last thing it prints. One `canPlayType` on a video element
 * starts the backend, and the same question is then answered like any other.
 *
 * The site found that in October 2026 and has asked that way since, in
 * `initializeMedia` in its shared/js/codec-support.js; the README here links
 * the runs. This probe went on asking cold for five weeks more. It took the
 * silence for an engine that can write no video, and 33 cases in each Safari
 * project were skipped on a build whose tools were exporting MP4 files, in
 * the same runs, in codec-native-initialization.spec.ts.
 *
 * Measured on the runners in November 2026, in both Safari projects, with a
 * browser of its own for each question:
 *
 *   asked cold             no answer in eight seconds
 *   canPlayType first      14 to 75 ms for that, then yes 27 to 61 ms later
 *   the nine profiles      yes to each, and to 1920 by 1080
 *   sixty frames encoded   sixty chunks, three of them keys, in 88 and 114 ms
 *
 * So the first line below is the question as a page of this site puts it.
 * The note under it says a probe must not ask an easier question than the
 * code it stands in for; asking a harder one was the same mistake, made the
 * other way round.
 *
 * It is done on every engine, where the site does it only on the build that
 * needs it. In Chromium it takes two milliseconds at most. And an engine
 * that needed it where the site did not provide it would then run the tools'
 * cases and fail them, which reports the defect where a skip would hide it.
 *
 * The cold question keeps a case of its own, tests/tools/codec-native.spec.ts,
 * which expects the failure. AudioEncoder needs none of this: the same build
 * answers it cold in 22 ms, and the site asks it cold, so canEncodeAac below
 * is as it was.
 */
function askThePage(page: Page): Promise<boolean> {
  return page.evaluate(async () => {
    const global = globalThis as {
      VideoEncoder?: {
        isConfigSupported?: (config: unknown) => Promise<{ supported?: boolean }>;
      };
      MediaRecorder?: { isTypeSupported?: (type: string) => boolean };
    };
    try {
      // Starts the media backend, as the site's initializeMedia does. What it
      // answers is about playback and is not read.
      document.createElement('video').canPlayType('video/mp4; codecs="avc1.640034"');
      // The tool's own question, field for field: images-to-video's
      // pickH264Codec asks with a frame rate, a bitrate and `avc.format`, and
      // the first draft here asked with three fields and got a prompt "no"
      // from an engine that wedges its main thread on the full one. A probe
      // that asks an easier question than the code it stands in for is not
      // measuring that code. See video-refusal.spec.ts for what depends on
      // the answer being the same.
      const asked = global.VideoEncoder?.isConfigSupported?.({
        codec: 'avc1.640034', width: 320, height: 240, framerate: 30,
        bitrate: 1_200_000, avc: { format: 'avc' },
      });
      const supported = await Promise.race([
        asked,
        new Promise<undefined>((resolve) => { setTimeout(() => resolve(undefined), 2_000); }),
      ]);
      if (supported?.supported) return true;
    } catch { /* an engine that throws here cannot encode either */ }
    const recorder = global.MediaRecorder;
    if (!recorder?.isTypeSupported) return false;
    return ['video/mp4;codecs=avc1', 'video/webm;codecs=vp8', 'video/webm']
      .some((type) => recorder.isTypeSupported!(type));
  });
}

/**
 * Can this engine encode AAC?
 *
 * Asked because the examples the newer video tools ship - a clip with sound,
 * built in the page - are written with AudioEncoder as AAC, and the converter
 * turns any other sound into AAC the same way. Chromium has the encoder on
 * Windows and macOS, where the platform provides one, and not on the Linux
 * builds CI runs, where the example cannot be built at all and the converter
 * ticks "leave the sound out" itself and says so. Each is a fact the specs
 * have to know before they decide what to hand a tool and what to expect
 * back; nothing here is a tool's defect.
 *
 * The configuration is the one shared/js/reencode-sound.js asks about, so
 * this and the page agree.
 */
export async function canEncodeAac(page: Page): Promise<boolean> {
  return ask(page, 'encode-aac', () => onAPageOfItsOwn(page, (own) => own.evaluate(async () => {
    const Encoder = (globalThis as { AudioEncoder?: { isConfigSupported(c: unknown): Promise<{ supported?: boolean }> } }).AudioEncoder;
    if (!Encoder) return false;
    try {
      const { supported } = await Encoder.isConfigSupported({
        codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2, bitrate: 160000,
      });
      return supported === true;
    } catch {
      return false;
    }
  })), false);
}
