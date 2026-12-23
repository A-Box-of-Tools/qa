import fs from 'node:fs';
import { test, expect, type Page } from '@playwright/test';
import { decodedPixels, decodedSize, pixelAt, type Decoded } from '../../lib/browser-image';
import { realJpeg } from '../../lib/browser-jpeg';
import { quiet } from '../../lib/engine';
import { encodePng, type Rgb } from '../../lib/image-fixtures';
import { FIXTURE_DESCRIPTION, FIXTURE_MODEL, hasExif, withExifGps } from '../../lib/jpeg-fixtures';
import { readImages, readObjects, readPages } from '../../lib/pdf';
import { discoverTools } from '../../lib/tools';

/**
 * Tool-level functional tests for ID Card Copy.
 *
 * Two photographs of a card go in and one sheet comes out, with both sides on
 * it at the card's real size. That size is the whole claim, and it fails
 * quietly: a card printed at 97% looks like a card, and so does one left
 * slightly squat because its photograph was cropped rather than straightened.
 * So the files are measured. The PDF's placement is read out of its content
 * stream in points, a picture's resolution out of its own header, and both are
 * compared with sizes worked out here from ISO/IEC 7810 and the paper.
 *
 * The photographs are made here too: a card with four coloured blocks and a
 * mark in the middle, put on a dark desk through a true perspective. Where
 * each block belongs is therefore known in millimetres, which is what lets a
 * test say the result is straight, the right way up, and the right side.
 */

const URL_PATH = '/id-card-copy/';
const exists = discoverTools().includes('id-card-copy');

const MM_PER_INCH = 25.4;
const PT_PER_MM = 72 / MM_PER_INCH;

/** ISO/IEC 7810, and the space the page leaves between and around the sides. */
const CARDS = { id1: [85.6, 53.98], id2: [105, 74], id3: [125, 88] } as const;
const PAPERS = { a4: [210, 297], letter: [215.9, 279.4] } as const;
const [CARD_W, CARD_H] = CARDS.id1;
const GAP = 12;
const BORDER = 4;
const TOP = 20;

type Point = readonly [number, number];
type Quad = readonly [Point, Point, Point, Point];

const RED: Rgb = [200, 40, 40];
const GREEN: Rgb = [40, 150, 60];
const BLUE: Rgb = [40, 70, 190];
const AMBER: Rgb = [225, 160, 30];
const PURPLE: Rgb = [130, 40, 150];
const TEAL: Rgb = [20, 140, 150];
const PAPER: Rgb = [238, 240, 236];
const DESK: Rgb = [46, 38, 32];

/** The four blocks, clockwise from the top left, in millimetres on the card. */
const BLOCK_W = 16;
const BLOCK_H = 11;
const INSET = 7;
const BLOCKS = [
  { name: 'top left', x: INSET, y: INSET, colour: RED },
  { name: 'top right', x: CARD_W - INSET - BLOCK_W, y: INSET, colour: GREEN },
  { name: 'bottom right', x: CARD_W - INSET - BLOCK_W, y: CARD_H - INSET - BLOCK_H, colour: BLUE },
  { name: 'bottom left', x: INSET, y: CARD_H - INSET - BLOCK_H, colour: AMBER },
] as const;
const FRONT_MARK = PURPLE;
const BACK_MARK = TEAL;

const FRONT_QUAD: Quad = [[250, 220], [960, 170], [1010, 640], [215, 700]];
const BACK_QUAD: Quad = [[230, 180], [985, 235], [945, 700], [260, 660]];

/** The map from a photograph's pixels to the card's millimetres. */
function toCard(quad: Quad): (x: number, y: number) => Point {
  const target: Quad = [[0, 0], [CARD_W, 0], [CARD_W, CARD_H], [0, CARD_H]];
  const rows: number[][] = [];
  quad.forEach(([x, y], index) => {
    const [u, v] = target[index];
    rows.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u], [0, 0, 0, x, y, 1, -v * x, -v * y, v]);
  });
  for (let column = 0; column < 8; column += 1) {
    let pivot = column;
    for (let row = column; row < 8; row += 1) {
      if (Math.abs(rows[row][column]) > Math.abs(rows[pivot][column])) pivot = row;
    }
    [rows[column], rows[pivot]] = [rows[pivot], rows[column]];
    for (let row = 0; row < 8; row += 1) {
      if (row === column) continue;
      const factor = rows[row][column] / rows[column][column];
      for (let at = column; at < 9; at += 1) rows[row][at] -= factor * rows[column][at];
    }
  }
  const h = rows.map((row, index) => row[8] / row[index]);
  return (x, y) => {
    const w = h[6] * x + h[7] * y + 1;
    return [(h[0] * x + h[1] * y + h[2]) / w, (h[3] * x + h[4] * y + h[5]) / w];
  };
}

/** The card's own colour at a point, in millimetres. */
function cardColour(x: number, y: number, mark: Rgb): Rgb {
  for (const block of BLOCKS) {
    if (x >= block.x && x < block.x + BLOCK_W && y >= block.y && y < block.y + BLOCK_H) return block.colour;
  }
  if (Math.abs(x - CARD_W / 2) < 6 && Math.abs(y - CARD_H / 2) < 6) return mark;
  return PAPER;
}

function photograph(quad: Quad, mark: Rgb, width = 1200, height = 900): Buffer {
  const map = toCard(quad);
  return encodePng(width, height, (px, py) => {
    const [x, y] = map(px + 0.5, py + 0.5);
    return x >= 0 && y >= 0 && x < CARD_W && y < CARD_H ? cardColour(x, y, mark) : DESK;
  });
}

const picture = (name: string, buffer: Buffer, mimeType = 'image/png') => ({ name, mimeType, buffer });
const frontPhoto = () => picture('front.png', photograph(FRONT_QUAD, FRONT_MARK));
const backPhoto = () => picture('back.png', photograph(BACK_QUAD, BACK_MARK));

async function open(page: Page): Promise<void> {
  await page.goto(URL_PATH);
  await expect(page.locator('#boot-warning'), 'the page never finished starting')
    .toHaveCount(0, { timeout: 45_000 });
  // Any other page has no such warning either, so this has to be the tool.
  await expect(page.locator('#card-size')).toBeVisible();
}

async function loaded(page: Page, ...sides: ('front' | 'back')[]): Promise<void> {
  for (const side of sides) await expect(page.locator(`#${side}-editor`)).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('#save')).toBeEnabled({ timeout: 60_000 });
}

async function openWithBoth(page: Page): Promise<void> {
  await open(page);
  await page.locator('#file-input').setInputFiles([frontPhoto(), backPhoto()]);
  await loaded(page, 'front', 'back');
  await expect(page.locator('#load-error')).toBeHidden();
}

const pick = (page: Page, name: string, value: string) => (
  page.locator(`input[name="${name}"][value="${value}"]`).check()
);

/** Make the copy and return the file the browser saved. */
async function save(page: Page, extension: 'pdf' | 'jpg' | 'png'): Promise<Buffer> {
  await page.locator('#save').click();
  await expect(page.locator('#result')).toBeVisible({ timeout: 120_000 });
  await expect(page.locator('#load-error')).toBeHidden();
  const [download] = await Promise.all([
    page.waitForEvent('download'), page.locator('#download').click(),
  ]);
  expect(download.suggestedFilename()).toBe(`id-card-copy.${extension}`);
  return fs.readFileSync((await download.path())!);
}

/** One picture of the two sides and nothing else, small enough to read whole. */
const PICTURE_DPI = 200;
async function savePicture(page: Page): Promise<Decoded> {
  await page.locator('#paper').selectOption('cards');
  await pick(page, 'format', 'png');
  await page.locator('#dpi').selectOption(String(PICTURE_DPI));
  const decoded = await decodedPixels(page, await save(page, 'png'));
  expect(decoded.error).toBeUndefined();
  return decoded;
}

const px = (mm: number) => Math.round((mm / MM_PER_INCH) * PICTURE_DPI);

/** Where the second of two stacked sides starts, down the picture. */
const SECOND = BORDER + CARD_H + GAP;

function near(actual: readonly number[], wanted: Rgb, what: string, by = 40): void {
  const off = Math.max(...wanted.map((value, index) => Math.abs(value - actual[index])));
  expect(off, `${what}: expected about rgb(${wanted.join(', ')}), found rgb(${actual.slice(0, 3).join(', ')})`)
    .toBeLessThanOrEqual(by);
}

/** The four blocks and the mark of one side, by the middle of each. */
function expectSide(image: Decoded, top: number, mark: Rgb, order: readonly Rgb[], what: string): void {
  BLOCKS.forEach((block, index) => {
    near(pixelAt(image, px(BORDER + block.x + BLOCK_W / 2), px(top + block.y + BLOCK_H / 2)),
      order[index], `${what}, ${block.name}`);
  });
  near(pixelAt(image, px(BORDER + CARD_W / 2), px(top + CARD_H / 2)), mark, `${what}, the middle`);
}

const UPRIGHT = BLOCKS.map((block) => block.colour);
const UPSIDE_DOWN = [BLUE, AMBER, RED, GREEN];

/** The furthest any block's edge is from where the card has it, in millimetres. */
function worstEdge(image: Decoded, top: number): number {
  const isBlock = (x: number, y: number) => {
    const [r, g, b] = pixelAt(image, x, y);
    return Math.max(PAPER[0] - r, PAPER[1] - g, PAPER[2] - b) > 60;
  };
  let worst = 0;
  for (const block of BLOCKS) {
    const middleX = px(BORDER + block.x + BLOCK_W / 2);
    const middleY = px(top + block.y + BLOCK_H / 2);
    if (!isBlock(middleX, middleY)) return Infinity;
    let [left, right, up, down] = [middleX, middleX, middleY, middleY];
    while (left > 0 && isBlock(left - 1, middleY)) left -= 1;
    while (right < image.width - 1 && isBlock(right + 1, middleY)) right += 1;
    while (up > 0 && isBlock(middleX, up - 1)) up -= 1;
    while (down < image.height - 1 && isBlock(middleX, down + 1)) down += 1;
    const mm = (at: number) => (at / PICTURE_DPI) * MM_PER_INCH;
    worst = Math.max(worst,
      Math.abs(mm(left) - BORDER - block.x), Math.abs(mm(right + 1) - BORDER - block.x - BLOCK_W),
      Math.abs(mm(up) - top - block.y), Math.abs(mm(down + 1) - top - block.y - BLOCK_H));
  }
  return worst;
}

type Placed = { x: number; y: number; width: number; height: number };

/** Where the page's content stream puts each picture, in millimetres from the top left. */
function placements(pdf: Buffer): Placed[] {
  const [page] = readPages(pdf);
  const height = page.mediaBox![3] / PT_PER_MM;
  const content = [...readObjects(pdf).values()]
    .map((object) => object.stream?.toString('latin1') ?? '')
    .find((stream) => /\/Im0 Do/.test(stream)) ?? '';
  return [...content.matchAll(/([-\d.]+) 0 0 ([-\d.]+) ([-\d.]+) ([-\d.]+) cm\s*\/Im\d+ Do/g)].map((found) => {
    const [w, h, x, y] = found.slice(1).map((value) => Number(value) / PT_PER_MM);
    return { x, y: height - y - h, width: w, height: h };
  });
}

/** The sheet a choice of settings should give, worked out from the page's own rules. */
function expectedSheet(card: keyof typeof CARDS, paper: 'a4' | 'letter' | 'cards', arrange: string, place: string) {
  const [w, h] = CARDS[card];
  const side = arrange === 'side';
  const block = side ? [w * 2 + GAP, h] : [w, h * 2 + GAP];
  let sheet: number[] = paper === 'cards' ? block.map((value) => value + BORDER * 2) : [...PAPERS[paper]];
  // Turned only when the pair, with 8 mm to spare all round, does not fit upright.
  if (paper !== 'cards' && (block[0] + 16 > sheet[0] || block[1] + 16 > sheet[1])) sheet = [sheet[1], sheet[0]];
  const x = (sheet[0] - block[0]) / 2;
  const middle = (sheet[1] - block[1]) / 2;
  const y = place === 'top' && paper !== 'cards' ? Math.min(TOP, middle) : middle;
  return {
    sheet,
    rects: [
      { x, y, width: w, height: h },
      { x: side ? x + w + GAP : x, y: side ? y : y + h + GAP, width: w, height: h },
    ],
  };
}

test.beforeEach(() => { test.skip(!exists, 'ID Card Copy is awaiting the website release.'); });

test.describe('id-card-copy: the size on the paper', () => {
  test('the PDF holds both sides at the size of the card, on every sheet and arrangement', async ({ page }) => {
    test.setTimeout(240_000);
    await openWithBoth(page);
    await page.locator('#dpi').selectOption('200');

    for (const [card, paper, arrange, place] of [
      ['id1', 'a4', 'stack', 'middle'],
      ['id1', 'a4', 'stack', 'top'],
      ['id1', 'letter', 'side', 'middle'],
      ['id2', 'letter', 'stack', 'top'],
      // Two passport pages next to each other are wider than A4 is upright.
      ['id3', 'a4', 'side', 'middle'],
      ['id2', 'cards', 'side', 'middle'],
    ] as const) {
      await test.step(`${card} on ${paper}, ${arrange}, ${place}`, async () => {
        await page.locator('#card-size').selectOption(card);
        await page.locator('#paper').selectOption(paper);
        await pick(page, 'arrange', arrange);
        if (paper === 'cards') await expect(page.locator('#place-row')).toBeHidden();
        else await pick(page, 'place', place);

        const pdf = await save(page, 'pdf');
        const wanted = expectedSheet(card, paper, arrange, place);
        const pages = readPages(pdf);
        expect(pages).toHaveLength(1);
        const box = pages[0].mediaBox!;
        expect(box[2] / PT_PER_MM, 'the width of the sheet').toBeCloseTo(wanted.sheet[0], 1);
        expect(box[3] / PT_PER_MM, 'the height of the sheet').toBeCloseTo(wanted.sheet[1], 1);

        const placed = placements(pdf);
        expect(placed).toHaveLength(2);
        placed.forEach((rect, index) => {
          for (const key of ['x', 'y', 'width', 'height'] as const) {
            expect(rect[key], `side ${index + 1}, ${key} in mm`).toBeCloseTo(wanted.rects[index][key], 1);
          }
        });

        // The preview is the same sheet, not a drawing of a different one.
        await expect.poll(() => page.locator('#sheet-preview')
          .evaluate((canvas: HTMLCanvasElement) => canvas.width / canvas.height))
          .toBeCloseTo(wanted.sheet[0] / wanted.sheet[1], 2);
      });
    }
  });

  test('a picture says its own resolution, and a sheet too large to draw says the one it got', async ({ page }) => {
    test.setTimeout(240_000);
    await openWithBoth(page);
    await page.locator('#paper').selectOption('a4');

    await pick(page, 'format', 'jpeg');
    await page.locator('#dpi').selectOption('200');
    const jpeg = await save(page, 'jpg');
    expect(jpeg.subarray(6, 11).toString('latin1')).toBe('JFIF\0');
    expect(jpeg[13], 'the unit must be dots per inch').toBe(1);
    expect([jpeg.readUInt16BE(14), jpeg.readUInt16BE(16)]).toEqual([200, 200]);
    expect(await decodedSize(page, jpeg, 'image/jpeg')).toEqual({ width: 1654, height: 2339 });

    await pick(page, 'format', 'png');
    await page.locator('#dpi').selectOption('600');
    const png = await save(page, 'png');
    const chunk = png.indexOf('pHYs', 0, 'latin1');
    expect(chunk, 'the PNG does not say its resolution').toBeGreaterThan(0);
    expect(png.indexOf('pHYs', chunk + 4, 'latin1'), 'a PNG may say it only once').toBe(-1);
    expect(png[chunk + 12], 'the unit must be the metre').toBe(1);
    const dpi = png.readUInt32BE(chunk + 4) * 0.0254;
    const size = await decodedSize(page, png);
    expect(size.error).toBeUndefined();
    // A4 at 600 DPI is thirty-five million pixels, more than a phone will draw.
    expect(size.width * size.height).toBeLessThanOrEqual(16_100_000);
    expect(dpi).toBeLessThan(600);
    expect((size.width / dpi) * MM_PER_INCH, 'at its stated resolution the sheet is A4').toBeCloseTo(210, 0);
    expect((size.height / dpi) * MM_PER_INCH).toBeCloseTo(297, 0);
    const capped = (await page.locator('[data-phrase="result.capped"]').textContent())!
      .replace('{dpi}', String(Math.round(dpi))).replace(/\s+/g, ' ').trim();
    await expect(page.locator('#result-facts')).toContainText(capped);
  });

  // Two kinds of English, because any other language is offered its own page.
  for (const [locale, paper] of [['en-US', 'letter'], ['en-GB', 'a4']] as const) {
    test.describe(`a browser set to ${locale}`, () => {
      test.use({ locale });
      test(`starts on ${paper}`, async ({ page }) => {
        await open(page);
        await expect(page.locator('#paper')).toHaveValue(paper);
      });
    });
  }
});

test.describe('id-card-copy: what is on the copy', () => {
  test('both sides are straightened, upright and in order', async ({ page }) => {
    test.setTimeout(180_000);
    await openWithBoth(page);
    const image = await savePicture(page);
    expect(Math.abs(image.width - px(CARD_W + BORDER * 2))).toBeLessThanOrEqual(1);
    expect(Math.abs(image.height - px(CARD_H * 2 + GAP + BORDER * 2))).toBeLessThanOrEqual(1);
    expectSide(image, BORDER, FRONT_MARK, UPRIGHT, 'the front');
    expectSide(image, SECOND, BACK_MARK, UPRIGHT, 'the back');
    expect(worstEdge(image, BORDER), 'the front is not straight, in mm').toBeLessThan(1);
    expect(worstEdge(image, SECOND), 'the back is not straight, in mm').toBeLessThan(1);

    // The control for the measurement above: a photograph squeezed into the
    // card's shape without finding the card has to read as wrong.
    await page.locator('#front-whole').click();
    expect(worstEdge(await savePicture(page), BORDER)).toBeGreaterThan(3);
  });

  test('swapping the sides and removing one change the file', async ({ page }) => {
    test.setTimeout(180_000);
    await openWithBoth(page);
    await page.locator('#swap').click();
    const swapped = await savePicture(page);
    expectSide(swapped, BORDER, BACK_MARK, UPRIGHT, 'the back, now first');
    expectSide(swapped, SECOND, FRONT_MARK, UPRIGHT, 'the front, now second');

    await page.locator('#front-remove').click();
    await expect(page.locator('#front-editor')).toBeHidden();
    await expect(page.locator('#one-side')).toBeVisible();
    await pick(page, 'format', 'pdf');
    const pdf = await save(page, 'pdf');
    expect(readImages(pdf)).toHaveLength(1);
    expect(placements(pdf)).toHaveLength(1);

    await page.locator('#back-remove').click();
    await expect(page.locator('#save')).toBeDisabled();
    await expect(page.locator('#preview-box')).toBeHidden();
  });

  test('a side turned over stays turned when a corner is moved, and Undo brings it back', async ({ page }) => {
    test.setTimeout(180_000);
    await openWithBoth(page);
    await page.locator('#front-right').click();
    await page.locator('#front-right').click();
    const corner = page.locator('#front-stage .corner-tl');
    await corner.focus();
    await corner.press('ArrowLeft');
    const turned = await savePicture(page);
    expectSide(turned, BORDER, FRONT_MARK, UPSIDE_DOWN, 'the front, turned over');
    expectSide(turned, SECOND, BACK_MARK, UPRIGHT, 'the back, left alone');

    for (let step = 0; step < 3; step += 1) await page.locator('#front-undo').click();
    await expect(page.locator('#front-undo')).toBeDisabled();
    expectSide(await savePicture(page), BORDER, FRONT_MARK, UPRIGHT, 'the front, after Undo');
  });

  test('a quarter turn makes an upright card, placed upright', async ({ page }) => {
    test.setTimeout(120_000);
    await openWithBoth(page);
    await page.locator('#paper').selectOption('a4');
    await page.locator('#front-right').click();
    const [front, back] = placements(await save(page, 'pdf'));
    expect(front.width).toBeCloseTo(CARD_H, 1);
    expect(front.height).toBeCloseTo(CARD_W, 1);
    expect(back.width).toBeCloseTo(CARD_W, 1);
    expect(back.x + back.width / 2, 'the two sides share a middle').toBeCloseTo(front.x + front.width / 2, 1);
  });

  test('a card photographed standing on its end is laid down', async ({ page }) => {
    test.setTimeout(120_000);
    await open(page);
    // The card's long side runs down this photograph.
    const standing: Quad = [[700, 150], [720, 1010], [180, 1040], [210, 130]];
    await page.locator('#front-input').setInputFiles(
      picture('standing.png', photograph(standing, FRONT_MARK, 900, 1200)),
    );
    await loaded(page, 'front');
    await page.locator('#paper').selectOption('a4');
    const [front] = placements(await save(page, 'pdf'));
    expect(front.width).toBeCloseTo(CARD_W, 1);
    expect(front.height).toBeCloseTo(CARD_H, 1);
  });

  test('black and white leaves no colour, and rounding the corners cuts them to paper', async ({ page }) => {
    test.setTimeout(180_000);
    await openWithBoth(page);
    await page.locator('#outline').uncheck();
    // Half a millimetre in from the corner: outside a card's 3.18 mm radius.
    const corner = [px(BORDER + 0.5), px(BORDER + 0.5)] as const;
    const rounded = await savePicture(page);
    expect(pixelAt(rounded, ...corner)).toEqual([255, 255, 255, 255]);

    await page.locator('#round').uncheck();
    await page.locator('#front-whole').click();
    // Of the whole photograph, the corner is desk, so nothing else can be white there.
    near(pixelAt(await savePicture(page), ...corner), DESK, 'a square corner');

    await pick(page, 'colour', 'grey');
    const grey = await savePicture(page);
    let tint = 0;
    for (let at = 0; at < grey.rgba.length; at += 4) {
      tint = Math.max(tint, Math.abs(grey.rgba[at] - grey.rgba[at + 1]), Math.abs(grey.rgba[at] - grey.rgba[at + 2]));
    }
    expect(tint, 'a black and white copy has colour in it').toBeLessThanOrEqual(1);
  });

  test('words are written into the pixels of both sides, and nowhere else', async ({ page }) => {
    test.setTimeout(180_000);
    await openWithBoth(page);
    const plain = await savePicture(page);
    await expect(page.locator('#words-extra')).toBeHidden();
    await page.locator('#words').fill('Tenancy only');
    await expect(page.locator('#words-extra')).toBeVisible();
    await page.locator('#ink').selectOption('black');
    const written = await savePicture(page);
    expect([written.width, written.height]).toEqual([plain.width, plain.height]);

    const changed = { front: 0, back: 0, outside: 0 };
    for (let y = 0; y < plain.height; y += 1) {
      const front = y >= px(BORDER) - 1 && y <= px(BORDER + CARD_H) + 1;
      const back = y >= px(SECOND) - 1 && y <= px(SECOND + CARD_H) + 1;
      for (let x = 0; x < plain.width; x += 1) {
        const at = (y * plain.width + x) * 4;
        if (Math.abs(plain.rgba[at] - written.rgba[at]) <= 20) continue;
        const across = x >= px(BORDER) - 1 && x <= px(BORDER + CARD_W) + 1;
        if (across && front) changed.front += 1;
        else if (across && back) changed.back += 1;
        else changed.outside += 1;
      }
    }
    const area = px(CARD_W) * px(CARD_H);
    expect(changed.front / area, 'the front was not written on').toBeGreaterThan(0.03);
    expect(changed.back / area, 'the back was not written on').toBeGreaterThan(0.03);
    expect(changed.outside, 'the words ran off the card').toBe(0);

    // Words kept as text or as a layer could be taken off again in an editor.
    await pick(page, 'format', 'pdf');
    const pdf = await save(page, 'pdf');
    expect(readPages(pdf)[0].text).toEqual([]);
    const structure = [...readObjects(pdf).values()].map((object) => object.body).join('\n');
    expect(structure).not.toMatch(/\/Annots|\/OCProperties|\/OCG|\/Font/);
    expect(pdf.includes('Tenancy only')).toBe(false);
  });
});

test.describe('id-card-copy: files and choices', () => {
  test('a third photo and a file that is not one are named, and the first two are used', async ({ page }) => {
    await open(page);
    await page.locator('#file-input').setInputFiles([
      frontPhoto(), picture('notes.txt', Buffer.from('not a picture'), 'text/plain'), backPhoto(),
      picture('spare.png', encodePng(40, 30, () => PAPER)),
    ]);
    await loaded(page, 'front', 'back');
    await expect(page.locator('#load-error')).toContainText('notes.txt');
    await expect(page.locator('#load-error')).toContainText('spare.png');
    await expect(page.locator('#load-error')).not.toContainText('front.png');
  });

  test('a damaged photo is refused by name and leaves the side that was there', async ({ page }) => {
    await open(page);
    await page.locator('#front-input').setInputFiles(frontPhoto());
    await loaded(page, 'front');
    await page.locator('#front-input').setInputFiles(picture('damaged.png', Buffer.from('89504e470d0a1a0a00', 'hex')));
    await expect(page.locator('#load-error')).toContainText('damaged.png');
    await loaded(page, 'front');
    expect(readImages(await savePdfOnA4(page))).toHaveLength(1);
  });

  test('changing a choice takes the old file away', async ({ page }) => {
    test.setTimeout(120_000);
    await openWithBoth(page);
    for (const change of [
      () => page.locator('#card-size').selectOption('id2'),
      () => page.locator('#dpi').selectOption('200'),
      () => page.locator('#words').fill('Copy'),
      () => page.locator('#back-left').click(),
    ]) {
      await page.locator('#save').click();
      await expect(page.locator('#result')).toBeVisible({ timeout: 60_000 });
      await change();
      await expect(page.locator('#result')).toBeHidden();
      await expect(page.locator('#download')).not.toHaveAttribute('href', /./);
    }
  });

  test('the example makes a copy', async ({ page }) => {
    test.setTimeout(120_000);
    await open(page);
    await page.locator('#example-button').click();
    await loaded(page, 'front', 'back');
    await expect(page.locator('#load-error')).toBeHidden();
    const pdf = await savePdfOnA4(page);
    expect(placements(pdf)).toHaveLength(2);
    for (const image of readImages(pdf)) {
      expect(await decodedSize(page, image.data, 'image/jpeg')).toEqual({ width: image.width, height: image.height });
    }
  });
});

async function savePdfOnA4(page: Page): Promise<Buffer> {
  await page.locator('#paper').selectOption('a4');
  await pick(page, 'format', 'pdf');
  return save(page, 'pdf');
}

test.describe('id-card-copy: the promise', () => {
  test('nothing from the photo\'s metadata is in the copy, nor a date or an author', async ({ page }) => {
    test.setTimeout(120_000);
    await open(page);
    const photo = withExifGps(await realJpeg(page, 856, 540));
    expect(hasExif(photo), 'the fixture must carry what the copy must not').toBe(true);
    await page.locator('#front-input').setInputFiles(picture('front.jpg', photo, 'image/jpeg'));
    await loaded(page, 'front');

    const pdf = await savePdfOnA4(page);
    const [image] = readImages(pdf);
    expect(hasExif(image.data)).toBe(false);
    expect(pdf.toString('latin1')).not.toMatch(/\/(?:Author|Creator|CreationDate|ModDate|Title|Metadata)\b/);

    await pick(page, 'format', 'jpeg');
    const jpeg = await save(page, 'jpg');
    expect(hasExif(jpeg)).toBe(false);
    for (const file of [pdf, jpeg]) {
      for (const trace of [FIXTURE_DESCRIPTION, FIXTURE_MODEL]) expect(file.includes(trace)).toBe(false);
    }
  });

  test('neither the photos, their names nor the words leave the page', async ({ page }) => {
    test.setTimeout(120_000);
    await open(page);
    const traffic: string[] = [];
    page.on('request', (request) => {
      traffic.push(`${request.method()} ${decodeURIComponent(request.url())} ${request.postDataBuffer()?.toString('latin1') ?? ''}`);
    });
    const photo = photograph(FRONT_QUAD, FRONT_MARK);
    await page.locator('#file-input').setInputFiles([picture('private-card.png', photo), backPhoto()]);
    await loaded(page, 'front', 'back');
    await page.locator('#words').fill('zebra tenancy 7719');
    await savePdfOnA4(page);
    await quiet(page);
    for (const entry of traffic) {
      for (const secret of ['private-card', 'zebra', '7719', '%PDF', 'JFIF',
        photo.subarray(200, 260).toString('latin1'), photo.toString('base64').slice(200, 280)]) {
        expect(entry.includes(secret), `${entry.slice(0, 200)} carried something private`).toBe(false);
      }
    }
  });
});
