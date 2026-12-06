// The sweep behind the live trains near a selection. The arrivals service
// only answers "next train at this station", so seeing every train in a
// stretch of line means asking each station in it. One request at a time
// about a second apart: the same gentle rate the station IDs were mapped at.
// It covers only the stations around what is selected (map/trains.ts
// nearRanges), so a pass takes seconds, and it stops with nothing selected.
// After a run of failures it backs off, since the service is unofficial.
import type { Network } from './metro';
import { arrivalsAt, etaIdsFor, type Arrival } from './metroEta';

const GAP_MS = 1100;
const FAILS_BEFORE_PAUSE = 5;
const PAUSE_MS = 3 * 60_000;

/** Sweep these stations (those the service knows) until `signal` aborts,
 * reporting each one's arrivals. */
export async function sweep(net: Network, stations: number[], onResult: (station: number, rows: Arrival[], at: number) => void, signal: AbortSignal) {
  const ids = stations.filter((id) => etaIdsFor(net.stations[id].name).length > 0);
  const wait = (ms: number) => new Promise<void>((r) => {
    const t = window.setTimeout(r, ms);
    signal.addEventListener('abort', () => (window.clearTimeout(t), r()), { once: true });
  });
  let fails = 0;
  while (!signal.aborted && ids.length) {
    for (const id of ids) {
      if (signal.aborted) return;
      const rows = await arrivalsAt(net.stations[id].name, signal).catch(() => null);
      if (signal.aborted) return;
      if (rows) {
        fails = 0;
        onResult(id, rows, Date.now());
      } else if (++fails >= FAILS_BEFORE_PAUSE) {
        fails = 0;
        await wait(PAUSE_MS);
      }
      await wait(GAP_MS);
    }
  }
}
