import type { WebContents } from 'electron';

/** Keep Chromium's same-origin zoom policy from coupling separate pop-out windows. */
export function isolatePopoutZoom(contents: Pick<WebContents, 'setZoomMode'>): void {
  contents.setZoomMode('isolated');
}
