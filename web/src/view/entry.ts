import './entry.css';
import { DEFAULT_THEME } from '../../../shared/contracts.ts';
import { deriveTheme } from './theme.ts';
import { h, hostOf } from './render.ts';
import { normalizeUrl } from '../link.ts';

export { normalizeUrl };

export interface EntryExample { label: string; url: string; note?: string }

export interface EntryOptions {
  /** Called with a normalized absolute http(s) URL. */
  onSubmit(url: string): void;
  /** Forget an article in the history list (its place and its saved copy). Resolves to whether it went. */
  onRemove?(url: string): Promise<boolean>;
  initialUrl?: string;
  /** Optional one-tap suggestions shown under the field. */
  examples?: EntryExample[];
  autofocus?: boolean;
}

/** One previously read article, newest first. */
export interface EntryHistoryItem { url: string; /** Where the row links to. */ href: string; title: string; wordCount: number; wordIndex: number; finished: boolean; lastReadAt: string }

export interface EntryView {
  /** Show what was read before, under the field (an empty list shows nothing). */
  setHistory(items: EntryHistoryItem[]): void;
  /** Show / clear the fetching state. `url` (if given) is shown as "Fetching <host>…". */
  setLoading(loading: boolean, url?: string): void;
  /** Show an error under the field (clears loading), or clear it with null. */
  setError(message: string | null): void;
  destroy(): void;
}

/** "just now", "5 min ago", "3 h ago", "yesterday", "4 days ago", then a date. */
function ago(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const min = Math.round((now - t) / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  if (min < 24 * 60) return `${Math.round(min / 60)} h ago`;
  const days = Math.round(min / (24 * 60));
  if (days === 1) return 'yesterday';
  if (days < 14) return `${days} days ago`;
  return new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: new Date(t).getFullYear() === new Date(now).getFullYear() ? undefined : 'numeric' });
}

export function renderEntry(mount: HTMLElement, opts: EntryOptions): EntryView {
  const tokens = deriveTheme(DEFAULT_THEME);
  const root = h('div', { class: 'rd-entry' });
  for (const k in tokens.vars) root.style.setProperty(k, tokens.vars[k]);
  root.style.setProperty('--rd-danger', '#a8321f');

  // Deliberately little: a header, a text box (Enter submits), and what was read before.
  const input = h('input', {
    class: 'rd-entry-input', type: 'text', inputmode: 'url', name: 'url', autocomplete: 'url',
    autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false', enterkeyhint: 'go',
    placeholder: 'Paste a link', 'aria-label': 'Article address', 'aria-describedby': 'rd-entry-status',
  });
  if (opts.initialUrl) input.value = opts.initialUrl;
  const status = h('p', { class: 'rd-entry-status', id: 'rd-entry-status', role: 'status', 'aria-live': 'polite' });
  const form = h('form', { class: 'rd-entry-form', novalidate: '' }, input, status);
  const list = h('ul', { class: 'rd-entry-history', 'aria-label': 'Reading history' });
  root.appendChild(h('div', { class: 'rd-entry-inner' }, h('h1', { class: 'rd-entry-title' }, 'Reader'), form, list));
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
  function setHistory(items: EntryHistoryItem[]): void {
    list.replaceChildren(...items.map((it) => {
      const pct = it.wordCount > 0 ? Math.min(100, Math.round((it.wordIndex / it.wordCount) * 100)) : 0;
      const progress = it.finished ? 'Finished' : pct > 0 ? `${pct}%` : 'Not started';
      const bar = h('span', { class: 'rd-entry-bar', 'aria-hidden': 'true' }, h('i'));
      (bar.firstElementChild as HTMLElement).style.width = `${it.finished ? 100 : pct}%`;
      const li = h('li', null, h('a', { class: 'rd-entry-item', href: it.href },
        h('span', { class: 'rd-entry-item-title' }, it.title || hostOf(it.url) || it.url),
        h('span', { class: 'rd-entry-item-meta' }, [hostOf(it.url), progress, ago(it.lastReadAt)].filter(Boolean).join(' · ')),
        bar));
      if (opts.onRemove) {
        const x = h('button', { type: 'button', class: 'rd-entry-remove', 'aria-label': `Remove “${it.title || it.url}” from the list`, title: 'Remove from the list' }, '×');
        x.addEventListener('click', () => {
          x.setAttribute('disabled', '');
          opts.onRemove!(it.url).then((ok) => { if (ok) li.remove(); else x.removeAttribute('disabled'); });
        });
        li.appendChild(x);
      }
      return li;
    }));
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

  return { setLoading, setError, setHistory, destroy() { root.remove(); } };
}
