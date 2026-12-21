/**
 * Reader — shared contracts. Single source of truth between tracks.
 * Change this file only via the lead (main session); propose changes, don't fork.
 *
 * Tracks and what they own:
 *   server/extract/**, server/index.ts      proxying + extraction   -> produces ReaderDocument
 *   web/src/view/**                          interface               -> implements RenderReader / ReaderView
 *   web/src/gestures/**                      interaction             -> implements AttachGestures
 *   web/src/player/**, server/speech/**      speech + playback       -> implements Player, /api/speech
 *   web/src/main.ts, web/index.html          integration (lead)
 */

/* ───────────────────────── 1. Document ───────────────────────── */

export type Mark = 'em' | 'strong' | 'code' | 'sup' | 'sub';

/** A run of text with uniform formatting. Whitespace is preserved as extracted; a "\n" in text is a line break (<br>). */
export interface Inline {
  text: string;
  marks?: Mark[];
  /** Absolute URL of the original link, if this run is linked. "#name" points at the block of this article whose `anchors` has that name. */
  href?: string;
}

/** Blocks that contain readable (spoken + highlighted) text. */
export interface TextBlock {
  id: string;
  kind: 'heading' | 'paragraph' | 'quote' | 'listItem';
  /** heading: 1–6. */
  level?: number;
  /** listItem: ordered list? plus 1-based position and nesting depth (0 = top). */
  ordered?: boolean;
  position?: number;
  depth?: number;
  inlines: Inline[];
}

export interface ImageBlock {
  id: string;
  kind: 'image';
  /** Already rewritten to go through /api/asset. */
  src: string;
  srcset?: string;
  alt: string;
  width?: number;
  height?: number;
  /** Rendered, not spoken (POC). */
  caption?: Inline[];
}

/** Video, audio, iframes (YouTube, tweets, codepens, charts…). Rendered inline, never spoken. */
export interface EmbedBlock {
  id: string;
  kind: 'embed';
  embedType: 'iframe' | 'video' | 'audio';
  /** iframe: original absolute URL (rendered sandboxed). video/audio: proxied or absolute URL. */
  src: string;
  poster?: string;
  title?: string;
  width?: number;
  height?: number;
}

export interface CodeBlock { id: string; kind: 'code'; text: string; language?: string }
/** Sanitized table HTML (table/thead/tbody/tr/th/td + inline formatting only, no scripts/styles). */
export interface TableBlock { id: string; kind: 'table'; html: string }
export interface RuleBlock { id: string; kind: 'rule' }

export type Block = (TextBlock | ImageBlock | EmbedBlock | CodeBlock | TableBlock | RuleBlock) & {
  /** Names the page's own links reach this block by (footnotes: "#f1n"). */
  anchors?: string[];
};

export function isTextBlock(b: Block): b is TextBlock {
  return b.kind === 'heading' || b.kind === 'paragraph' || b.kind === 'quote' || b.kind === 'listItem';
}

/* ───────────────────────── 2. Theme (copied from the source site) ───────────────────────── */

export interface FontSpec {
  /** Full CSS font-family stack as computed on the source page, e.g. `"Tiempos Text", Georgia, serif`. */
  family: string;
  weight?: number;
  /** Unitless line-height ratio if determinable. */
  lineHeight?: number;
  /** CSS letter-spacing value, e.g. "-0.01em". */
  letterSpacing?: string;
}

/** A webfont the source page loads, with src rewritten through /api/asset so it is CORS-safe. */
export interface FontFaceSpec {
  family: string;
  src: string;
  format?: string;
  weight?: string;
  style?: string;
  unicodeRange?: string;
}

export interface Theme {
  colorScheme: 'light' | 'dark';
  /** All colors as CSS color strings (prefer hex / rgb()). */
  background: string;
  text: string;
  link: string;
  /** Brand/accent color if one is detectable (buttons, logo, theme-color meta). */
  accent?: string;
  bodyFont: FontSpec;
  headingFont?: FontSpec;
  fontFaces: FontFaceSpec[];
}

/** Used when extraction can't determine a theme, and as the base the site theme overrides. */
export const DEFAULT_THEME: Theme = {
  colorScheme: 'light',
  background: '#ffffff',
  text: '#1c1b19',
  link: '#1a56c4',
  bodyFont: { family: 'Georgia, "Iowan Old Style", "Times New Roman", serif', lineHeight: 1.6 },
  fontFaces: [],
};

export interface ReaderDocument {
  /** Which version of the extraction made this (a saved copy from an older one is made again). */
  extractor?: number;
  /** Final URL after redirects. */
  url: string;
  title: string;
  byline?: string;
  siteName?: string;
  /** ISO 8601. */
  publishedAt?: string;
  /** BCP-47, e.g. "en". */
  lang?: string;
  dir?: 'ltr' | 'rtl';
  theme: Theme;
  /**
   * Set when the live page was gone and this is an archived copy. `url` is still the original address;
   * links point at their original targets, images/fonts/media at the archived copies. The theme is the
   * original site's (or the default), never the archive's.
   */
  archived?: {
    source: 'wayback' | 'archive.today';
    /** When the copy was captured, ISO 8601. */
    capturedAt?: string;
    /** The archived page, for "view the copy" links. */
    snapshotUrl: string;
  };
  /** In reading order. The title is NOT repeated as a block. */
  blocks: Block[];
}

/* ───────────────────────── 3. HTTP API ───────────────────────── */

/** GET /api/extract?url=<encoded absolute url>  ->  200 ReaderDocument | 4xx/5xx ApiError */
/** GET /api/asset?url=<encoded absolute url>    ->  proxied bytes (images, fonts, media) with permissive CORS + caching.
 *  Optional &ref=<page origin> sets the upstream Referer (extraction adds it to the URLs it emits). */
export interface ApiError {
  error: {
    code: 'bad_url' | 'blocked_host' | 'fetch_failed' | 'timeout' | 'not_article' | 'upstream_error' | 'rate_limited' | 'internal';
    message: string;
  };
}

/**
 * Bot checks ("are you human"). A site may put one in front of a page; only a person passes it. While /api/extract
 * is waiting on one, the reader shows pictures of the checked browser tab and sends the person's pointer and typing.
 *
 * GET  /api/checks               ->  { checks: PendingCheck[] }   checks waiting for a person right now
 * GET  /api/checks/:id/picture   ->  image/jpeg, the tab as it looks now (404 once the check is over);
 *                                    header x-reader-fields: JSON CheckField[], where in the picture a person could type
 * POST /api/checks/:id/input     body: CheckInput  ->  204 (404 once the check is over)
 */
export interface PendingCheck {
  id: string;
  /** The site asking. */
  host: string;
  /** The article that was being loaded when it came up (the address /api/extract was given). */
  article?: string;
  /** Size of the pictures in CSS pixels, and the space a tap's x / y are in. */
  width: number;
  height: number;
}
/** A text field in the checked tab, in the picture's pixels. */
export interface CheckField { x: number; y: number; width: number; height: number }
export type CheckInput =
  | { type: 'tap'; x: number; y: number }
  /** The pointer as the person moves it: every movement, and each press and release (so drags work too). */
  | { type: 'move' | 'down' | 'up'; x: number; y: number }
  | { type: 'text'; text: string }
  /** A key that is not a character: Enter, Backspace, Tab, Escape, Delete, Home, End, or an arrow (ArrowLeft…). */
  | { type: 'key'; key: string };

export interface VoiceRef { provider: 'cartesia'; voiceId: string; model?: string }

/** POST /api/speech  body: SpeechRequest  ->  SpeechResult.  One request = one text block. */
export interface SpeechRequest { text: string; voice: VoiceRef; lang?: string }
export interface SpeechTiming {
  /** Char offsets [start, end) into SpeechRequest.text. */
  start: number;
  end: number;
  /** Times at rate 1.0. */
  startMs: number;
  endMs: number;
}
export interface SpeechResult {
  mime: string;
  audioBase64: string;
  durationMs: number;
  /** One entry per whitespace-delimited word of the request text, in order. */
  timings: SpeechTiming[];
}

/* ───────────────────────── 4. Words (canonical tokenization) ───────────────────────── */

/**
 * The speech text of a block: its inline texts concatenated, whitespace runs collapsed to a
 * single space, trimmed. Words are the whitespace-delimited tokens of this string.
 * Everyone (view, player, speech) MUST use tokenize() so word indices agree.
 */
export interface Word {
  /** Global index across the document; contiguous from 0. */
  index: number;
  blockId: string;
  blockIndex: number;
  /** Index among the words of its block. */
  indexInBlock: number;
  /** Char offsets [start, end) into blockSpeechText(block). */
  start: number;
  end: number;
  text: string;
}

export function blockSpeechText(block: TextBlock): string {
  return block.inlines.map((i) => i.text).join('').replace(/\s+/g, ' ').trim();
}

export function tokenize(doc: Pick<ReaderDocument, 'blocks'>): Word[] {
  const words: Word[] = [];
  doc.blocks.forEach((block, blockIndex) => {
    if (!isTextBlock(block)) return;
    const text = blockSpeechText(block);
    const re = /\S+/g;
    let m: RegExpExecArray | null;
    let indexInBlock = 0;
    while ((m = re.exec(text))) {
      words.push({
        index: words.length, blockId: block.id, blockIndex, indexInBlock: indexInBlock++,
        start: m.index, end: m.index + m[0].length, text: m[0],
      });
    }
  });
  return words;
}

/* ───────────────────────── 5. View (interface track) ───────────────────────── */

export type InteractionMode =
  | 'idle'        // normal playback / native scrolling
  | 'held'        // finger held still: playback paused
  | 'scrubbing'   // the article is following a drag along the outline
  | 'speed'       // hold-and-drag: adjusting rate
  | 'seeking';    // the lit word is being dragged to another word

/**
 * DOM contract of the rendered article (so gestures/player can rely on it without importing view code):
 *   - every word is wrapped in  <span class="w" data-w="{Word.index}">  (a word that crosses inline
 *     formatting may be several adjacent spans sharing the same data-w)
 *   - every block's element carries  data-block="{Block.id}"
 *   - the view owns ALL visuals: highlight styling, paused state, speed HUD, chrome.
 */
export interface ReaderView {
  /** The element that scrolls vertically (may be document.scrollingElement). */
  readonly scroller: HTMLElement;
  /** The article container inside the scroller. */
  readonly article: HTMLElement;
  /** Move the karaoke highlight. Auto-scrolls to keep the word comfortable ONLY while mode is 'idle'. null clears. */
  setCurrentWord(index: number | null): void;
  /** Word nearest to a viewport point (clientX/clientY), or null if no word is rendered nearby. */
  wordAtPoint(clientX: number, clientY: number): number | null;
  /** First word on the "reading line" (where the current word is kept during autoscroll). Used to resume after a scrub. */
  wordAtReadingLine(): number | null;
  /** Visual feedback hooks, driven by the gesture layer. */
  setInteractionMode(mode: InteractionMode): void;
  /** Show the speed HUD with this rate, or hide it with null. */
  setRatePreview(rate: number | null): void;
  /**
   * Show a second, lifted highlight on a word (the one being dragged to), with the word and its neighbours in a chip
   * above the finger at (x, y). null puts it away. The voice's own highlight is not touched.
   */
  holdWord?(index: number | null, x?: number, y?: number): void;
  /** Leave a non-idle mode WITHOUT going back to the voice's word: the page stays where the reader put it. */
  stay?(): void;
  /** Reflect playback status in chrome (play/pause affordance, loading, progress). */
  setPlayerState(state: PlayerState): void;
  destroy(): void;
}

export type RenderReader = (doc: ReaderDocument, words: Word[], mount: HTMLElement) => ReaderView;

/* ───────────────────────── 6. Player (speech track) ───────────────────────── */

export const RATE_MIN = 0.5;
export const RATE_MAX = 4;
export const RATE_DEFAULT = 1;

export interface PlayerState {
  status: 'idle' | 'loading' | 'playing' | 'paused' | 'ended' | 'error';
  /** Global index of the word being spoken (or about to be, when paused/loading). */
  wordIndex: number;
  wordCount: number;
  /** Playback rate, RATE_MIN..RATE_MAX. Pitch-preserving, changes apply instantly and gaplessly. */
  rate: number;
  error?: string;
}

export interface Player {
  getState(): PlayerState;
  /** Must be first called from a user gesture (audio unlock). */
  play(): void;
  pause(): void;
  /** Jump to a word; keeps the current playing/paused status. */
  seekToWord(index: number): void;
  /** Clamped to [RATE_MIN, RATE_MAX]. Safe to call on every pointermove. */
  setRate(rate: number): void;
  /** Fires on every state change, including each word advance. Returns unsubscribe. */
  subscribe(listener: (state: PlayerState) => void): () => void;
  destroy(): void;
}

/* ───────────────────────── 7. Gestures (interaction track) ───────────────────────── */

/**
 * Gesture semantics (v1):
 *   hold still (~250ms, <~10px drift)   -> mode 'speed'; playback is NOT interrupted. Native scrolling is untouched
 *                                          until the hold activates; a moving finger is a normal scroll.
 *   drag while held                     -> finger up is faster, down slower, in steps of 0.25; call
 *                                          player.setRate() live and view.setRatePreview(rate). If playback was
 *                                          paused it plays while dragging, so the change is heard.
 *   release                             -> keep the rate, setRatePreview(null); playback as before the hold.
 *   single tap                          -> toggle play/pause (links/embeds keep their own tap behaviour).
 *   sideways swipe                      -> onSwipe(1) when the finger went left, onSwipe(-1) when it went right.
 *                                          Not from the screen edges, nor inside anything that scrolls sideways.
 */
export interface GestureDeps {
  view: ReaderView;
  player: Pick<Player, 'getState' | 'play' | 'pause' | 'seekToWord' | 'setRate'>;
  onSwipe?: (dir: 1 | -1) => void;
}
/** Returns a detach function. */
export type AttachGestures = (deps: GestureDeps) => () => void;
