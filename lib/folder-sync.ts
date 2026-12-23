import { createHash } from 'node:crypto';
import { expect, type BrowserContext, type Page, type WebSocketRoute } from '@playwright/test';
import { withoutThirdParties } from './engine';
import { liveRendezvous } from './rendezvous';
import { reviewPairingRequestLater } from './pairing-approval';

export const FOLDER_SYNC = '/folder-sync/';

/**
 * Two devices for Folder Sync: a folder on each, and somebody to introduce them.
 *
 * What is supplied is only what a test cannot press: the browser's own folder
 * picker, which answers with a folder in the page's private storage. That is a
 * real FileSystemDirectoryHandle, so the reading, the writing, the replaced
 * files and their dates are all the browser's. The peer connection, its data
 * channels and every byte over them are native too, and only watched.
 */

/** A file's contents: some text, or this many bytes worked out from a seed. */
export type Content = string | { bytes: number; seed: number };
export type Files = Record<string, Content>;

export function contentBytes(content: Content): Buffer {
  if (typeof content === 'string') return Buffer.from(content, 'utf8');
  const out = Buffer.alloc(content.bytes);
  let state = content.seed;
  for (let at = 0; at < out.length; at += 1) {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    out[at] = state >>> 16;
  }
  return out;
}

/** What tree() says about a folder holding these files. */
export function expectedTree(files: Files): Record<string, string> {
  return Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1)).map(([path, content]) => {
    const bytes = contentBytes(content);
    return [path, `${bytes.length} ${createHash('sha256').update(bytes).digest('hex')}`];
  }));
}

/**
 * A device: one page, and a folder of its own by this name. Both devices of a
 * pair are pages of one context, as the other pairing specs have them, because
 * that is the arrangement a CI runner is known to connect.
 */
export async function device(context: BrowserContext, name: string, { picker = true }: { picker?: boolean } = {}): Promise<Page> {
  const page = await context.newPage();
  await page.addInitScript(({ name, picker }) => {
    const state = (window as any).__syncQA = {
      folder: name, picks: [] as any[], peers: 0, control: null as RTCDataChannel | null,
      sent: [] as { type: string; text: string }[], lanes: [] as string[], fileBytes: 0,
      holdWrites: false, held: 0, release: null as null | (() => void),
    };
    // Without a picker the page falls back to a folder input and a ZIP, which
    // is what Firefox and Safari get.
    Object.defineProperty(window, 'showDirectoryPicker', { configurable: true, writable: true,
      value: picker ? async (options: any) => {
        state.picks.push(options);
        const root = await navigator.storage.getDirectory();
        return root.getDirectoryHandle(name, { create: true });
      } : undefined });

    if (typeof RTCPeerConnection === 'function') {
      window.RTCPeerConnection = new Proxy(RTCPeerConnection, { construct(target, args) {
        state.peers += 1;
        return Reflect.construct(target, args);
      } });
      const send = RTCDataChannel.prototype.send;
      RTCDataChannel.prototype.send = function (this: RTCDataChannel, data: any) {
        const lane = this.label.startsWith('folder-sync-files:');
        if (lane && !state.lanes.includes(this.label)) state.lanes.push(this.label);
        if (typeof data !== 'string') state.fileBytes += data.byteLength;
        else if (!lane) {
          state.control = this;
          state.sent.push({ type: JSON.parse(data).type, text: data });
        }
        return send.call(this, data);
      };
    }

    const Writable = (window as any).FileSystemWritableFileStream;
    if (Writable) {
      const write = Writable.prototype.write;
      Writable.prototype.write = async function (chunk: any) {
        if (state.holdWrites) {
          state.held += 1;
          await new Promise<void>((resolve) => { state.release = resolve; });
        }
        return write.call(this, chunk);
      };
    }
  }, { name, picker });
  return page;
}

/**
 * The introduction service, as far as this tool uses it: rooms, the messages
 * passed between their two ends, and the list of open invitations. It never
 * makes a description or a candidate of its own.
 */
export function syncBroker() {
  const endpoint = liveRendezvous('tools/folder-sync/src/session.js');
  type Room = { host: WebSocketRoute; guests: Map<string, WebSocketRoute>; lease: string };
  const rooms = new Map<string, Room>();
  const observers = new Set<WebSocketRoute>();
  const listed = new Set<string>();
  const observed = { urls: [] as string[], frames: [] as string[], problems: [] as string[] };
  let serial = 0;

  const say = (ws: WebSocketRoute, message: unknown) => {
    try { ws.send(JSON.stringify(message)); } catch { /* That page has gone. */ }
  };
  const shut = (ws: WebSocketRoute, code: number) => { void ws.close({ code }).catch(() => {}); };
  const announce = () => {
    const list = [...listed].map((code) => ({ code, local: true }));
    for (const ws of observers) say(ws, { type: 'shares', tool: 'folder-sync', list });
  };

  function connect(ws: WebSocketRoute): void {
    const url = new URL(ws.url());
    observed.urls.push(ws.url());
    const code = url.pathname.match(/^\/ws\/(sync-[a-z2-7]{16})$/)?.[1];
    const role = url.searchParams.get('role');
    if (url.searchParams.get('tool') !== 'folder-sync' || (url.pathname !== '/discover' && (!code || !role))) {
      observed.problems.push(`an address the service does not have: ${ws.url()}`);
      shut(ws, 1008);
      return;
    }
    if (!code) {
      observers.add(ws);
      ws.onMessage((data) => {
        const text = String(data);
        if (text === 'ping') { ws.send('pong'); return; }
        observed.frames.push(text);
        const { publish } = JSON.parse(text);
        if (publish && rooms.get(publish.code)?.lease !== publish.lease) observed.problems.push('a listing without its room\'s lease');
        else if (publish) listed.add(publish.code);
        announce();
      });
      ws.onClose(() => { observers.delete(ws); });
      setTimeout(announce, 50);
      return;
    }

    const id = `v:${serial += 1}`;
    if (role === 'host') rooms.set(code, { host: ws, guests: new Map(), lease: `qa-lease-${id.slice(2).padStart(12, '0')}` });
    let introduced = false;
    ws.onMessage((data) => {
      const text = String(data);
      const room = rooms.get(code);
      if (text === 'ping') {
        ws.send('pong');
        if (introduced) return;
        introduced = true;
        if (role === 'host') {
          if (url.searchParams.get('discover') === '1') {
            say(ws, { type: 'host-ready', discovery: { code, lease: room!.lease, tool: 'folder-sync' } });
          }
        } else if (room) {
          room.guests.set(id, ws);
          say(ws, { type: 'ready' });
        } else shut(ws, 4404);
        return;
      }
      observed.frames.push(text);
      const message = JSON.parse(text);
      if (!room) return;
      if (role === 'host') {
        const guest = room.guests.get(message.to);
        if (guest) say(guest, { type: 'signal', data: message.data });
      } else say(room.host, { type: 'signal', from: id, data: message.data });
    });
    ws.onClose(() => {
      const room = rooms.get(code);
      if (!room) return;
      if (role === 'host') {
        rooms.delete(code);
        listed.delete(code);
        announce();
        for (const guest of room.guests.values()) shut(guest, 4410);
      } else if (room.guests.delete(id)) say(room.host, { type: 'leave', id });
    });
  }

  return {
    observed,
    install: (context: BrowserContext) => context.routeWebSocket((url) => url.origin === endpoint, connect),
  };
}

export async function openSync(page: Page, code = ''): Promise<void> {
  await withoutThirdParties(page);
  await page.goto(code ? `${FOLDER_SYNC}#${code}` : FOLDER_SYNC);
  await expect(page.locator('#folder-choose')).toBeVisible();
  await expect(page.locator('#boot-warning'), 'the page never finished starting').toHaveCount(0, { timeout: 45_000 });
}

/** Write files into this device's folder, as another program on it would. */
export async function put(page: Page, files: Files): Promise<void> {
  // Two devices' files are told apart by date, in whole milliseconds.
  await page.waitForTimeout(30);
  for (const [path, content] of Object.entries(files)) {
    await page.evaluate(async ({ path, base64 }) => {
      const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
      const names = path.split('/');
      let folder = await (await navigator.storage.getDirectory()).getDirectoryHandle((window as any).__syncQA.folder, { create: true });
      for (const name of names.slice(0, -1)) folder = await folder.getDirectoryHandle(name, { create: true });
      const stream = await (await folder.getFileHandle(names.at(-1)!, { create: true })).createWritable();
      await stream.write(bytes);
      await stream.close();
    }, { path, base64: contentBytes(content).toString('base64') });
  }
}

/** Everything in this device's folder: each file's size and SHA-256, and any folder left empty. */
export async function tree(page: Page): Promise<Record<string, string>> {
  const found = await page.evaluate(async () => {
    const out: [string, string][] = [];
    const walk = async (folder: any, parent: string) => {
      let count = 0;
      for await (const child of folder.values()) {
        count += 1;
        const path = parent + child.name;
        if (child.kind === 'directory') { await walk(child, `${path}/`); continue; }
        const file = await child.getFile();
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()));
        out.push([path, `${file.size} ${[...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`]);
      }
      if (!count && parent) out.push([parent, 'an empty folder']);
    };
    await walk(await (await navigator.storage.getDirectory()).getDirectoryHandle((window as any).__syncQA.folder, { create: true }), '');
    return out;
  });
  return Object.fromEntries(found.sort(([a], [b]) => (a < b ? -1 : 1)));
}

export async function chooseFolder(page: Page, files: number): Promise<void> {
  await page.locator('#folder-choose').click();
  await says(page, '#folder-status', 'folder.ready', { count: await counted(page, files) });
}

/** One of the page's own sentences, whatever language or wording it is in. */
async function sentence(page: Page, key: string): Promise<string> {
  return ((await page.locator(`#phrases [data-phrase="${key}"]`).textContent()) ?? '').replace(/\s+/g, ' ').trim();
}

const counted = async (page: Page, files: number) => (
  files === 1 ? sentence(page, 'count.file') : (await sentence(page, 'count.files')).replace('{n}', String(files))
);

/** Expect a place on the page to say a sentence, with these values and anything for the rest. */
export async function says(
  page: Page, selector: string, key: string, values: Record<string, string | number> = {}, timeout = 20_000,
): Promise<void> {
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const parts = (await sentence(page, key)).split(/(\{\w+\})/).map((part) => {
    const name = part.match(/^\{(\w+)\}$/)?.[1];
    if (!name) return escape(part);
    return name in values ? escape(String(values[name])) : '.+?';
  });
  await expect(page.locator(selector)).toHaveText(new RegExp(`^\\s*${parts.join('')}\\s*$`), { timeout });
}

export async function startSync(host: Page): Promise<string> {
  await host.locator('#host-start').click();
  await expect(host.locator('#share-link')).toHaveValue(/#sync-[a-z2-7]{16}$/, { timeout: 25_000 });
  return new URL(await host.locator('#share-link').inputValue()).hash.slice(1);
}

export async function requestSync(guest: Page, code: string, note: string): Promise<void> {
  await guest.locator('#guest-code').fill(code);
  await guest.locator('#guest-note').fill(note);
  await guest.locator('#guest-connect').click();
}

export const requestFrom = (host: Page, note: string) => host.locator('#guest-requests li').filter({ hasText: note });

export async function answer(host: Page, note: string, decision: 'approve' | 'deny'): Promise<void> {
  const button = requestFrom(host, note).locator(`[data-action="host.${decision}"]`);
  await expect(button).toBeVisible({ timeout: 25_000 });
  await reviewPairingRequestLater(host);
  await button.click();
}

/** The comparison has finished and is on the page. */
export async function compared(...pages: Page[]): Promise<void> {
  for (const page of pages) {
    await expect(page.locator('#sync-panel')).toBeVisible({ timeout: 25_000 });
    await expect(page.locator('#sync-compare')).toBeEnabled({ timeout: 25_000 });
    await expect(page.locator('#sync-summary')).not.toBeEmpty({ timeout: 25_000 });
  }
}

export type Row = { kind: string; action: string | null; choices: string[] };

/** The list of differences, by path. `action` is null where the page offers no choice. */
export function rows(page: Page): Promise<Record<string, Row>> {
  return page.locator('#sync-rows').evaluate((body) => Object.fromEntries(Array.from(body.querySelectorAll('tr'), (line) => {
    const select = line.querySelector('select');
    return [line.querySelector('code')!.textContent!, {
      kind: (line.querySelector('[data-kind]') as HTMLElement).dataset.kind!,
      action: select?.value ?? null,
      choices: select ? Array.from(select.options, (option) => option.value) : [],
    }];
  })));
}

export const decide = (page: Page, path: string, action: string) => (
  page.locator(`#sync-rows select[data-key="${path}"]`).selectOption(action)
);

/** What this page has sent the other one so far. */
export function sent(page: Page): Promise<{ types: string[]; text: string; lanes: number; fileBytes: number }> {
  return page.evaluate(() => {
    const state = (window as any).__syncQA;
    return { types: state.sent.map((frame: any) => frame.type), text: state.sent.map((frame: any) => frame.text).join('\n'),
      lanes: state.lanes.length, fileBytes: state.fileBytes };
  });
}
