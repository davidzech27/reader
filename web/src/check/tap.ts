import type { PendingCheck } from '../../../shared/contracts.ts';

/** Where in the tab (its own pixels) a tap on the picture landed. */
export function tapPoint(check: Pick<PendingCheck, 'width' | 'height'>, box: { left: number; top: number; width: number; height: number }, clientX: number, clientY: number): { x: number; y: number } {
  const clamp = (v: number, max: number) => Math.min(max, Math.max(0, Math.round(v)));
  return {
    x: clamp(((clientX - box.left) / (box.width || 1)) * check.width, check.width),
    y: clamp(((clientY - box.top) / (box.height || 1)) * check.height, check.height),
  };
}
