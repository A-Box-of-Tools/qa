import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { test, expect, type Page } from '@playwright/test';
import { keepsFilesInStorage, quiet } from '../../lib/engine';
import { ETOOLBOX_DIR } from '../../lib/site';
import { discoverTools } from '../../lib/tools';

/**
 * Tool-level functional tests for the comparer.
 *
 * A diff has one failure mode that matters and it is silent: saying two
 * things are the same when they are not. Somebody comparing a config against
 * a working one, or a contract against the version they signed, acts on
 * "identical" without reading further - so every test here that asserts
 * sameness is paired with a control proving the tool could have seen the
 * difference if there had been one.
 *
 * That pairing is the whole design of this file. The ignore switches make it
 * necessary: "these are the same when you ignore case" is only meaningful if
 * the same two inputs are reported as different with the switch off.
 */

const URL_PATH = '/text-diff/';

/**
 * Wait for a fresh rendered comparison with both requested inputs present.
 *
 * Each fill starts a debounce. A slow second fill can leave a completed verdict
 * for the first input versus an empty box, so a changed note alone is not a
 * completion signal. Observe the result before filling and accept its next
 * render only once both values match; no expected verdict is assumed here.
 */
async function compare(page: Page, left: string, right: string): Promise<string> {
  const note = page.locator('#result-note');
  await page.locator('#clear').click();
  await page.evaluate(({ left, right }) => {
    const original = document.querySelector<HTMLTextAreaElement>('#input')!;
    const changed = document.querySelector<HTMLTextAreaElement>('#input-b')!;
    const resultNote = document.querySelector('#result-note')!;
    const state = window as Window & { qaTextDiffRendered?: boolean };
    state.qaTextDiffRendered = false;
    const observer = new MutationObserver(() => {
      if (original.value !== left || changed.value !== right
        || !document.querySelector('#diff-view .diff-table')) return;
      state.qaTextDiffRendered = true;
      observer.disconnect();
    });
    observer.observe(resultNote, { childList: true, characterData: true, subtree: true });
  }, { left: left.replace(/\r\n?/g, '\n'), right: right.replace(/\r\n?/g, '\n') });

  await page.locator('#input').fill(left);
  await page.locator('#input-b').fill(right);
  await expect.poll(() => page.evaluate(() =>
    (window as Window & { qaTextDiffRendered?: boolean }).qaTextDiffRendered),
  { timeout: 20_000, message: 'the rendered comparison must include both current inputs' })
    .toBe(true);
  return (await note.textContent()) ?? '';
}

/**
 * Flip a switch and wait for the verdict to be recomputed, rather than
 * reading the one already on screen.
 */
async function afterSwitch(page: Page, id: string): Promise<string> {
  const note = page.locator('#result-note');
  const before = (await note.textContent()) ?? '';
  await page.locator(id).check();
  await expect(note).not.toHaveText(before, { timeout: 20_000 });
  return (await note.textContent()) ?? '';
}

/** The tool's two ways of saying "no differences". */
const SAYS_SAME = /identical|the same|no difference/i;

test.describe('text-diff: finding the difference', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(URL_PATH);
  });

  test('a difference is found, and identical text is reported as identical', async ({ page }) => {
    const changed = await compare(page, 'one\ntwo\nthree', 'one\ntwo\nTHREE');
    expect(changed).not.toMatch(SAYS_SAME);

    const same = await compare(page, 'one\ntwo\nthree', 'one\ntwo\nthree');
    expect(same).toMatch(SAYS_SAME);
  });

  test('a difference in the middle of a long file is not missed', async ({ page }) => {
    // The interesting case for a diff is not two short strings; it is one
    // changed line surrounded by hundreds of identical ones, which is where a
    // windowed or truncated comparison quietly stops looking.
    const lines = Array.from({ length: 400 }, (_, i) => `line ${i}`);
    const other = [...lines];
    other[287] = 'line 287 CHANGED';

    const note = await compare(page, lines.join('\n'), other.join('\n'));
    expect(note, 'a single changed line among four hundred was not found')
      .not.toMatch(SAYS_SAME);
    await expect(page.locator('#diff-view')).toContainText('CHANGED');
  });

  test('a difference in trailing whitespace is still a difference', async ({ page }) => {
    // Invisible on screen, and the reason two files that look identical are
    // not. With the ignore switch off it must be reported.
    const note = await compare(page, 'value: 1', 'value: 1   ');
    expect(note, 'trailing whitespace was treated as no difference').not.toMatch(SAYS_SAME);
  });
});

test.describe('text-diff: the switches, each with its control', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(URL_PATH);
  });

  test('ignoring case ignores case, and only case', async ({ page }) => {
    // Control first: the tool must see this difference before its absence
    // means anything.
    const before = await compare(page, 'Hello World', 'hello world');
    expect(before, 'control failed: case difference was not seen at all')
      .not.toMatch(SAYS_SAME);

    expect(await afterSwitch(page, '#ignore-case')).toMatch(SAYS_SAME);

    // And it is still only case being ignored - a real difference must
    // survive the switch, or "ignore case" has become "ignore everything".
    const stillDifferent = await compare(page, 'Hello World', 'hello there');
    expect(stillDifferent, 'ignoring case hid a difference that was not case')
      .not.toMatch(SAYS_SAME);
  });

  test('ignoring whitespace ignores whitespace, and only whitespace', async ({ page }) => {
    const before = await compare(page, 'a  b', 'a b');
    expect(before, 'control failed: whitespace difference was not seen at all')
      .not.toMatch(SAYS_SAME);

    expect(await afterSwitch(page, '#ignore-whitespace')).toMatch(SAYS_SAME);

    const stillDifferent = await compare(page, 'a  b', 'a c');
    expect(stillDifferent, 'ignoring whitespace hid a difference that was not whitespace')
      .not.toMatch(SAYS_SAME);
  });

  test('ignoring blank lines ignores blank lines, and only blank lines', async ({ page }) => {
    const before = await compare(page, 'a\n\n\nb', 'a\nb');
    expect(before, 'control failed: blank lines were not seen as a difference')
      .not.toMatch(SAYS_SAME);

    expect(await afterSwitch(page, '#ignore-blank')).toMatch(SAYS_SAME);

    const stillDifferent = await compare(page, 'a\n\n\nb', 'a\nc');
    expect(stillDifferent, 'ignoring blank lines hid a real difference')
      .not.toMatch(SAYS_SAME);
  });
});

test.describe('text-diff: the presentation', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(URL_PATH);
  });

  test('both views show the change', async ({ page }) => {
    // Split and unified are two renderings of one answer. A view that drops
    // the change is worse than no view, because the reader concludes there
    // was not one.
    await compare(page, 'keep\nbefore\nkeep', 'keep\nafter\nkeep');

    for (const view of ['split', 'unified']) {
      await page.locator('#view').selectOption(view);
      await expect(page.locator('#diff-view'), `the ${view} view lost the change`)
        .toContainText('after');
      await expect(page.locator('#diff-view')).toContainText('before');
    }
  });

  test('swapping the sides swaps the sides', async ({ page }) => {
    await compare(page, 'left side only', 'right side only');

    await page.locator('#swap').click();
    await expect(page.locator('#input')).toHaveValue('right side only');
    await expect(page.locator('#input-b')).toHaveValue('left side only');
  });
});

test.describe('text-diff: the promise', () => {
  test('neither side ever appears in a request', async ({ page }) => {
    // People compare a config against a working one, and a contract against
    // the version they signed. Both boxes are as sensitive as each other, so
    // both are checked.
    await page.goto(URL_PATH);

    const traffic: string[] = [];
    page.on('request', (req) => {
      traffic.push(`${req.method()} ${req.url()} ${(req.postData() ?? '').slice(0, 8000)}`);
    });

    const leftSecret = 'ghp_QAcanaryLEFT9f3e71dNotForSending';
    const rightSecret = 'ghp_QAcanaryRIGHT4a2c88eNotForSending';
    await compare(page, `token=${leftSecret}`, `token=${rightSecret}`);
    await quiet(page);

    for (const entry of traffic) {
      expect(entry, 'the left-hand text was sent').not.toContain(leftSecret);
      expect(entry, 'the right-hand text was sent').not.toContain(rightSecret);
    }
  });
});


for (const [name, original, changed, ignore] of [
  ['final newline', 'alpha', 'alpha\n', false],
  ['CRLF', 'alpha\r\nbeta\r\n', 'alpha\r\nBETA\r\n', false],
  ['ignored blanks and case', 'alpha\n\nbeta', 'ALPHA\nbeta\n', true],
] as const) {
  test(`text-diff: downloaded patch applies exactly: ${name}`, async ({ page }) => {
    await page.goto(URL_PATH);
    await page.locator('#file-input').setInputFiles([
      { name: 'original.txt', mimeType: 'text/plain', buffer: Buffer.from(original) },
      { name: 'changed.txt', mimeType: 'text/plain', buffer: Buffer.from(changed) },
    ]);
    await expect(page.locator('#download')).toHaveAttribute('href', /^blob:/);
    if (ignore) {
      await page.locator('#ignore-case').check();
      await page.locator('#ignore-blank').check();
    }
    const pending = page.waitForEvent('download');
    await page.locator('#download').click();
    const saved = await pending;
    const patch = fs.readFileSync((await saved.path())!, 'utf8')
      .replace(/^--- original$/m, '--- a/input.txt').replace(/^\+\+\+ changed$/m, '+++ b/input.txt');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'abox-patch-'));
    try {
      fs.writeFileSync(path.join(dir, 'input.txt'), original);
      const patchFile = path.join(dir, 'changes.patch');
      fs.writeFileSync(patchFile, patch);
      execFileSync('git', ['apply', '--no-index', '--whitespace=nowarn', patchFile], { cwd: dir });
      expect(fs.readFileSync(path.join(dir, 'input.txt'))).toEqual(Buffer.from(changed));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}


test('text-diff: editing retires the previous Copy and Download before the debounce', async ({ page }) => {
  await page.goto('/text-diff/');
  await expect(page.locator('#boot-warning')).toHaveCount(0);
  await page.locator('#input').fill("old input");
  await page.locator('#input-b').fill('another input');
  await expect(page.locator('#download')).toBeVisible();
  await expect(page.locator('#copy')).toBeEnabled();
  // Inspect in the input event's own turn, before a short debounce can expire.
  const actions = await page.locator('#input').evaluate((node, value) => {
    (node as HTMLTextAreaElement).value = value;
    node.dispatchEvent(new Event('input', { bubbles: true }));
    return {
      copyDisabled: (document.querySelector('#copy') as HTMLButtonElement).disabled,
      downloadHidden: (document.querySelector('#download') as HTMLElement).hidden,
    };
  }, "new input");
  expect(actions).toEqual({ copyDisabled: true, downloadHidden: true });
  await expect(page.locator('#download')).toBeVisible();
  await expect(page.locator('#copy')).toBeEnabled();
});


for (const edit of ['untouched CRLF', 'edited text', 'swapped sides'] as const) {
  test(`text-diff: a patch after changing language preserves ${edit}`, async ({ page }) => {
    await page.goto(URL_PATH);
    let original = 'keep\r\nbefore\r\n';
    let changed = 'keep\r\nafter\r\n';
    await page.locator('#file-input').setInputFiles([
      { name: 'before.txt', mimeType: 'text/plain', buffer: Buffer.from(original) },
      { name: 'after.txt', mimeType: 'text/plain', buffer: Buffer.from(changed) },
    ]);
    await expect(page.locator('#download')).toBeVisible();
    if (edit === 'edited text') {
      changed = 'keep\nedited\n';
      await page.locator('#input-b').fill(changed);
    } else if (edit === 'swapped sides') {
      await page.locator('#swap').click();
      [original, changed] = [changed, original];
    }
    await expect(page.locator('#download')).toBeVisible();
    await page.locator('details.lang-pick summary').first().click();
    const from = new URL(page.url()).pathname;
    await Promise.all([
      page.waitForURL((url) => url.pathname !== from),
      page.locator('.lang-pick-menu a').first().click(),
    ]);
    await expect(page.locator('#boot-warning')).toHaveCount(0);
    await expect(page.locator('#download')).toBeVisible();
    await expect(page.locator('#input')).toHaveValue(original.replaceAll('\r\n', '\n'));
    await expect(page.locator('#input-b')).toHaveValue(changed.replaceAll('\r\n', '\n'));
    const pending = page.waitForEvent('download');
    await page.locator('#download').click();
    const saved = await pending;
    const patch = fs.readFileSync((await saved.path())!, 'utf8')
      .replace(/^--- original$/m, '--- a/input.txt').replace(/^\+\+\+ changed$/m, '+++ b/input.txt');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'abox-language-patch-'));
    try {
      fs.writeFileSync(path.join(dir, 'input.txt'), original);
      const patchFile = path.join(dir, 'changes.patch');
      fs.writeFileSync(patchFile, patch);
      execFileSync('git', ['apply', '--no-index', '--whitespace=nowarn', patchFile], { cwd: dir });
      expect(fs.readFileSync(path.join(dir, 'input.txt'))).toEqual(Buffer.from(changed));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

// Both of these landed on the website before they reached production. They ask
// the checkout rather than a date, so the cases below start running by themselves
// on whichever deployment first carries the behaviour.
const REFUSES_BAD_TEXT = fs.readFileSync(path.join(ETOOLBOX_DIR, 'shared', 'js', 'text-import.js'), 'utf8')
  .includes('fatal: true');
const CARRIES_TABLES = discoverTools().includes('stitch-tables');

test.describe('text-diff: files it cannot read', () => {
  test.skip(!REFUSES_BAD_TEXT, 'this site does not refuse undecodable text yet');

  test.beforeEach(async ({ page }) => {
    await page.goto(URL_PATH);
  });

  const pick = (page: Page, left: Buffer, right: Buffer) => page.locator('#file-input').setInputFiles([
    { name: 'original.txt', mimeType: 'text/plain', buffer: left },
    { name: 'changed.txt', mimeType: 'text/plain', buffer: right },
  ]);

  // The silent failure this file exists for. Decoded with replacement characters,
  // each of these pairs is one string, and the page called them identical.
  for (const [encoding, left, right] of [
    ['Windows-1252', Buffer.from('Müller\n', 'latin1'), Buffer.from('Möller\n', 'latin1')],
    ['GBK', Buffer.from([0xd5, 0xc5, 0xc8, 0xfd, 0x0a]), Buffer.from([0xc0, 0xee, 0xcb, 0xc4, 0x0a])],
  ] as const) {
    test(`two different ${encoding} files are refused, never called identical`, async ({ page }) => {
      await pick(page, left, right);
      // Said under the drop zone (#load-error) since website#682, and in the
      // last step (#error) before it. Either place counts, so the case holds
      // against production and a preview alike; drop #error once it is live.
      await expect(page.locator('#load-error:visible, #error:visible').first()).toBeVisible();
      await expect(page.locator('#result-note')).not.toHaveText(SAYS_SAME);
      await expect(page.locator('#input'), 'a damaged text reached the box').toHaveValue('');
      await expect(page.locator('#input-b'), 'a damaged text reached the box').toHaveValue('');
    });
  }

  test('the same two names in UTF-8 are compared, so the refusal is about the encoding', async ({ page }) => {
    await pick(page, Buffer.from('Müller\n', 'utf8'), Buffer.from('Möller\n', 'utf8'));
    await expect(page.locator('#diff-view .diff-table')).toBeVisible();
    await expect(page.locator('#error')).toBeHidden();
    await expect(page.locator('#result-note')).not.toHaveText(SAYS_SAME);
  });

  test('files marked as UTF-16 are read as what they say they are', async ({ page }) => {
    const utf16 = (text: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
    await pick(page, utf16('Müller\n'), utf16('Möller\n'));
    await expect(page.locator('#input')).toHaveValue('Müller\n');
    await expect(page.locator('#input-b')).toHaveValue('Möller\n');
    await expect(page.locator('#result-note')).not.toHaveText(SAYS_SAME);
  });
});

test.describe('text-diff: carrying two tables on to Stitch Tables', () => {
  test.skip(!CARRIES_TABLES, 'this site does not ship stitch-tables yet');

  test.beforeEach(async ({ page }) => {
    await page.goto(URL_PATH);
  });

  test('text that merely contains commas is not offered the hand-off', async ({ page }) => {
    const offer = page.locator('#csv-pipeline');
    for (const [left, right] of [
      ['Dear team, thanks for the update.\nThe meeting moved to Friday, at noon.\n',
        'Dear team, thanks for the quick update.\nThe meeting moved to Thursday, at noon.\n'],
      ['function add(a, b) {\n  return a + b;\n}\n', 'function add(a, b) {\n  return a - b;\n}\n'],
      ['apples, pears\nmilk, eggs\n', 'apples, plums\nmilk, eggs\n'],
    ]) {
      await compare(page, left, right);
      await expect(offer, `offered to stitch: ${left}`).toBeHidden();
    }

    // Control: the offer does exist, and still appears for what it is meant for.
    await compare(page, 'id,name\n1,Ada\n', 'id,name\n1,Adele\n');
    await expect(offer).toBeVisible();
  });

  test('two CSV sources arrive in order, already read, and only once', async ({ page }) => {
    test.skip(!await keepsFilesInStorage(page), 'this engine cannot preserve a File in storage');

    const original = 'id,name\n1,Ada\n2,Bo\n';
    const changed = 'id,team\n1,Blue\n3,Gold\n';
    await compare(page, original, changed);
    await page.locator('#stitch-tables').click();
    await page.waitForURL('**/stitch-tables/');

    await expect(page.locator('#input-a'), 'the original did not become table A').toHaveValue(original);
    await expect(page.locator('#input-b'), 'the changed text did not become table B').toHaveValue(changed);
    await expect(page.locator('#stitch'), 'the pair arrived but was not read').toBeEnabled();
    await expect(page.locator('#status-a')).toContainText('Rows: 2');

    await page.goto('/stitch-tables/');
    await expect(page.locator('#input-a'), 'the transfer was delivered a second time').toHaveValue('');
  });
});
