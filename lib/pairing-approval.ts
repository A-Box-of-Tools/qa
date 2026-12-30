import fs from 'node:fs';
import path from 'node:path';
import { expect, type Page } from '@playwright/test';
import { ETOOLBOX_DIR } from './site';

// The source revision, rather than a missing deployed element, selects the
// contract so a regression cannot silently become a compatibility fallback.
export const unifiedPairingJoin = fs.existsSync(path.join(ETOOLBOX_DIR, 'shared/js/peer-approval-ui.js'));
export const sessionApproval = fs.existsSync(path.join(ETOOLBOX_DIR, 'shared/js/peer-admission.js'));
// Every paired tool asks who can join with the same three choices from one
// partial. Before that, the four tools these specs drive had a checkbox each,
// named here.
export const admissionChoice = fs.existsSync(path.join(ETOOLBOX_DIR, 'templates/partials/paired-admission.html'));
const APPROVAL_BOX = {
  'share-text': '#private', 'remote-camera': '#camera-require-approval',
  'walkie-talkie': '#wt-require-approval', 'voice-oncall': '#vi-require-approval',
} as const;
type ApprovalTool = keyof typeof APPROVAL_BOX;

/** The control that is checked while the host is asked about each device. */
export function askControl(page: Page, tool: ApprovalTool) {
  return page.locator(admissionChoice ? 'input[name="admission"][value="ask"]' : APPROVAL_BOX[tool]);
}

/** Ask about each device, or let everyone in. */
export async function setApproval(page: Page, tool: ApprovalTool, required: boolean) {
  if (admissionChoice) await page.locator(`input[name="admission"][value="${required ? 'ask' : 'all'}"]`).check();
  else await page.locator(APPROVAL_BOX[tool]).setChecked(required);
}

export const voiceApproval = (tool: 'walkie-talkie' | 'voice-oncall') => {
  if (admissionChoice) return true;
  const body = path.join(ETOOLBOX_DIR, 'tools', tool, 'body.html');
  return fs.existsSync(body) && fs.readFileSync(body, 'utf8').includes(tool === 'walkie-talkie'
    ? 'id="wt-require-approval"' : 'id="vi-require-approval"');
};

export async function setVoiceApproval(page: Page, tool: 'walkie-talkie' | 'voice-oncall', required: boolean) {
  if (!voiceApproval(tool)) return;
  await setApproval(page, tool, required);
}

export async function reviewPairingRequestLater(host: Page) {
  if (!unifiedPairingJoin) return;
  const dialog = host.locator('#pairing-request-dialog');
  if (await dialog.isVisible()) {
    await dialog.locator('[data-approval-later]').click();
    await expect(dialog).toBeHidden();
  }
}

export function listedConnection(page: Page, codeOrName: string) {
  return unifiedPairingJoin
    ? page.locator('#discovery-list .paired-nearby-row').filter({ hasText: codeOrName }).getByRole('button')
    : page.locator('#discovery-list button').filter({ hasText: codeOrName });
}

/** Exercise the actual pending list after dismissing its popup, at the test viewport. */
export async function expectRequestsNearHostControls(host: Page, control: string) {
  if (!sessionApproval) return;
  const requests = host.locator('[data-pairing-requests]');
  await expect(requests).toBeVisible();
  await host.locator(control).scrollIntoViewIfNeeded();
  const bounds = await requests.evaluate((element, selector) => {
    const control = document.querySelector(selector)!.getBoundingClientRect();
    const request = element.getBoundingClientRect();
    const gap = Math.max(request.top - control.bottom, control.top - request.bottom, 0);
    return {
      left: request.left, right: request.right, width: request.width,
      gap, viewportWidth: document.documentElement.clientWidth, viewportHeight: innerHeight,
    };
  }, control);
  expect(bounds.width > 0 && bounds.left >= -1 && bounds.right <= bounds.viewportWidth + 1
    && bounds.gap < bounds.viewportHeight / 2,
  `Pending requests stay beside ${control} without horizontal overflow: ${JSON.stringify(bounds)}`).toBe(true);
}
