import { test, expect, type Locator, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { decodedPixels, pixelAt } from '../../lib/browser-image';
import {
  bFrames, bFramesOnAMillisecondClock, bFramesWithSound, canReadWithCodecs,
  ENCODER_FRAMES, ENCODER_HEIGHT, ENCODER_WIDTH, framesOfGreys, GREY_ALLOWANCE, timelinesOf,
} from '../../lib/encoder-mp4';
import { audioTrack, isMp4, readMp4, videoTrack } from '../../lib/mp4';
import { ETOOLBOX_DIR } from '../../lib/site';

/**
 * The video tools, handed an MP4 that an ordinary encoder wrote.
 *
 * WHY THIS FILE EXISTS
 *
 * Nine tools read an incoming MP4 through one shared reader, and from October
 * 2026 until website#679 that reader turned away most of the MP4s people
 * have: any H.264 with B-frames, any clip whose length does not come out in
 * whole milliseconds, anything with AAC sound. A visitor reported it as "I
 * couldn't pick a file". Every video case in this suite passed all that time,
 * because every clip the suite makes is recorded by a browser, and a browser
 * records none of those things. lib/encoder-mp4.ts says what the difference
 * is and fixtures/README.md how the three committed files were made.
 *
 * WHAT IS ASKED OF EACH TOOL
 *
 * That it takes the file, and that it read the file itself. The second half
 * matters because six of the nine have another way in: where their reader
 * gives up they play the clip in a <video> and work from that, more slowly
 * and less exactly, and say so in a note. A reader that stopped following
 * these files for a reason the tools forgive would send every such clip down
 * that road with nothing on the page looking broken. So each case reads the
 * tool's own sign that it did not: a frame count, a hidden note, the facts
 * line of the tools that have no second road.
 *
 * Nothing is exported. What the tools make of a clip is in video.spec.ts,
 * video-more.spec.ts and the three newer tools' own files, and those start
 * from what the reader hands over. One case goes further, in the tool that
 * shows single frames: it grabs four stills and names each by its
 * brightness, because frames stored out of order are exactly what a reader
 * can open and then show wrongly.
 *
 * WHAT IS LEFT ALONE
 *
 * The six tools that carry sound through to their output are not given the
 * clip with AAC sound. They still turn it away, since copying that sound
 * means carrying its edit into what they write, and that is a decision the
 * site has not made. It is neither held to here nor called a fault. The three
 * tools that only ever want the picture must take that clip, and are asked.
 */

const GRAB = '/grab-frame/';
const TIMELAPSE = '/timelapse-video/';
const TO_GIF = '/video-to-gif/';
const CROP = '/crop-video/';
const REVERSE = '/reverse-video/';
const TRIM = '/trim-video/';
const COMPRESS = '/compress-video/';
const CONVERT = '/convert-to-mp4/';
const ROTATE = '/rotate-video/';

// The reader learned to follow these files on the website (#679) before that
// reached production, where the old one still refuses all three. This asks
// the checkout the site under test was built from, not a date, so the cases
// start by themselves on the first deployment that has it. `editStart` is the
// reader's name for where an edit begins, which the old one never needed.
//
// Take this out once production has the reader. A gate that reads source
// goes on skipping in silence if that name is ever changed.
const READER = path.join(ETOOLBOX_DIR, 'shared', 'js', 'mp4-reader.js');
const FOLLOWS_AN_EDIT = fs.existsSync(READER) && fs.readFileSync(READER, 'utf8').includes('editStart');
const NOT_YET = 'the site under test was built before its MP4 reader could follow an edit list that '
  + 'begins at the first frame shown (website#679), so it still turns these files away';

const NO_CODECS = 'this engine will not open the H.264 in the file with WebCodecs, which is how this '
  + 'tool reads frames, so it has no way to read the file itself here';

// Nothing here is slow at a desk. The allowance is for WebKit on a runner
// with three other workers on it.
test.beforeEach(() => {
  test.setTimeout(120_000);
});

interface Clip {
  name: string;
  bytes: () => Buffer;
  /** Whether the file has a sound track. */
  sound: boolean;
  /** How a case about it is titled, after "opens". */
  title: string;
}

const B_FRAMES: Clip = {
  name: 'bframes.mp4',
  bytes: bFrames,
  sound: false,
  title: 'a clip with B-frames, whose film begins two frames into its track',
};

const CLIPS: Clip[] = [
  B_FRAMES,
  {
    name: 'bframes-ms-clock.mp4',
    bytes: bFramesOnAMillisecondClock,
    sound: false,
    title: 'a 29.97 fps clip whose length is rounded up to a whole millisecond',
  },
  {
    name: 'bframes-aac.mp4',
    bytes: bFramesWithSound,
    sound: true,
    title: 'a clip whose AAC sound begins with silence that its edit list skips',
  },
];

interface Tool {
  path: string;
  /** On the page once the tool has taken a file, and not before. */
  opened: string;
  /** Whether it reads frames with WebCodecs, and so needs an engine that can. */
  codecs: boolean;
  /** Whether it reads the sound track as well as the picture. */
  sound: boolean;
  /** The tool's own sign that it read the file itself. */
  readItself: (page: Page) => Promise<void>;
}

/**
 * The note the six older tools show when they are working from the player
 * and not from the file. It is in the page from the start and hidden, so it
 * only means something once the tool has opened a file.
 */
async function noSecondRoad(page: Page): Promise<void> {
  await expect(
    page.locator('#path-note'),
    'the tool opened the clip by playing it: its own reader did not follow the file',
  ).toBeHidden();
}

/**
 * The three newer tools have no second road: the reader's answer is all they
 * have, and the line under the file's name repeats what it found. The frame
 * size is the part of that line with no words in it.
 */
async function statesTheFrame(page: Page): Promise<void> {
  await expect(page.locator('#file-facts')).toHaveText(
    new RegExp(`${ENCODER_WIDTH}\\D+${ENCODER_HEIGHT}`),
  );
}

const TOOLS: Tool[] = [
  {
    path: GRAB,
    opened: '#source',
    codecs: true,
    sound: false,
    // Counted only when the tool has the file's own frames; a clip it is
    // playing has a length and no count.
    readItself: async (page) => {
      await expect(
        page.locator('#src-frames'),
        'the tool has no count of the clip\'s frames: it is playing the clip, and its own reader did not follow the file',
      ).toHaveText(new RegExp(`\\b${ENCODER_FRAMES}\\b`));
      await expect(page.locator('#scrub')).toHaveAttribute('max', String(ENCODER_FRAMES - 1));
    },
  },
  { path: TIMELAPSE, opened: '#source', codecs: true, sound: false, readItself: noSecondRoad },
  { path: TO_GIF, opened: '#source', codecs: true, sound: false, readItself: noSecondRoad },
  { path: CROP, opened: '#source', codecs: true, sound: true, readItself: noSecondRoad },
  { path: REVERSE, opened: '#source', codecs: true, sound: true, readItself: noSecondRoad },
  // Trimming copies frames across and needs no codec to take a clip. It has
  // no panel describing its source, so the sign is its last card waking,
  // which it does when there is a clip to cut.
  { path: TRIM, opened: '#export-card:not([inert])', codecs: false, sound: true, readItself: noSecondRoad },
  // Compressing is decoding and encoding again, and the page says at once
  // when the browser can do neither.
  { path: COMPRESS, opened: '#file-row', codecs: true, sound: true, readItself: statesTheFrame },
  // Converting and turning both copy H.264 across as it is.
  { path: CONVERT, opened: '#file-row', codecs: false, sound: true, readItself: statesTheFrame },
  { path: ROTATE, opened: '#file-row', codecs: false, sound: true, readItself: statesTheFrame },
];

const slugOf = (tool: Tool): string => tool.path.replace(/\//g, '');

/** Wherever a tool writes that it will not take a file. */
const refusal = (page: Page): Locator => page.locator('#load-error:visible, #error:visible');

/**
 * Choose the file in a tool's picker and require the tool to take it.
 *
 * Waits for whichever comes first, the tool's sign that it has a file or its
 * line saying why not, so a refusal fails at once with the page's own words
 * in the message and not as a wait that ran out.
 */
async function hand(page: Page, tool: Tool, clip: Clip, bytes: Buffer): Promise<void> {
  const slug = slugOf(tool);
  await page.goto(tool.path);
  // The page's module removes this as its last line. A file chosen before
  // then is chosen in a page that is not listening yet.
  await expect(page.locator('#boot-warning'), `${slug} did not start`).toHaveCount(0, { timeout: 45_000 });

  const opened = page.locator(tool.opened);
  await expect(opened, `${slug} shows a file as open before it has been given one`).toBeHidden();

  await page.locator('#file-input').setInputFiles({ name: clip.name, mimeType: 'video/mp4', buffer: bytes });

  // Only what is on show is an answer. The sign and the refusal lines are
  // all in the page from the start, hidden, and the first match of a union
  // is the first in the document: left to match a hidden panel above a
  // refusal on show, this waited its whole minute on a page that had
  // answered in a second.
  await expect(
    page.locator(`${tool.opened}:visible`).or(refusal(page)).first(),
    `${slug} neither opened ${clip.name} nor said why not`,
  ).toBeVisible({ timeout: 60_000 });
  const said = await refusal(page).count()
    ? ((await refusal(page).first().textContent()) ?? '').trim()
    : null;
  expect(said, `${slug} turned ${clip.name} away`).toBeNull();

  await expect(page.locator('#dropzone'), `${slug} is still reading ${clip.name}`)
    .not.toHaveClass(/\bbusy\b/, { timeout: 60_000 });
  await expect(opened).toBeVisible();
  await expect(refusal(page), `${slug} opened ${clip.name} and then complained of it`).toHaveCount(0);
}

/** Click something that saves a file, and return the bytes. */
async function save(page: Page, click: () => Promise<void>): Promise<Buffer> {
  const pending = page.waitForEvent('download');
  await click();
  const saved = await pending;
  const where = await saved.path();
  if (!where) throw new Error('the browser saved no file');
  return fs.readFileSync(where);
}

/** The whole numbers in a line of the page, in order, whatever the words are. */
const numbersIn = (text: string | null): number[] => (text ?? '').match(/\d+/g)?.map(Number) ?? [];

test.describe('the MP4s that ffmpeg wrote', () => {
  test('control: each has what an encoder writes and a browser recording has not', async () => {
    // The control for every case below. These files are committed, so they
    // can be made again, and a remake that left out the B-frames or let the
    // length come out even would pass every tool while testing nothing.
    for (const clip of CLIPS) {
      const bytes = clip.bytes();
      expect(isMp4(bytes), `${clip.name} is not an MP4`).toBe(true);

      const file = readMp4(bytes);
      const picture = videoTrack(file);
      expect(file.fragmented, `${clip.name} is fragmented, as a recording is`).toBe(false);
      expect(picture, `${clip.name} has no video track`).not.toBeNull();
      expect(picture!.codec).toBe('avc1');
      expect(picture!.width).toBe(ENCODER_WIDTH);
      expect(picture!.height).toBe(ENCODER_HEIGHT);
      expect(picture!.samples).toBe(ENCODER_FRAMES);

      const times = timelinesOf(bytes);
      const video = times.tracks.find((track) => track.kind === 'vide')!;
      // Frames stored out of the order they are shown in, and so one edit
      // that begins where the first frame shown sits in the track.
      expect(video.offsets.length, `${clip.name} stores its frames in the order they are shown`)
        .toBeGreaterThan(1);
      expect(video.edits, `${clip.name} has no single edit`).toHaveLength(1);
      expect(video.edits[0].mediaTime, `${clip.name}'s edit begins at the start of its track`)
        .toBeGreaterThan(0);
      // Two frames in, which is how far x264 has to look ahead by default.
      expect(video.edits[0].mediaTime / video.timescale).toBeCloseTo(2 * picture!.durations[0], 6);

      expect(audioTrack(file) !== null, `${clip.name} and its sound`).toBe(clip.sound);
    }

    // What sets each apart from the other two. The first clip's length is
    // exact on its movie's clock, so its edit differs from "the whole track
    // from zero" in where it begins and in nothing else.
    const length = (bytes: Buffer) => {
      const times = timelinesOf(bytes);
      const video = times.tracks.find((track) => track.kind === 'vide')!;
      return {
        clock: times.movieTimescale,
        written: video.edits[0].length,
        exact: (video.duration * times.movieTimescale) / video.timescale,
      };
    };
    const even = length(bFrames());
    expect(even.written).toBe(even.exact);

    // The second cannot be: 50 frames of 1001/30000 s are 1668.33 ms, and a
    // clock of milliseconds is what older versions of ffmpeg wrote into every
    // MP4. The muxer rounds up, by less than one tick.
    const rounded = length(bFramesOnAMillisecondClock());
    expect(rounded.clock).toBe(1000);
    expect(rounded.written).toBeGreaterThan(rounded.exact);
    expect(rounded.written - rounded.exact).toBeLessThan(1);

    // The third has a sound track whose edit skips the encoder's priming
    // block, so it begins past zero and plays for less than is stored.
    const withSound = timelinesOf(bFramesWithSound());
    const sound = withSound.tracks.find((track) => track.kind === 'soun')!;
    expect(sound.edits).toHaveLength(1);
    expect(sound.edits[0].mediaTime).toBeGreaterThan(0);
    expect(sound.edits[0].length / withSound.movieTimescale).toBeLessThan(sound.duration / sound.timescale);
  });

  test('control: Chromium says it can read them with WebCodecs', async ({ page, browserName }) => {
    // canReadWithCodecs decides whether most of the cases below run at all,
    // and a wrong no from it cannot be seen, because a skip is green. Every
    // tool is known to decode H.264 on this suite's Chromium, so there the
    // probe is held to yes.
    test.skip(browserName !== 'chromium', 'the probe is held to yes only where the answer is known');
    for (const clip of CLIPS) {
      expect(await canReadWithCodecs(page, clip.bytes()),
        `the probe says Chromium cannot open the H.264 in ${clip.name}`).toBe(true);
    }
  });
});

for (const tool of TOOLS) {
  test.describe(`${slugOf(tool)}: an MP4 that ffmpeg wrote`, () => {
    test.skip(!FOLLOWS_AN_EDIT, NOT_YET);

    for (const clip of CLIPS) {
      // See WHAT IS LEFT ALONE at the top of this file.
      if (clip.sound && tool.sound) continue;

      test(`opens ${clip.title}`, async ({ page }) => {
        const bytes = clip.bytes();
        if (tool.codecs) test.skip(!await canReadWithCodecs(page, bytes), NO_CODECS);
        await hand(page, tool, clip, bytes);
        await tool.readItself(page);
      });
    }
  });
}

test.describe('grab-frame: the frames of an MP4 that ffmpeg wrote', () => {
  test.skip(!FOLLOWS_AN_EDIT, NOT_YET);

  test('come out in the order they are shown, the first of them at zero', async ({ page }) => {
    // Opening the file is half of reading it. Counted by when they are
    // shown, the frames are stored 1, 5, 3, 2, 4, 9, 7, 6, 8 and so on, and
    // the film begins two frames into the track. A reader that kept the
    // stored order would show the fifth frame second, and one that forgot
    // the edit would call the first frame 0.08 s. Neither looks broken: a
    // still is a still.
    //
    // Asked for below: the first frame, the second (a B-frame, stored
    // fourth), the twenty-first (a P-frame, stored eighteenth) and the last.
    const bytes = B_FRAMES.bytes();
    test.skip(!await canReadWithCodecs(page, bytes), NO_CODECS);
    const grab = TOOLS.find((tool) => tool.path === GRAB)!;
    await hand(page, grab, B_FRAMES, bytes);

    /** Move the tool to a frame by its scrubber, which counts frames here. */
    const goToFrame = async (index: number): Promise<void> => {
      // Asked again until it takes: the tool ignores its scrubber while it is
      // still decoding its way to the last place it was sent.
      await expect(async () => {
        await page.locator('#scrub').evaluate((element, value) => {
          const slider = element as HTMLInputElement;
          slider.value = String(value);
          slider.dispatchEvent(new Event('input', { bubbles: true }));
        }, index);
        await expect(page.locator('#stage-busy')).toBeHidden({ timeout: 10_000 });
        // "frame 21 of 50", in whatever language.
        expect(numbersIn(await page.locator('#at-frame').textContent()))
          .toEqual([index + 1, ENCODER_FRAMES]);
      }).toPass({ timeout: 30_000 });
    };

    const wanted = [0, 1, 20, ENCODER_FRAMES - 1];
    for (const [taken, index] of wanted.entries()) {
      await goToFrame(index);
      if (index === 0) {
        // 0:00.000, read as digits so the punctuation is the page's affair.
        const clock = (await page.locator('#at-time').textContent()) ?? '';
        expect(numbersIn(clock).length, `the readout says "${clock}"`).toBeGreaterThan(0);
        expect(numbersIn(clock).every((part) => part === 0),
          `the first frame of the film is shown at ${clock} and not at zero`).toBe(true);
      }
      await page.locator('#grab').click();
      await expect(page.locator('#shots-card li')).toHaveCount(taken + 1, { timeout: 30_000 });
    }

    // Stills are listed in the order they were taken.
    const greys: number[] = [];
    for (const taken of wanted.keys()) {
      const shot = page.locator('#shots-card li').nth(taken);
      const still = await save(page, () => shot.locator('a[download]').first().click());
      const picture = await decodedPixels(page, still, 'image/png');
      expect(picture.width, `still ${taken + 1} did not decode: ${picture.error ?? ''}`).toBe(ENCODER_WIDTH);
      expect(picture.height).toBe(ENCODER_HEIGHT);
      const [red, green, blue] = pixelAt(picture, ENCODER_WIDTH / 2, ENCODER_HEIGHT / 2);
      expect(Math.max(red, green, blue) - Math.min(red, green, blue),
        `still ${taken + 1} is not the flat grey every frame of the clip is`).toBeLessThanOrEqual(3);
      greys.push(green);
    }

    // Read against one another and not against arithmetic: engines differ by
    // half a frame in the grey they make of one luma. The last still is the
    // anchor, which is why the last frame asked for is the clip's last. See
    // framesOfGreys.
    const read = framesOfGreys(greys);
    expect(Math.abs(read.offset),
      `the last still is ${read.offset.toFixed(1)} levels from the grey of the clip's last frame, `
      + `which is more than an engine's way with video accounts for. Greys: ${greys.join(', ')}`,
    ).toBeLessThanOrEqual(GREY_ALLOWANCE);
    expect(read.furthest, `a still is a grey that no frame of the clip has. Greys: ${greys.join(', ')}`)
      .toBeLessThanOrEqual(1.5);
    expect(read.frames,
      `the stills are not the frames that were asked for, by their brightness. Greys: ${greys.join(', ')}`,
    ).toEqual(wanted);
  });
});
