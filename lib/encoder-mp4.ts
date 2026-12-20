import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { ask, onAPageOfItsOwn } from './engine';
import { boxesIn, findBox, findBoxes } from './mp4';

/**
 * The committed MP4s that ffmpeg wrote, and enough of a reader to say what
 * sets them apart from a clip a browser records.
 *
 * Every other video in this suite comes out of a MediaRecorder (see
 * browser-video.ts), and a MediaRecorder writes one kind of file: fragmented,
 * every frame stored in the order it is shown, and no edit list. An encoder
 * such as x264 behind ffmpeg writes another kind, and it is the kind people
 * have on their disks. Its frames are stored out of order wherever one is
 * predicted from a later one, so the first frame shown does not sit at time
 * zero of the track, and the file carries an edit list that says where the
 * film begins. The length in that edit is counted on the movie's clock, which
 * in most files ticks in milliseconds and so cannot say a 29.97 fps length
 * exactly. Sound encoded as AAC begins with a block of silence the edit list
 * skips in the same way.
 *
 * The site's shared MP4 reader refused all three from October 2026 until
 * website#679, and every case here passed throughout, because no fixture had
 * any of them. See fixtures/README.md for the commands that made these files.
 *
 * What is read here is in the container, as with the AVIFs in avif.ts: the
 * clocks, the edit lists and the offsets between storing a frame and showing
 * it. None of it needs a decoder, and none of it is taken from the site's
 * reader, which is the thing under test.
 */

const FIXTURES = path.join(__dirname, '..', 'fixtures');
const committed = (name: string) => (): Buffer => fs.readFileSync(path.join(FIXTURES, name));

/** H.264 with B-frames at 25 fps, no sound. */
export const bFrames = committed('encoder-bframes.mp4');

/** The same at 29.97 fps, with the movie's clock in milliseconds. */
export const bFramesOnAMillisecondClock = committed('encoder-bframes-ms-clock.mp4');

/** The first clip again with a second track of AAC sound. */
export const bFramesWithSound = committed('encoder-bframes-aac.mp4');

export const ENCODER_WIDTH = 320;
export const ENCODER_HEIGHT = 240;
export const ENCODER_FRAMES = 50;

/**
 * How much brighter each frame is than the one before, once it is a picture.
 *
 * Each clip is fifty flat grey frames, and frame N was drawn with a luma of
 * 16 + 4N. A browser widens video levels to the full range when it turns a
 * frame into a picture, so one frame to the next is 4 x 255 / 219 levels of
 * grey, a little under five.
 */
export const GREY_PER_FRAME = (4 * 255) / 219;

/**
 * How far an engine's greys may sit from the arithmetic, in levels.
 *
 * More than WebKit's 2.2 and less than the 4.7 that is the next frame along.
 */
export const GREY_ALLOWANCE = 3.5;

export interface FramesRead {
  /** How far this engine's greys sit from the arithmetic, in levels. */
  offset: number;
  /** The frame each grey is nearest, in the order the greys came. */
  frames: number[];
  /** How far the worst of them is from the grey of the frame it was called. */
  furthest: number;
}

/**
 * Which frames a row of greys are, given that the last is the clip's last.
 *
 * Engines agree on the luma they decode, to the level, and not on the grey
 * they make of it. Measured on the runners on 2026-12-19, frame N comes out
 * of Chromium at 4.66 N and out of WebKit on Linux at 4.66 N - 2.2, and 2.2
 * is half a frame: read against the arithmetic alone, WebKit's second frame
 * is its first, and this suite said so of a page that was showing the right
 * picture.
 *
 * So the greys are read against one of their own number. The clip's last
 * frame has no later neighbour to be mistaken for, which makes it the anchor:
 * the offset is whatever puts that still on frame 49, and every other grey is
 * then called the frame it is nearest. What a wrong picture does to this is
 * unchanged. One still out of place is a frame or more from where the others
 * put it. Every still a frame late leaves the anchor where it was and moves
 * the rest. Every still a frame early moves the anchor itself, and the offset
 * comes out near five levels where no engine's is three, which is for the
 * caller to hold against GREY_ALLOWANCE.
 *
 * Black is the floor: an engine that sits below the arithmetic shows the
 * first frame at nought and not below it.
 */
export function framesOfGreys(greys: number[]): FramesRead {
  const offset = greys[greys.length - 1] - GREY_PER_FRAME * (ENCODER_FRAMES - 1);
  const greyOf = (frame: number): number => Math.max(0, GREY_PER_FRAME * frame + offset);
  const frames: number[] = [];
  let furthest = 0;
  for (const grey of greys) {
    let nearest = 0;
    for (let frame = 1; frame < ENCODER_FRAMES; frame++) {
      if (Math.abs(grey - greyOf(frame)) < Math.abs(grey - greyOf(nearest))) nearest = frame;
    }
    frames.push(nearest);
    furthest = Math.max(furthest, Math.abs(grey - greyOf(nearest)));
  }
  return { offset, frames, furthest };
}

export interface Edit {
  /** How long the edit plays for, in ticks of the movie's clock. */
  length: number;
  /** Where in the track it starts, in ticks of the track's clock. */
  mediaTime: number;
}

export interface TrackTimeline {
  /** 'vide' or 'soun'. */
  kind: string;
  /** Ticks a second on the track's own clock, from mdhd. */
  timescale: number;
  /** The length of everything stored, in those ticks. */
  duration: number;
  /** The edit list as written. Empty when the track has none. */
  edits: Edit[];
  /**
   * The distinct gaps between storing a frame and showing it, from ctts.
   * More than one means the frames are not stored in the order they are
   * shown in, which is what B-frames do to a file.
   */
  offsets: number[];
}

export interface Timelines {
  /** Ticks a second on the movie's clock, from mvhd. */
  movieTimescale: number;
  fragmented: boolean;
  tracks: TrackTimeline[];
}

/** The clocks, edit lists and frame offsets of an MP4. */
export function timelinesOf(bytes: Buffer): Timelines {
  const mvhd = findBox(bytes, 'mvhd');
  if (!mvhd) throw new Error('no mvhd: this is not a finished MP4');
  const movieTimescale = bytes.readUInt32BE(mvhd.dataStart + (bytes[mvhd.dataStart] === 1 ? 20 : 12));

  const tracks = findBoxes(bytes, 'trak').map((trak): TrackTimeline => {
    const hdlr = findBox(bytes, 'hdlr', trak.dataStart, trak.end);
    const mdhd = findBox(bytes, 'mdhd', trak.dataStart, trak.end);
    if (!hdlr || !mdhd) throw new Error('a track has no hdlr or no mdhd');
    const kind = bytes.subarray(hdlr.dataStart + 8, hdlr.dataStart + 12).toString('latin1');
    const long = bytes[mdhd.dataStart] === 1;
    const timescale = bytes.readUInt32BE(mdhd.dataStart + (long ? 20 : 12));
    const duration = long
      ? Number(bytes.readBigUInt64BE(mdhd.dataStart + 24))
      : bytes.readUInt32BE(mdhd.dataStart + 16);

    // elst: version and flags, a count, then the entries. Version 1 holds
    // the two times in eight bytes each; both end with a four-byte rate.
    const edits: Edit[] = [];
    const elst = findBox(bytes, 'elst', trak.dataStart, trak.end);
    if (elst) {
      const wide = bytes[elst.dataStart] === 1;
      const count = bytes.readUInt32BE(elst.dataStart + 4);
      let at = elst.dataStart + 8;
      for (let i = 0; i < count && at + (wide ? 20 : 12) <= elst.end; i += 1) {
        edits.push(wide
          ? { length: Number(bytes.readBigUInt64BE(at)), mediaTime: Number(bytes.readBigInt64BE(at + 8)) }
          : { length: bytes.readUInt32BE(at), mediaTime: bytes.readInt32BE(at + 4) });
        at += wide ? 20 : 12;
      }
    }

    // ctts: version and flags, a count, then (run length, offset) pairs.
    const offsets = new Set<number>();
    const ctts = findBox(bytes, 'ctts', trak.dataStart, trak.end);
    if (ctts) {
      const count = bytes.readUInt32BE(ctts.dataStart + 4);
      for (let i = 0; i < count && ctts.dataStart + 16 + i * 8 <= ctts.end; i += 1) {
        offsets.add(bytes.readInt32BE(ctts.dataStart + 12 + i * 8));
      }
    }

    return { kind, timescale, duration, edits, offsets: [...offsets].sort((a, b) => a - b) };
  });

  return { movieTimescale, fragmented: findBoxes(bytes, 'moof').length > 0, tracks };
}

/**
 * What a VideoDecoder has to be told to open the picture in one of these
 * files: the codec string, the stored size and the avcC record, all as the
 * file states them.
 */
function decoderQuestion(bytes: Buffer): { codec: string; width: number; height: number; description: Buffer } {
  for (const trak of findBoxes(bytes, 'trak')) {
    const stsd = findBox(bytes, 'stsd', trak.dataStart, trak.end);
    // Past version, flags and the entry count is the first sample entry.
    const entry = stsd ? boxesIn(bytes, stsd.dataStart + 8, stsd.end)[0] : undefined;
    if (!entry || entry.type !== 'avc1') continue;
    // A visual sample entry is 78 bytes of fields before its own boxes.
    const avcC = boxesIn(bytes, entry.dataStart + 78, entry.end).find((box) => box.type === 'avcC');
    if (!avcC) break;
    const description = bytes.subarray(avcC.dataStart, avcC.end);
    return {
      // Profile, constraint flags and level are the three bytes after the
      // record's version, and the codec string is those in hexadecimal.
      codec: `avc1.${description.subarray(1, 4).toString('hex')}`,
      width: bytes.readUInt16BE(entry.dataStart + 24),
      height: bytes.readUInt16BE(entry.dataStart + 26),
      description,
    };
  }
  throw new Error('no H.264 track with a decoder configuration in this file');
}

/**
 * Can a page on this engine read frames out of this file with WebCodecs?
 *
 * Six of the nine video tools read a file's own frames that way, and where
 * they cannot they fall back to playing it, or say the browser cannot do the
 * work. Either is the right answer on such an engine and neither is what the
 * cases behind this are about, so they step aside there. Playwright's WebKit
 * on Windows is one: it has no VideoDecoder at all.
 *
 * The question is the site's own, in the words of its shared/js/video-support.js:
 * the three WebCodecs classes exist, and VideoDecoder.isConfigSupported says
 * yes to the configuration the track reports. It is put to the browser, on a
 * page of the probe's own, and never to a tool. A probe that asked more than
 * the site asks would skip cases on an engine where the tools work, and a
 * skip is green.
 *
 * `canPlayType` comes first because the WebKit build the runners use answers
 * nothing about video until its media backend has been started, and that is
 * how the site starts it. See askThePage in browser-video.ts.
 */
export async function canReadWithCodecs(page: Page, bytes: Buffer): Promise<boolean> {
  const { codec, width, height, description } = decoderQuestion(bytes);
  return ask(page, `decode-config:${codec}:${width}x${height}:${description.toString('hex')}`,
    () => onAPageOfItsOwn(page, (own) => own.evaluate(async (config) => {
      const platform = globalThis as {
        VideoDecoder?: { isConfigSupported?: (config: unknown) => Promise<{ supported?: boolean }> };
        VideoEncoder?: unknown;
        VideoFrame?: unknown;
      };
      const Decoder = platform.VideoDecoder;
      if (!Decoder?.isConfigSupported || typeof platform.VideoEncoder !== 'function'
        || typeof platform.VideoFrame !== 'function') return false;
      try {
        document.createElement('video').canPlayType(`video/mp4; codecs="${config.codec}"`);
        const answer = await Promise.race([
          Decoder.isConfigSupported({
            codec: config.codec,
            codedWidth: config.width,
            codedHeight: config.height,
            description: new Uint8Array(config.description),
          }),
          new Promise<undefined>((resolve) => { setTimeout(() => resolve(undefined), 2_000); }),
        ]);
        return answer?.supported === true;
      } catch {
        return false;
      }
    }, { codec, width, height, description: Array.from(description) })), false);
}
