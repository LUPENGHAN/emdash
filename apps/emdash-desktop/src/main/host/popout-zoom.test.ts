import { expect, it, vi } from 'vitest';
import { isolatePopoutZoom } from './popout-zoom';

it('isolates zoom changes to one pop-out web contents', () => {
  const setZoomMode = vi.fn();

  isolatePopoutZoom({ setZoomMode });

  expect(setZoomMode).toHaveBeenCalledOnce();
  expect(setZoomMode).toHaveBeenCalledWith('isolated');
});
