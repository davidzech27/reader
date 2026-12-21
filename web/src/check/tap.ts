import type { CheckField, PendingCheck } from '../../../shared/contracts.ts';

/** Where in the tab (its own pixels) a tap on the picture landed. */
export function tapPoint(check: Pick<PendingCheck, 'width' | 'height'>, box: { left: number; top: number; width: number; height: number }, clientX: number, clientY: number): { x: number; y: number } {
  const clamp = (v: number, max: number) => Math.min(max, Math.max(0, Math.round(v)));
  return {
    x: clamp(((clientX - box.left) / (box.width || 1)) * check.width, check.width),
    y: clamp(((clientY - box.top) / (box.height || 1)) * check.height, check.height),
  };
}

/** Whether a point in the tab is on one of its text fields (with a finger's margin). */
export function onField(fields: CheckField[], p: { x: number; y: number }, margin = 6): boolean {
  return fields.some((f) => p.x >= f.x - margin && p.x <= f.x + f.width + margin && p.y >= f.y - margin && p.y <= f.y + f.height + margin);
}
