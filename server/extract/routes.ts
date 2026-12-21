/**
 * Which route to a page wins. Every route starts at the same moment (see pipeline.ts):
 *
 *   live            the page itself
 *   wayback         the Wayback Machine's copy
 *   archive.today   archive.today's copy
 *
 * and this decides, each time one of them finishes, whether there is a winner yet. No route is started late
 * because another one failed; a route only ever waits for a route that is preferred to it and still loading.
 */
export type RouteName = 'live' | 'wayback' | 'archive.today';

/**
 *   archive       (default) the archived copy when an archive has one, otherwise the live page
 *   live          the live page, and the archives only if it is gone or has no article on it
 *   archive-only  the archived copy or nothing
 */
export type Prefer = 'archive' | 'live' | 'archive-only';

export type RouteState<T> =
  | { status: 'pending' }
  | { status: 'ok'; value: T }
  /** `final`: (live only) a failure no archived copy makes up for, such as a refused address. */
  | { status: 'failed'; error?: unknown; final?: boolean };

export type Decision = { win: RouteName } | 'wait' | 'fail';

const ORDER: Record<Prefer, RouteName[]> = {
  archive: ['wayback', 'archive.today', 'live'],
  live: ['live', 'wayback', 'archive.today'],
  'archive-only': ['wayback', 'archive.today'],
};

/**
 * The best finished route wins as soon as every route preferred to it has failed.
 *
 * `patienceOver` (default mode only): the archives have had their head start. From then on a live page that has
 * loaded is used rather than kept waiting, and a live page that failed for good ends the load.
 */
export function decide<T>(prefer: Prefer, routes: Partial<Record<RouteName, RouteState<T>>>, patienceOver = false): Decision {
  const live = routes.live;
  const liveFinal = live?.status === 'failed' && !!live.final;
  if (prefer === 'live' && liveFinal) return 'fail';
  for (const name of ORDER[prefer]) {
    const r = routes[name];
    if (!r || r.status === 'failed') continue;
    if (r.status === 'ok') return { win: name };
    if (prefer === 'archive' && patienceOver) {
      if (live?.status === 'ok') return { win: 'live' };
      if (liveFinal) return 'fail';
    }
    return 'wait';
  }
  return 'fail';
}
