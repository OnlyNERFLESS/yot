// Predicted trains for lines the live service does not cover (6 and 7).
//
// There is no fixed daily timetable to lean on: the same platform at the
// same hour was four minutes off a 10-minute pattern from one day to the
// next. So the phase has to come from a sighting. Someone on the platform
// taps "Train here now"; that is an anchor, and with a known pace (minutes
// per stop) and gap (minutes between trains) it places every train on that
// direction:
//
//   a train passed station i at time t0, trains run H minutes apart and take
//   R minutes a stop, so at time t train n (n = 0 the anchored one, n > 0
//   those behind it, n < 0 those ahead) is at stop
//       j = i + (t - t0 - n*H) / R
//   and reaches stop k at  t0 + (k - i)*R + n*H.
//
// Error grows with both the time since the sighting (gaps drift) and how
// many trains away from the anchored one you look, so each prediction carries
// a ± and a confidence that fades the marker out; past 45 minutes the anchor
// is dropped altogether.
import { timingOf, type Network } from './metro';
import { sameStation } from './metroEta';

/** Lines with no live data, predicted from anchors instead. */
export const SCHEDULED = new Set(['6', '7']);

export interface Anchor {
  ref: string;
  /** Terminus of the direction, by name: ids change with the transit data. */
  toward: string;
  station: string;
  at: number;
}

const KEY = 'yot.metroAnchors';
export const ANCHOR_TTL = 45 * 60_000;

export function loadAnchors(now = Date.now()): Anchor[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    return (Array.isArray(v) ? v : []).filter(
      (a): a is Anchor => typeof a?.ref === 'string' && typeof a?.toward === 'string' && typeof a?.station === 'string' && typeof a?.at === 'number' && now - a.at < ANCHOR_TTL && a.at <= now + 60_000,
    );
  } catch {
    return [];
  }
}

/** Record a sighting; it replaces any older one for the same direction. */
export function markTrain(list: Anchor[], a: Anchor): Anchor[] {
  const next = [...list.filter((x) => x.ref !== a.ref || !sameStation(x.toward, a.toward)), a];
  localStorage.setItem(KEY, JSON.stringify(next));
  return next;
}

const terminus = (net: Network, dir: number) => net.stations[net.dirs[dir].seq[net.dirs[dir].seq.length - 1]];

/** Directions of scheduled lines that call at this station and go on from it. */
export function scheduledDirs(net: Network, stationId: number): number[] {
  const out: number[] = [];
  net.dirs.forEach((d, i) => {
    if (!SCHEDULED.has(d.line.ref)) return;
    const k = d.seq.indexOf(stationId);
    // One entry per terminus: route variants of a line share directions.
    if (k >= 0 && k < d.seq.length - 1 && !out.some((o) => net.dirs[o].line.ref === d.line.ref && terminus(net, o).id === terminus(net, i).id)) out.push(i);
  });
  return out;
}

export const anchorFor = (net: Network, anchors: Anchor[], dir: number): Anchor | undefined => {
  const d = net.dirs[dir];
  const end = terminus(net, dir);
  return anchors.find((a) => a.ref === d.line.ref && sameStation(a.toward, end.name) && d.seq.some((id) => sameStation(net.stations[id].name, a.station)));
};

const indexIn = (net: Network, dir: number, name: string) => net.dirs[dir].seq.findIndex((id) => sameStation(net.stations[id].name, name));

/** ± minutes: about a minute to start with, a minute more every quarter of an
 * hour, and a minute and a half for every train between this one and the
 * anchored one. */
const spreadOf = (elapsedMin: number, n: number) => Math.round(1 + elapsedMin / 15 + Math.abs(n) * 1.5);
/** Marker opacity: full when fresh, fading towards a floor as the anchor ages. */
const confOf = (elapsedMin: number, n: number) => Math.max(0.45, (1 - (elapsedMin * 60_000) / ANCHOR_TTL) * (1 - Math.min(3, Math.abs(n)) * 0.1));

export interface Predicted {
  dir: number;
  /** Fractional stop index along the direction. */
  j: number;
  conf: number;
}

/** Every predicted train on the network now. */
export function predictTrains(net: Network, anchors: Anchor[], now = Date.now()): Predicted[] {
  const out: Predicted[] = [];
  net.dirs.forEach((d, dir) => {
    if (!SCHEDULED.has(d.line.ref)) return;
    const a = anchorFor(net, anchors, dir);
    if (!a) return;
    const i = indexIn(net, dir, a.station);
    const { ride, headway } = timingOf(d.line.ref);
    const e = (now - a.at) / 60_000;
    const last = d.seq.length - 1;
    // Integer n with 0 <= j <= last.
    for (let n = Math.ceil((e - (last - i) * ride) / headway); n <= Math.floor((e + i * ride) / headway); n++) {
      out.push({ dir, j: i + (e - n * headway) / ride, conf: confOf(e, n) });
    }
  });
  return out;
}

export interface Expected {
  /** Minutes from now; null with no anchor, when only the gap is known. */
  minutes: number | null;
  spread: number;
  headway: number;
}

/** When the next train in direction `dir` reaches station `stationId`. */
export function nextAt(net: Network, anchors: Anchor[], dir: number, stationId: number, now = Date.now()): Expected {
  const d = net.dirs[dir];
  const { ride, headway } = timingOf(d.line.ref);
  const a = anchorFor(net, anchors, dir);
  const k = d.seq.indexOf(stationId);
  if (!a || k < 0) return { minutes: null, spread: 0, headway };
  const i = indexIn(net, dir, a.station);
  const e = (now - a.at) / 60_000;
  // The first n whose arrival is no more than half a minute ago.
  const n = Math.ceil((e - 0.5 - (k - i) * ride) / headway);
  return { minutes: Math.max(0, Math.round((k - i) * ride + n * headway - e)), spread: spreadOf(e, n), headway };
}
