/**
 * Bot checks. A site may answer the reader's browser with an "are you human" page; only a person passes those.
 * While an article is loading this asks the server whether a check is waiting, and if one is, shows the checked
 * tab here: pictures of it, a few a second, with the pointer and typing sent back to it. When the check is passed the
 * server carries on loading the article and this goes away.
 */
import './check.css';
import { DEFAULT_THEME, type CheckField, type CheckInput, type PendingCheck } from '../../../shared/contracts.ts';
import { deriveTheme } from '../view/theme.ts';
import { h } from '../view/render.ts';
import { onField, tapPoint } from './tap.ts';

const ASK_EVERY_MS = 1000;
/** Keys sent as keys; every other key that types a character is sent as that character. */
const KEYS = new Set(['Enter', 'Backspace', 'Tab', 'Escape', 'Delete', 'Home', 'End', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']);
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
    // A phone shows its keyboard only for a field of this page: this one is out of sight. Tapping a field in the
    // picture puts the cursor in it (below), so the keyboard comes up as it would on the page itself; the button is
    // for a field the server did not find.
    const field = h('input', { class: 'rd-check-field', type: 'text', autocomplete: 'off', autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false', 'aria-label': 'Type into the check' }) as HTMLInputElement;
    const keyboard = h('button', { class: 'rd-check-keyboard', type: 'button' }, 'Keyboard');
    keyboard.addEventListener('click', () => field.focus({ preventScroll: true }));
    root.append(
      h('h2', { class: 'rd-check-title' }, `${check.host} wants to know you’re a person`),
      h('p', { class: 'rd-check-note' }, 'This is the page as the site sent it. Use it here as you would the page itself, typing included, and the article will load.'),
      tab, keyboard, field,
    );
    mount.appendChild(root);

    // One picture after another, never two requests at once.
    let live = true, next = 0, last = '';
    let fields: CheckField[] = [];
    const picture = async () => {
      if (!live) return;
      try {
        const r = await fetch(`/api/checks/${check.id}/picture`, { cache: 'no-store' });
        if (live && r.ok) {
          try { fields = JSON.parse(r.headers.get('x-reader-fields') ?? '[]'); } catch { fields = []; }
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
    const lift = (e: PointerEvent) => {
      if (!tab.hasPointerCapture(e.pointerId)) return;
      const p = at(e);
      queue({ type: 'up', ...p });
      // A finger lifted on a text field: the keyboard opens (a phone allows that only here, while the touch is being
      // handled). Lifted anywhere else, it closes.
      if (e.type === 'pointerup' && e.pointerType !== 'mouse') {
        if (onField(fields, p)) field.focus({ preventScroll: true });
        else field.blur();
      }
    };
    tab.addEventListener('pointerup', lift);
    tab.addEventListener('pointercancel', lift);
    // Typing goes to the tab wherever the cursor is in it, as on the page itself: no field to type into here.
    // (Shortcuts, with Ctrl or Cmd held, stay this browser's own.)
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
      if (KEYS.has(e.key)) queue({ type: 'key', key: e.key });
      else if (e.key.length === 1) queue({ type: 'text', text: e.key });
      else return; // a phone's keyboard reports no key: what it typed arrives through the field below
      e.preventDefault();
    };
    const onPaste = (e: ClipboardEvent) => {
      const text = e.clipboardData?.getData('text') ?? '';
      if (text) { e.preventDefault(); queue({ type: 'text', text }); }
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('paste', onPaste);
    field.addEventListener('beforeinput', (e) => { if (e.inputType === 'deleteContentBackward') { e.preventDefault(); queue({ type: 'key', key: 'Backspace' }); } });
    field.addEventListener('input', () => {
      const text = field.value;
      field.value = '';
      if (text) queue({ type: 'text', text });
    });

    return {
      check, root,
      stop() { live = false; clearTimeout(next); document.removeEventListener('keydown', onKey); document.removeEventListener('paste', onPaste); if (last) URL.revokeObjectURL(last); root.remove(); },
    };
  }

  const ask = async () => {
    if (stopped) return;
    let checks: PendingCheck[] = [];
    try {
      const r = await fetch('/api/checks', { cache: 'no-store' });
      // Only checks that stand in front of this article: another page loading elsewhere may have one of its own.
      if (r.ok) checks = (((await r.json()) as { checks: PendingCheck[] }).checks ?? []).filter((c) => !c.article || same(c.article, article));
      // The site's own check before an archive's: passing it gets the page that was asked for.
      const host = (() => { try { return new URL(article).host; } catch { return ''; } })();
      checks.sort((a, b) => Number(b.host === host) - Number(a.host === host));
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
