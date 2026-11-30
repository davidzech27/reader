import './entry.css';
import { DEFAULT_THEME } from '../../../shared/contracts.ts';
import { deriveTheme } from './theme.ts';
import { h, hostOf } from './render.ts';

export interface EntryExample { label: string; url: string; note?: string }

export interface EntryOptions {
  /** Called with a normalized absolute http(s) URL. */
  onSubmit(url: string): void;
  initialUrl?: string;
  /** Optional one-tap suggestions shown under the field. */
  examples?: EntryExample[];
  autofocus?: boolean;
}

export interface EntryView {
  /** Show / clear the fetching state. `url` (if given) is shown as "Fetching <host>…". */
  setLoading(loading: boolean, url?: string): void;
  /** Show an error under the field (clears loading), or clear it with null. */
  setError(message: string | null): void;
  destroy(): void;
}

/** "nytimes.com/x" → "https://nytimes.com/x"; null if it can't be an http(s) URL. */
export function normalizeUrl(input: string): string | null {
  let s = input.trim();
  if (!s) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = 'https://' + s.replace(/^\/+/, '');
  try {
    const u = new URL(s);
    if (!/^https?:$/.test(u.protocol)) return null;
    if (!u.hostname.includes('.') && u.hostname !== 'localhost') return null;
    return u.href;
  } catch { return null; }
}

const HEADLINE = [['Any', 'article,'], ['read', 'aloud,'], ['word', 'by', 'word.']];

export function renderEntry(mount: HTMLElement, opts: EntryOptions): EntryView {
  const tokens = deriveTheme(DEFAULT_THEME);
  const root = h('div', { class: 'rd-entry' });
  for (const k in tokens.vars) root.style.setProperty(k, tokens.vars[k]);
  root.style.setProperty('--rd-danger', '#a8321f');

  // Headline doubles as a demo of the thing: a marker walks the words.
  const title = h('h1', { class: 'rd-entry-title' });
  const mark = h('span', { class: 'rd-entry-mark', 'aria-hidden': 'true' });
  title.appendChild(mark);
  const spans: HTMLElement[] = [];
  for (const line of HEADLINE) {
    const l = h('span', { class: 'l' });
    line.forEach((word, i) => {
      const s = h('span', { class: 'w' }, word);
      spans.push(s);
      l.append(s, i < line.length - 1 ? ' ' : '');
    });
    title.appendChild(l);
  }

  const input = h('input', {
    class: 'rd-entry-input', type: 'text', inputmode: 'url', name: 'url', autocomplete: 'url',
    autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false', enterkeyhint: 'go',
    placeholder: 'Paste a link', 'aria-label': 'Article address', 'aria-describedby': 'rd-entry-status',
  });
  if (opts.initialUrl) input.value = opts.initialUrl;
  const go = h('button', { class: 'rd-entry-go', type: 'submit', 'aria-label': 'Open article' });
  go.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8h10M8.5 3.5 13 8l-4.5 4.5"/></svg>';
  const status = h('p', { class: 'rd-entry-status', id: 'rd-entry-status', role: 'status', 'aria-live': 'polite' });
  const form = h('form', { class: 'rd-entry-form', novalidate: '' }, h('div', { class: 'rd-entry-field' }, input, go), status);

  const exampleButtons: HTMLButtonElement[] = [];
  let examples: HTMLElement | null = null;
  if (opts.examples?.length) {
    examples = h('section', { class: 'rd-entry-examples' }, h('h2', null, 'Or start with'));
    for (const ex of opts.examples) {
      const b = h('button', { class: 'rd-entry-ex', type: 'button' },
        h('span', { class: 'rd-entry-ex-title' }, ex.label), h('span', { class: 'rd-entry-ex-note' }, ex.note ?? hostOf(ex.url)));
      b.addEventListener('click', () => { input.value = ex.url; submit(); });
      exampleButtons.push(b);
      examples.appendChild(b);
    }
  }

  const hints = h('ul', { class: 'rd-entry-hints' });
  for (const [k, v] of [['Tap', 'play or pause'], ['Hold', 'pause; drag to move through the piece'], ['Double-tap, hold', 'drag to change the speed']]) {
    hints.appendChild(h('li', null, h('b', null, k), h('span', null, v)));
  }

  root.appendChild(h('div', { class: 'rd-entry-inner' },
    h('div', { class: 'rd-entry-brand' }, h('i'), 'Reader'),
    h('div', { class: 'rd-entry-hero' }, title,
      h('p', { class: 'rd-entry-lede' }, 'Paste a link. The page keeps its own type and colours, loses everything else, and each word lights up as it is spoken.')),
    form, examples, hints));
  mount.appendChild(root);

  /* ── headline marker ── */
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  let step = -1;
  let timer = 0;
  function place(i: number): void {
    const s = spans[i];
    if (!s) return;
    const padX = s.offsetHeight * 0.1;
    mark.style.transform = `translate(${(s.offsetLeft - padX).toFixed(1)}px, ${(s.offsetTop + s.offsetHeight * 0.06).toFixed(1)}px)`;
    mark.style.width = `${(s.offsetWidth + padX * 2).toFixed(1)}px`;
    mark.style.height = `${(s.offsetHeight * 0.92).toFixed(1)}px`;
    mark.style.opacity = '1';
    spans.forEach((el, j) => el.classList.toggle('is-read', j < i));
  }
  function tick(): void {
    step = (step + 1) % (spans.length + 3); // a breath at the end before starting over
    if (step < spans.length) place(step);
    timer = window.setTimeout(tick, step < spans.length ? 300 + spans[step].textContent!.length * 42 : 520);
  }
  function startHeadline(): void {
    clearTimeout(timer);
    if (reduced.matches) { title.classList.remove('is-live'); place(spans.length - 2); return; }
    title.classList.add('is-live');
    step = -1;
    tick();
  }
  const onResize = () => { if (step >= 0 && step < spans.length) place(step); else if (reduced.matches) place(spans.length - 2); };
  window.addEventListener('resize', onResize);
  reduced.addEventListener?.('change', startHeadline);
  void (document.fonts?.ready ?? Promise.resolve()).then(() => { if (root.isConnected) startHeadline(); });

  /* ── form ── */
  let loading = false;
  function setStatus(html: Node | string | null): void {
    status.replaceChildren();
    if (html) status.append(html);
  }
  function setLoading(on: boolean, url?: string): void {
    loading = on;
    root.classList.toggle('is-loading', on);
    input.readOnly = on;
    go.disabled = on;
    for (const b of exampleButtons) b.disabled = on;
    if (on) {
      root.classList.remove('is-error');
      const host = hostOf(url ?? input.value);
      const frag = document.createDocumentFragment();
      frag.append('Fetching ', h('b', null, host || 'the page'), '… pulling out the article, its type and its colours.');
      setStatus(frag);
    } else if (!root.classList.contains('is-error')) setStatus(null);
  }
  function setError(message: string | null): void {
    if (message == null) { root.classList.remove('is-error'); if (!loading) setStatus(null); return; }
    setLoading(false);
    root.classList.add('is-error');
    setStatus(message);
    input.focus({ preventScroll: true });
    input.select?.();
  }
  function submit(): void {
    if (loading) return;
    const url = normalizeUrl(input.value);
    if (!url) { setError(input.value.trim() ? 'That doesn’t look like a web address. Try something like example.com/article.' : 'Paste the address of an article to begin.'); return; }
    input.value = url;
    root.classList.remove('is-error');
    input.blur();
    setLoading(true, url);
    opts.onSubmit(url);
  }
  form.addEventListener('submit', (e) => { e.preventDefault(); submit(); });
  input.addEventListener('input', () => { if (root.classList.contains('is-error')) setError(null); });
  if (opts.autofocus) input.focus({ preventScroll: true });

  return {
    setLoading,
    setError,
    destroy() {
      clearTimeout(timer);
      window.removeEventListener('resize', onResize);
      reduced.removeEventListener?.('change', startHeadline);
      root.remove();
    },
  };
}
