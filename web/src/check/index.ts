/**
 * Bot checks. A site may answer the reader's browser with an "are you human" page; only a person passes those.
 * While an article is loading this asks the server whether a check is waiting, and if one is, shows the checked
 * tab here: pictures of it, a few a second, with the pointer and typing sent back to it. When the check is passed the
 * server carries on loading the article and this goes away.
 */
import './check.css';
import { DEFAULT_THEME, type CheckInput, type PendingCheck } from '../../../shared/contracts.ts';
import { deriveTheme } from '../view/theme.ts';
import { h } from '../view/render.ts';
import { tapPoint } from './tap.ts';

const ASK_EVERY_MS = 1000;
const PICTURE_EVERY_MS = 200;

/** Watch for checks until the returned function is called (when the article has loaded, or failed). */
export function watchChecks(mount: HTMLElement, article: string): () => void {
  const same = (a: string, b: string) => { try { return new URL(a).href === new URL(b).href; } catch { return a === b; } };
  let stopped = false;
  let showing: { check: PendingCheck; root: HTMLElement; stop(): void } | null = null;
  let timer = 0;

  const send = (id: string, input: CheckInput) =>
    fetch(`/api/checks/${id}/input`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) }).catch(() => null);

  function show(check: PendingCheck): NonNullable<typeof showing> {
    const root = h('div', { class: 'rd-check', role: 'dialog', 'aria-modal': 'true', 'aria-label': `${check.host} is checking for a person` });
    const tokens = deriveTheme(DEFAULT_THEME);
    for (const k in tokens.vars) root.style.setProperty(k, tokens.vars[k]);
    const tab = h('img', { class: 'rd-check-tab', alt: `The check from ${check.host}. Tap it as you would the page itself.`, width: String(check.width), height: String(check.height), draggable: 'false' }) as HTMLImageElement;
    tab.style.maxWidth = `${check.width}px`;
    const type = h('input', {
      class: 'rd-check-type', type: 'text', autocomplete: 'off', autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false',
      placeholder: 'If it asks you to type, type here', 'aria-label': 'Type into the check',
    }) as HTMLInputElement;
    type.style.maxWidth = `${check.width}px`;
    root.append(
      h('h2', { class: 'rd-check-title' }, `${check.host} wants to know you’re a person`),
      h('p', { class: 'rd-check-note' }, 'This is the page as the site sent it. Tap it here to pass its check, and the article will load.'),
      tab, type,
    );
    mount.appendChild(root);

    // One picture after another, never two requests at once.
    let live = true, next = 0, last = '';
    const picture = async () => {
      if (!live) return;
      try {
        const r = await fetch(`/api/checks/${check.id}/picture`, { cache: 'no-store' });
        if (live && r.ok) {
          const url = URL.createObjectURL(await r.blob());
          tab.src = url;
          if (last) URL.revokeObjectURL(last);
          last = url;
        }
      } catch { /* the next one may arrive */ }
      if (live) next = window.setTimeout(picture, PICTURE_EVERY_MS);
    };
    void picture();

    // The pointer is the person's own, relayed as it happens: every movement, each press and release, in order.
    // Movements that pile up while one is on its way are folded into the latest position.
    let chain: Promise<unknown> = Promise.resolve();
    let moving: { x: number; y: number } | null = null;
    const at = (e: PointerEvent) => tapPoint(check, tab.getBoundingClientRect(), e.clientX, e.clientY);
    const queue = (input: CheckInput) => { chain = chain.then(() => send(check.id, input)); };
    const move = (e: PointerEvent) => {
      const p = at(e);
      if (moving) { moving.x = p.x; moving.y = p.y; return; }
      const m = (moving = p);
      chain = chain.then(() => { moving = null; return send(check.id, { type: 'move', ...m }); });
    };
    tab.addEventListener('pointermove', move);
    tab.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      tab.setPointerCapture(e.pointerId); // a drag that leaves the picture is still this drag
      queue({ type: 'down', ...at(e) });
    });
    const lift = (e: PointerEvent) => { if (tab.hasPointerCapture(e.pointerId)) queue({ type: 'up', ...at(e) }); };
    tab.addEventListener('pointerup', lift);
    tab.addEventListener('pointercancel', lift);
    // What is typed goes straight to the tab; the field itself stays empty.
    type.addEventListener('input', () => {
      const text = type.value;
      type.value = '';
      if (text) void send(check.id, { type: 'text', text });
    });
    type.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== 'Backspace' && e.key !== 'Tab') return;
      e.preventDefault();
      void send(check.id, { type: 'key', key: e.key });
    });

    return {
      check, root,
      stop() { live = false; clearTimeout(next); if (last) URL.revokeObjectURL(last); root.remove(); },
    };
  }

  const ask = async () => {
    if (stopped) return;
    let checks: PendingCheck[] = [];
    try {
      const r = await fetch('/api/checks', { cache: 'no-store' });
      // Only checks that stand in front of this article: another page loading elsewhere may have one of its own.
      if (r.ok) checks = (((await r.json()) as { checks: PendingCheck[] }).checks ?? []).filter((c) => !c.article || same(c.article, article));
    } catch { /* asked again in a moment */ }
    if (stopped) return;
    // The one being shown stays while it is still waiting; otherwise the first that is.
    if (showing && !checks.some((c) => c.id === showing!.check.id)) { showing.stop(); showing = null; }
    if (!showing && checks[0]) showing = show(checks[0]);
    timer = window.setTimeout(ask, ASK_EVERY_MS);
  };
  timer = window.setTimeout(ask, ASK_EVERY_MS);

  return () => {
    stopped = true;
    clearTimeout(timer);
    showing?.stop();
    showing = null;
  };
}
