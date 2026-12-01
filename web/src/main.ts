/**
 * Integration: entry screen -> /api/extract -> view + player + gestures.
 * The article URL lives in ?url= so reload and the back button work; ?voice=provider:voiceId[:model] picks the voice; ?scrub=N sets the scrub gain.
 */
import { tokenize, type ApiError, type ReaderDocument, type VoiceRef } from '../../shared/contracts.ts';
import { renderEntry, renderReader, TOGGLE_EVENT } from './view/index.ts';
import { createPlayer } from './player/index.ts';
import { attachGesturesWith } from './gestures/index.ts';

const DEFAULT_VOICE: VoiceRef = { provider: 'cartesia', voiceId: '25d7abcb-4d6d-4aca-adce-8a1c85620c8b', model: 'sonic-3' }; // Jessica — the user's pick from the blind ranker
const RATE_KEY = 'reader.rate';

const mount = document.getElementById('app')!;
const params = new URLSearchParams(location.search);

function voiceFromParams(): VoiceRef {
  const [provider, voiceId, model] = (params.get('voice') || '').split(':');
  if ((provider === 'elevenlabs' || provider === 'cartesia' || provider === 'mock') && voiceId) return { provider, voiceId, model: model || undefined };
  return DEFAULT_VOICE;
}
function savedRate(): number | undefined {
  try { const r = Number(localStorage.getItem(RATE_KEY)); return r > 0 ? r : undefined; } catch { return undefined; }
}

async function extract(url: string): Promise<ReaderDocument> {
  const r = await fetch('/api/extract?url=' + encodeURIComponent(url));
  const j = await r.json().catch(() => null);
  if (!r.ok || !j || 'error' in j) throw new Error((j as ApiError | null)?.error?.message || `Could not load that page (${r.status}).`);
  return j as ReaderDocument;
}

function open(doc: ReaderDocument) {
  const words = tokenize(doc);
  document.title = doc.title ? `${doc.title} · Reader` : 'Reader';
  const view = renderReader(doc, words, mount);
  const player = createPlayer(doc, words, { voice: voiceFromParams(), initialRate: savedRate() });
  let lastRate = player.getState().rate;
  view.setPlayerState(player.getState());
  player.subscribe((s) => {
    view.setPlayerState(s);
    view.setCurrentWord(s.status === 'idle' ? null : s.wordIndex);
    if (s.rate !== lastRate) { lastRate = s.rate; try { localStorage.setItem(RATE_KEY, String(s.rate)); } catch { /* optional */ } }
  });
  // ?scrub=N tunes how many screens a full-screen drag scrolls while holding (default 4).
  const scrub = Number(params.get('scrub'));
  attachGesturesWith({ view, player }, scrub > 0 ? { scrub: { viewportsPerScreen: scrub } } : {});
  mount.addEventListener(TOGGLE_EVENT, () => {
    const st = player.getState().status;
    if (st === 'playing' || st === 'loading') player.pause(); else player.play();
  });
  (window as any).__reader = { doc, words, view, player }; // for debugging and automated checks
}

const url = params.get('url');
const entry = renderEntry(mount, {
  initialUrl: url || undefined,
  autofocus: !url,
  onSubmit: (u) => { const p = new URLSearchParams(location.search); p.set('url', u); location.assign('?' + p.toString()); },
});
if (url) {
  entry.setLoading(true, url);
  extract(url).then((doc) => { entry.destroy(); open(doc); }, (e) => { entry.setLoading(false); entry.setError((e as Error).message); });
}
