import fs from 'node:fs';
import path from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import {
  FOLDER_SYNC, answer, chooseFolder, compared, contentBytes, decide, device, expectedTree, openSync, put, requestFrom,
  requestSync, rows, says, sent, startSync, syncBroker, tree, type Files,
} from '../../lib/folder-sync';
import { expectRequestsNearHostControls, listedConnection, reviewPairingRequestLater } from '../../lib/pairing-approval';
import { rendezvousAdmitsThisOrigin } from '../../lib/rendezvous';
import { reserveRendezvous } from '../../lib/rendezvous-pacing';
import { discoverTools } from '../../lib/tools';
import { zipEntries } from '../../lib/zip';

/**
 * Tool-level functional tests for Folder Sync, at '/folder-sync/'.
 *
 * Two pages each hold a folder, one approves the other, and files move between
 * them. A sync that goes wrong takes somebody's work with it, so what is
 * checked is the folders themselves: every file's size and SHA-256, read back
 * out of the browser's storage after the page says it has finished, against
 * contents made here. The page's own count of what it copied is compared with
 * that and never stands in for it.
 *
 * The other half is what must not happen: nothing about a folder leaves before
 * its owner approves, a folder set to Send only is never written to even by a
 * page that asks for it, and a sync stopped half-way leaves the old file.
 */

const exists = discoverTools().includes('folder-sync');
const MIB = 1024 * 1024;

/** The two-page cases: Chromium has the folders to write, and connects two of its own pages on a CI runner. */
function connects(browserName: string): void {
  test.skip(browserName !== 'chromium', 'two WebKit pages cannot reach each other over local candidates on a CI runner (lib/runner-network.ts), and WebKit has no folder to write into');
  test.setTimeout(120_000);
}

/** Two devices, their folders chosen, joined and compared. */
async function join(laptop: Page, phone: Page, files: { laptop: number; phone: number }): Promise<string> {
  await chooseFolder(laptop, files.laptop);
  await chooseFolder(phone, files.phone);
  const code = await startSync(laptop);
  await requestSync(phone, code, 'Phone');
  await answer(laptop, 'Phone', 'approve');
  await compared(laptop, phone);
  return code;
}

async function finished(page: Page, copied: number, delivered: number, failed = 0): Promise<void> {
  await says(page, '#sync-results-text', 'sync.done', { copied, delivered, failed }, 40_000);
}

/** Real files with real dates, for the browsers that are handed a folder rather than opened one. */
function folderOnDisk(name: string, files: Record<string, { content: string; date: string }>): string {
  const folder = test.info().outputPath(name);
  for (const [file, { content, date }] of Object.entries(files)) {
    const target = path.join(folder, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    fs.utimesSync(target, new Date(date), new Date(date));
  }
  return folder;
}

test.describe('Folder Sync', () => {
  test.skip(!exists, 'folder-sync is not in this etoolbox checkout yet');

  test('two folders end up the same, and nothing about them is sent before approval', async ({ context, browserName }) => {
    connects(browserName);
    const broker = syncBroker();
    await broker.install(context);
    const laptop = await device(context, 'Laptop files');
    const phone = await device(context, 'Phone files');
    await openSync(laptop);
    await openSync(phone);

    const same = { 'both/same.txt': 'the same words, saved at different times' };
    const fromLaptop: Files = {
      'budget.csv': 'a,b\n1,2\n', 'empty.txt': '', 'photos/été/東京 1.bin': { bytes: 2 * MIB + 12_345, seed: 7 },
    };
    const fromPhone: Files = { 'notes.txt': 'the newer notes, from the phone', 'voice/memo.bin': { bytes: 70_000, seed: 9 } };
    await put(laptop, { ...same, ...fromLaptop, 'notes.txt': 'old notes' });
    await put(phone, { ...same, ...fromPhone, 'plan.md': 'old plan' });
    await put(laptop, { 'plan.md': 'the newer plan, from the laptop' });

    await chooseFolder(laptop, 6);
    await chooseFolder(phone, 4);
    expect(await laptop.evaluate(() => (window as any).__syncQA.picks.map((pick: any) => pick.mode))).toEqual(['readwrite']);
    const code = await startSync(laptop);
    await requestSync(phone, code, 'Phone on the sofa');
    await expect(requestFrom(laptop, 'Phone on the sofa')).toBeVisible({ timeout: 25_000 });
    await says(phone, '#guest-status', 'guest.waiting');
    for (const page of [laptop, phone]) {
      await expect(page.locator('#sync-panel')).toBeHidden();
      const early = await sent(page);
      expect(early.types.filter((type) => !['hello', 'request'].includes(type)), 'sent before approval').toEqual([]);
      expect(early.text).not.toMatch(/budget|notes|Laptop files|Phone files/);
      expect(early.lanes).toBe(0);
    }
    await reviewPairingRequestLater(laptop);
    await expectRequestsNearHostControls(laptop, '#host-stop');
    await answer(laptop, 'Phone on the sofa', 'approve');
    await compared(laptop, phone);

    const kinds = async (page: Page) => Object.fromEntries(
      Object.entries(await rows(page)).map(([file, row]) => [file, `${row.kind} ${row.action}`]));
    expect(await kinds(laptop)).toEqual({
      'budget.csv': 'only-here send', 'empty.txt': 'only-here send', 'photos/été/東京 1.bin': 'only-here send',
      'plan.md': 'newer-here send', 'notes.txt': 'newer-there receive', 'voice/memo.bin': 'only-there receive',
    });
    expect(await kinds(phone)).toEqual({
      'budget.csv': 'only-there receive', 'empty.txt': 'only-there receive', 'photos/été/東京 1.bin': 'only-there receive',
      'plan.md': 'newer-there receive', 'notes.txt': 'newer-here send', 'voice/memo.bin': 'only-here send',
    });
    await says(laptop, '#sync-summary', 'sync.summary', { send: 4, receive: 2, skip: 0, same: 1 });
    for (const page of [laptop, phone]) {
      expect((await sent(page)).fileBytes, 'file contents sent before Sync now').toBe(0);
    }

    await phone.locator('#sync-start').click();
    await finished(laptop, 2, 4);
    await finished(phone, 4, 2);
    const whole = expectedTree({ ...same, ...fromLaptop, ...fromPhone, 'plan.md': 'the newer plan, from the laptop' });
    expect(await tree(laptop)).toEqual(whole);
    expect(await tree(phone)).toEqual(whole);

    // Every copied file now carries a date of its own, and must not be offered back.
    await compared(laptop, phone);
    await says(laptop, '#sync-status', 'sync.same');
    await says(phone, '#sync-status', 'sync.same');
    await laptop.locator('#sync-compare').click();
    await compared(laptop, phone);
    await says(laptop, '#sync-status', 'sync.same');
    await expect(laptop.locator('#sync-start')).toBeDisabled();

    expect(broker.observed.problems).toEqual([]);
    expect(broker.observed.frames.length).toBeGreaterThan(0);
    expect([...broker.observed.frames, ...broker.observed.urls].join('\n'), 'what the introduction service saw')
      .not.toMatch(/budget|notes|memo|sofa|Laptop files|Phone files/);
  });

  test('a folder set to Send only is never written to, even when the other page asks', async ({ context, browserName }) => {
    connects(browserName);
    await syncBroker().install(context);
    const laptop = await device(context, 'Laptop files');
    const phone = await device(context, 'Phone files');
    await openSync(laptop);
    await openSync(phone);
    const master: Files = { 'only-laptop.txt': 'from the laptop', 'shared.txt': 'the older copy' };
    await put(laptop, master);
    await put(phone, { 'shared.txt': 'the newer copy on the phone', 'only-phone.txt': 'from the phone' });
    await laptop.locator('#mode-send').check();
    await join(laptop, phone, { laptop: 2, phone: 2 });
    expect(await laptop.evaluate(() => (window as any).__syncQA.picks.map((pick: any) => pick.mode)),
      'Send only asks the browser for no permission to write').toEqual(['read']);

    for (const page of [laptop, phone]) {
      const offered = await rows(page);
      expect(offered['only-phone.txt'].action).toBeNull();
      expect(offered['shared.txt'].action, 'the newer copy would have to be written to the laptop').toBe('skip');
      expect(offered['shared.txt'].choices).toEqual([page === laptop ? 'send' : 'receive', 'skip']);
    }
    await phone.locator('#sync-start').click();
    await finished(phone, 1, 0);
    await finished(laptop, 0, 1);
    await compared(laptop, phone);

    // A page that ignores what it was told and asks to write anyway.
    const generation = async (page: Page) => Math.max(...(await sent(page)).text.split('\n')
      .map((frame) => JSON.parse(frame)).filter((frame) => frame.type === 'list').map((frame) => frame.gen));
    const gens = [await generation(laptop), await generation(phone)];
    await phone.evaluate((gens) => {
      (window as any).__syncQA.control.send(JSON.stringify({
        protocol: 'folder-sync-v1', type: 'sync', id: 'ab'.repeat(16), gens, part: [['only-phone.txt', 'host']], done: true,
      }));
    }, gens);
    await expect.poll(async () => (await sent(laptop)).text.split('\n').map((frame) => JSON.parse(frame))
      .find((frame) => frame.id === 'ab'.repeat(16))).toMatchObject({ type: 'sync-no', reason: 'invalid' });
    expect(await tree(laptop)).toEqual(expectedTree(master));
    expect(await tree(phone)).toEqual(expectedTree({
      'only-laptop.txt': 'from the laptop', 'shared.txt': 'the newer copy on the phone', 'only-phone.txt': 'from the phone',
    }));
  });

  test('each file does what its own row says', async ({ context, browserName }) => {
    connects(browserName);
    await syncBroker().install(context);
    const laptop = await device(context, 'Laptop files');
    const phone = await device(context, 'Phone files');
    await openSync(laptop);
    await openSync(phone);
    await put(laptop, { 'keep-both.txt': 'laptop version', 'restore.txt': 'the older version, which is wanted', 'send.txt': 'sent' });
    await put(phone, { 'keep-both.txt': 'the phone version', 'restore.txt': 'the newer version, a mistake', 'private.txt': 'stays here' });
    await join(laptop, phone, { laptop: 3, phone: 3 });

    for (const file of ['keep-both.txt', 'restore.txt', 'send.txt', 'private.txt']) await decide(laptop, file, 'skip');
    await says(laptop, '#sync-status', 'sync.idle');
    await expect(laptop.locator('#sync-start'), 'nothing is set to move').toBeDisabled();
    await decide(laptop, 'send.txt', 'send');
    await decide(laptop, 'restore.txt', 'send');
    await says(laptop, '#sync-summary', 'sync.summary', { send: 2, receive: 0, skip: 2, same: 0 });
    await laptop.locator('#sync-start').click();
    await finished(laptop, 0, 2);

    expect(await tree(laptop)).toEqual(expectedTree({
      'keep-both.txt': 'laptop version', 'restore.txt': 'the older version, which is wanted', 'send.txt': 'sent',
    }));
    expect(await tree(phone)).toEqual(expectedTree({
      'keep-both.txt': 'the phone version', 'restore.txt': 'the older version, which is wanted', 'send.txt': 'sent',
      'private.txt': 'stays here',
    }));
  });

  test('a browser that cannot write folders saves what it receives as a ZIP, and undecidable files stay put', async ({ context, browserName }) => {
    connects(browserName);
    await syncBroker().install(context);
    const laptop = await device(context, 'unused', { picker: false });
    const phone = await device(context, 'unused too', { picker: false });
    await openSync(laptop);
    await openSync(phone);
    const [older, newer] = ['2026-03-01T10:00:00Z', '2026-03-02T10:00:00Z'];
    // The accent is one character here and two there, as a Mac writes it.
    await laptop.locator('#folder-input').setInputFiles(folderOnDisk('Laptop folder', {
      'trip/route.txt': { content: 'north, then east', date: older },
      'Readme.txt': { content: 'capital', date: older },
      'clash.txt': { content: 'one edit', date: older },
      'copied.txt': { content: 'identical', date: older },
      'caf\u00e9.txt': { content: 'accent', date: older },
      'length.txt': { content: 'AAAA', date: newer },
    }));
    await phone.locator('#folder-input').setInputFiles(folderOnDisk('Phone folder', {
      'README.txt': { content: 'capitals', date: newer },
      'clash.txt': { content: 'another edit', date: older },
      'copied.txt': { content: 'identical', date: newer },
      'cafe\u0301.txt': { content: 'accent', date: older },
      'length.txt': { content: 'BBBB', date: older },
    }));
    await says(laptop, '#folder-status', 'folder.ready', { name: 'Laptop folder' });
    await says(phone, '#folder-status', 'folder.ready', { name: 'Phone folder' });
    await expect(phone.locator('#folder-support')).toBeVisible();
    const code = await startSync(laptop);
    await requestSync(phone, code, 'Phone');
    await answer(laptop, 'Phone', 'approve');
    await compared(laptop, phone);

    expect(await rows(phone)).toEqual({
      'Readme.txt': { kind: 'case', action: null, choices: [] },
      'README.txt': { kind: 'case', action: null, choices: [] },
      'clash.txt': { kind: 'conflict', action: 'skip', choices: ['send', 'receive', 'skip'] },
      'length.txt': { kind: 'newer-there', action: 'receive', choices: ['send', 'receive', 'skip'] },
      'trip/route.txt': { kind: 'only-there', action: 'receive', choices: ['receive', 'skip'] },
    });
    await says(phone, '#sync-summary', 'sync.summary', { send: 0, receive: 2, skip: 3, same: 2 });
    await phone.locator('#sync-start').click();
    await finished(phone, 2, 0);
    const saved = phone.waitForEvent('download');
    await phone.locator('#zip-save').click();
    const download = await saved;
    expect(download.suggestedFilename()).toBe('Phone folder-received.zip');
    const entries = zipEntries(fs.readFileSync(await download.path()));
    expect(Object.fromEntries(entries.map((entry) => [entry.name, entry.data.toString('utf8')]))).toEqual({
      'trip/route.txt': 'north, then east', 'length.txt': 'AAAA',
    });
    await expect(laptop.locator('#zip-save'), 'nothing was received here').toBeHidden();
  });

  test('a sync cancelled in the middle of a file leaves the old one, and no trace of a new one', async ({ context, browserName }) => {
    connects(browserName);
    await syncBroker().install(context);
    const laptop = await device(context, 'Laptop files');
    const phone = await device(context, 'Phone files');
    await openSync(laptop);
    await openSync(phone);
    const before: Files = { 'album.bin': { bytes: 1_500_000, seed: 1 } };
    const after: Files = { 'album.bin': { bytes: 3 * MIB, seed: 2 }, 'new/folder/film.bin': { bytes: 2 * MIB, seed: 3 } };
    await put(phone, before);
    await put(laptop, after);
    await join(laptop, phone, { laptop: 2, phone: 1 });

    const hold = () => phone.evaluate(() => { Object.assign((window as any).__syncQA, { holdWrites: true, held: 0 }); });
    const held = () => expect.poll(() => phone.evaluate(() => (window as any).__syncQA.held), { timeout: 20_000 }).toBeGreaterThan(0);
    const letGo = () => phone.evaluate(() => {
      const state = (window as any).__syncQA;
      state.holdWrites = false;
      state.release?.();
    });

    for (const [canceller, file] of [[phone, 'album.bin'], [laptop, 'new/folder/film.bin']] as const) {
      await hold();
      await decide(laptop, 'album.bin', file === 'album.bin' ? 'send' : 'skip');
      await laptop.locator('#sync-start').click();
      await held();
      await canceller.locator('#sync-cancel').click();
      await says(laptop, '#sync-results-text', 'sync.cancelled');
      await says(phone, '#sync-results-text', 'sync.cancelled');
      await letGo();
      await expect.poll(() => tree(phone), { message: `the phone's folder after ${file} was cancelled` }).toEqual(expectedTree(before));
      await compared(laptop, phone);
    }

    await expect.poll(async () => Object.keys(await rows(laptop)).sort()).toEqual(['album.bin', 'new/folder/film.bin']);
    await laptop.locator('#sync-start').click();
    await finished(laptop, 0, 2);
    expect(await tree(phone)).toEqual(expectedTree(after));
    expect(await tree(laptop)).toEqual(expectedTree(after));
  });

  test('a file changed after the comparison is reported, not copied, and offered again', async ({ context, browserName }) => {
    connects(browserName);
    await syncBroker().install(context);
    const laptop = await device(context, 'Laptop files');
    const phone = await device(context, 'Phone files');
    await openSync(laptop);
    await openSync(phone);
    await put(phone, { 'draft.txt': 'nothing yet' });
    await put(laptop, { 'draft.txt': 'second draft', 'steady.txt': 'unchanged' });
    await join(laptop, phone, { laptop: 2, phone: 1 });
    await put(laptop, { 'draft.txt': 'third draft, saved after comparing' });

    await phone.locator('#sync-start').click();
    await finished(phone, 1, 0, 1);
    const reason = await phone.locator('#phrases [data-phrase="reason.changed"]').textContent();
    await says(phone, '#sync-failures li', 'failure.item', { path: 'draft.txt', reason: reason! });
    expect(await tree(phone)).toEqual(expectedTree({ 'draft.txt': 'nothing yet', 'steady.txt': 'unchanged' }));

    await compared(laptop, phone);
    expect(Object.keys(await rows(phone))).toEqual(['draft.txt']);
    await phone.locator('#sync-start').click();
    await finished(phone, 1, 0);
    expect(await tree(phone)).toEqual(expectedTree({ 'draft.txt': 'third draft, saved after comparing', 'steady.txt': 'unchanged' }));
  });

  test('a device that is turned away learns nothing about the folder', async ({ context, browserName }) => {
    connects(browserName);
    await syncBroker().install(context);
    const laptop = await device(context, 'Laptop files');
    const phone = await device(context, 'Phone files');
    await openSync(laptop);
    await openSync(phone);
    await put(laptop, { 'secret-plans.txt': 'private' });
    await chooseFolder(laptop, 1);
    await chooseFolder(phone, 0);
    await requestSync(phone, await startSync(laptop), 'A stranger');
    await answer(laptop, 'A stranger', 'deny');
    await says(phone, '#guest-status', 'guest.denied');
    await expect(phone.locator('#sync-panel')).toBeHidden();
    await expect(laptop.locator('#sync-panel')).toBeHidden();
    await expect(requestFrom(laptop, 'A stranger')).toHaveCount(0);
    const told = await sent(laptop);
    expect(told.types).not.toContain('folder');
    expect(told.types).not.toContain('list');
    expect(told.text).not.toMatch(/secret|Laptop files/);
    expect(await tree(phone)).toEqual({});
  });

  test('one device at a time: a third is refused, the approved one may return, and Stop ends it', async ({ context, browserName }) => {
    connects(browserName);
    await syncBroker().install(context);
    const laptop = await device(context, 'Laptop files');
    const phone = await device(context, 'Phone files');
    const tablet = await device(context, 'Tablet files');
    for (const page of [laptop, phone, tablet]) await openSync(page);
    await put(laptop, { 'a.txt': 'a' });
    const code = await join(laptop, phone, { laptop: 1, phone: 0 });

    await chooseFolder(tablet, 0);
    await requestSync(tablet, code, 'Tablet');
    await says(tablet, '#guest-status', 'connection.busy');
    await expect(tablet.locator('#sync-panel')).toBeHidden();
    await expect(phone.locator('#sync-panel'), 'the pair already syncing is left alone').toBeVisible();

    await phone.locator('#guest-stop').click();
    await expect(laptop.locator('#sync-panel')).toBeHidden();
    await requestSync(phone, code, 'Phone');
    await compared(laptop, phone);
    await expect(laptop.locator('#guest-requests li'), 'already approved in this session').toHaveCount(0);

    await laptop.locator('#host-stop').click();
    await says(laptop, '#host-status', 'host.stopped');
    await says(phone, '#guest-status', 'connection.ended');
    await expect(phone.locator('#sync-panel')).toBeHidden();
    await expect(laptop.locator('#share-link')).toHaveValue('');
  });

  test('the host is told when the other device leaves', async ({ context, browserName }) => {
    connects(browserName);
    await syncBroker().install(context);
    const laptop = await device(context, 'Laptop files');
    const phone = await device(context, 'Phone files');
    await openSync(laptop);
    await openSync(phone);
    await join(laptop, phone, { laptop: 0, phone: 0 });
    await phone.locator('#guest-stop').click();
    await expect(laptop.locator('#sync-panel')).toBeHidden();
    await says(laptop, '#host-status', 'host.lost');
  });

  test('a listed sync shows only its code, and joining from the list still needs approval', async ({ context, browserName }) => {
    connects(browserName);
    const broker = syncBroker();
    await broker.install(context);
    const laptop = await device(context, 'Laptop files');
    const phone = await device(context, 'Phone files');
    await openSync(laptop);
    await openSync(phone);
    await put(laptop, { 'a.txt': 'a' });
    await chooseFolder(laptop, 1);
    await chooseFolder(phone, 0);
    await laptop.locator('#host-discoverable').check();
    const code = await startSync(laptop);
    await says(laptop, '#host-publication-status', 'discovery.published');
    await phone.locator('#discovery-start').click();
    await phone.locator('#guest-note').fill('Phone from the list');
    await expect(listedConnection(phone, code)).toBeVisible();
    await listedConnection(phone, code).click();
    await expect(requestFrom(laptop, 'Phone from the list')).toBeVisible({ timeout: 25_000 });
    await expect(phone.locator('#sync-panel')).toBeHidden();
    await answer(laptop, 'Phone from the list', 'approve');
    await compared(laptop, phone);

    const published = broker.observed.frames.map((frame) => JSON.parse(frame)).filter((frame) => frame.publish);
    expect(published.length).toBeGreaterThan(0);
    for (const { publish } of published) expect(Object.keys(publish).sort()).toEqual(['code', 'lease']);
    expect(broker.observed.problems).toEqual([]);
  });

  test('two folders sync through the real introduction service', async ({ context, browserName }) => {
    connects(browserName);
    test.skip(!rendezvousAdmitsThisOrigin(), 'the introduction service does not admit this origin');
    await reserveRendezvous(4);
    const laptop = await device(context, 'Laptop files');
    const phone = await device(context, 'Phone files');
    await openSync(laptop);
    await openSync(phone);
    await put(laptop, { 'from-laptop.txt': 'hello from the laptop' });
    await put(phone, { 'from-phone.txt': 'hello from the phone' });
    await join(laptop, phone, { laptop: 1, phone: 1 });
    await laptop.locator('#sync-start').click();
    await finished(laptop, 1, 1);
    await finished(phone, 1, 1);
    const whole = expectedTree({ 'from-laptop.txt': 'hello from the laptop', 'from-phone.txt': 'hello from the phone' });
    expect(await tree(laptop)).toEqual(whole);
    expect(await tree(phone)).toEqual(whole);
    await laptop.locator('#host-stop').click();
    await says(phone, '#guest-status', 'connection.ended');
  });

  test('without a folder nothing starts and nothing is contacted', async ({ context }) => {
    const broker = syncBroker();
    await broker.install(context);
    const page = await device(context, 'unused', { picker: false });
    await openSync(page);
    test.skip(await page.locator('#host-start').isDisabled(), 'this browser build has no WebRTC');
    await page.locator('#host-start').click();
    await says(page, '#host-status', 'host.need-folder');
    await requestSync(page, 'sync-abcdefghijklmnop', 'Phone');
    await says(page, '#guest-status', 'guest.folder-first');
    expect(broker.observed.urls).toEqual([]);
    expect(await page.evaluate(() => (window as any).__syncQA.peers)).toBe(0);
  });

  test('system litter and lock files are left out, and named', async ({ context }) => {
    const page = await device(context, 'unused', { picker: false });
    await openSync(page);
    const date = '2026-03-01T10:00:00Z';
    const words = 'kept';
    await page.locator('#folder-input').setInputFiles(folderOnDisk('Papers', {
      'letter.txt': { content: words, date }, 'deep/er/still.txt': { content: words, date },
      'Thumbs.db': { content: 'x', date }, 'deep/desktop.ini': { content: 'x', date },
      '~$letter.docx': { content: 'x', date },
    }));
    const bytes = (await page.locator('#phrases [data-phrase="size.bytes"]').textContent())!
      .replace('{n}', String(contentBytes(words).length * 2));
    await says(page, '#folder-status', 'folder.ready', { name: 'Papers', size: bytes });
    await page.locator('#folder-skipped summary').click();
    const phrase = async (key: string) => (await page.locator(`#phrases [data-phrase="${key}"]`).textContent())!;
    const item = await phrase('skip.item');
    const [system, temporary] = [await phrase('skip.system'), await phrase('skip.temporary')];
    // Paths inside the folder, never with the folder's own name in front: the
    // same folder has another name on the other device.
    expect((await page.locator('#folder-skipped-list li').allTextContents()).sort()).toEqual([
      ['Thumbs.db', system], ['deep/desktop.ini', system], ['~$letter.docx', temporary],
    ].map(([file, reason]) => item.replace('{path}', () => file).replace('{reason}', reason)));
  });

  test('an invitation link fills in its code, and a wrong one is refused before connecting', async ({ context }) => {
    const broker = syncBroker();
    await broker.install(context);
    const page = await device(context, 'unused', { picker: false });
    await openSync(page, 'sync-abcdefghijklmnop');
    await expect(page.locator('#guest-code')).toHaveValue('sync-abcdefghijklmnop');
    await expect(page.locator('#host-panel')).toBeHidden();
    test.skip(await page.locator('#guest-connect').isDisabled(), 'this browser build has no WebRTC');
    await page.locator('#folder-input').setInputFiles(folderOnDisk('Papers', { 'a.txt': { content: 'a', date: '2026-03-01T10:00:00Z' } }));
    await says(page, '#folder-status', 'folder.ready', { name: 'Papers' });
    // Another pairing tool's code, one letter short, and a digit the codes never use.
    for (const code of ['tab-abcdefghijklmnop', 'sync-abcdefghijklmno', 'sync-abcdefghijklmno1']) {
      await requestSync(page, code, 'Phone');
      await says(page, '#guest-status', 'code.invalid');
    }
    expect(broker.observed.urls).toEqual([]);

    // A whole link pastes as well as a code does; this one's sync has closed.
    await requestSync(page, `https://abox.tools${FOLDER_SYNC}#sync-abcdefghijklmnop`, 'Phone');
    await says(page, '#guest-status', 'connection.not-found');
    expect(broker.observed.urls).toHaveLength(1);
    expect(broker.observed.problems).toEqual([]);
    await expect(page.locator('#guest-connect'), 'it can be tried again').toBeEnabled();
  });

  test('without permission to write, the page goes back to Send only and says so', async ({ context, browserName }) => {
    test.skip(browserName !== 'chromium', 'only Chromium opens a folder it could be allowed to write into');
    const page = await device(context, 'Laptop files');
    await openSync(page);
    await put(page, { 'a.txt': 'a' });
    await page.locator('#mode-send').check();
    await chooseFolder(page, 1);
    await page.evaluate(() => { (window as any).FileSystemHandle.prototype.requestPermission = async () => 'denied'; });
    await page.locator('#mode-both').click();
    await says(page, '#folder-status', 'folder.write-denied');
    await expect(page.locator('#mode-send')).toBeChecked();
  });
});
