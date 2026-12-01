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

export function renderEntry(mount: HTMLElement, opts: EntryOptions): EntryView {
  const tokens = deriveTheme(DEFAULT_THEME);
  const root = h('div', { class: 'rd-entry' });
  for (const k in tokens.vars) root.style.setProperty(k, tokens.vars[k]);
  root.style.setProperty('--rd-danger', '#a8321f');

  // Deliberately nothing but a header and a text box. Enter submits.
  const input = h('input', {
    class: 'rd-entry-input', type: 'text', inputmode: 'url', name: 'url', autocomplete: 'url',
    autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false', enterkeyhint: 'go',
    placeholder: 'Paste a link', 'aria-label': 'Article address', 'aria-describedby': 'rd-entry-status',
  });
  if (opts.initialUrl) input.value = opts.initialUrl;
  const status = h('p', { class: 'rd-entry-status', id: 'rd-entry-status', role: 'status', 'aria-live': 'polite' });
  const form = h('form', { class: 'rd-entry-form', novalidate: '' }, input, status);
  root.appendChild(h('div', { class: 'rd-entry-inner' }, h('h1', { class: 'rd-entry-title' }, 'Reader'), form));
  mount.appendChild(root);

  let loading = false;
  function setLoading(on: boolean, url?: string): void {
    loading = on;
    root.classList.toggle('is-loading', on);
    input.readOnly = on;
    if (on) {
      root.classList.remove('is-error');
      status.textContent = `Fetching ${hostOf(url ?? input.value) || 'the page'}…`;
    } else if (!root.classList.contains('is-error')) status.textContent = '';
  }
  function setError(message: string | null): void {
    if (message == null) { root.classList.remove('is-error'); if (!loading) status.textContent = ''; return; }
    setLoading(false);
    root.classList.add('is-error');
    status.textContent = message;
    input.focus({ preventScroll: true });
    input.select?.();
  }
  function submit(): void {
    if (loading) return;
    const url = normalizeUrl(input.value);
    if (!url) { setError(input.value.trim() ? 'That doesn’t look like a web address.' : 'Paste the address of an article.'); return; }
    input.value = url;
    root.classList.remove('is-error');
    input.blur();
    setLoading(true, url);
    opts.onSubmit(url);
  }
  form.addEventListener('submit', (e) => { e.preventDefault(); submit(); });
  input.addEventListener('input', () => { if (root.classList.contains('is-error')) setError(null); });
  if (opts.autofocus) input.focus({ preventScroll: true });

  return { setLoading, setError, destroy() { root.remove(); } };
}
