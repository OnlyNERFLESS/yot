// Live trains on the metro map. The arrivals service gives minutes until the
// next train reaches a station in each direction; at its line's pace (lib/metro.ts timingOf), that
// places the train some stations up the line, on the line's drawn shape. It
// is an estimate from live data, not a GPS position.
//
// Lines with no live data (6 and 7) get predicted trains instead, from a
// sighting someone marked on the platform (lib/metroSchedule.ts): drawn
// hollow and fading as the sighting ages, so they never pass for live ones.
//
// Two sources feed it: the whole network, from a slow sweep over about every
// second station (lib/metroLive.ts), and the station in focus, from its own
// fresher arrivals. A train seen by both is drawn once, from the focus data.
import type { Map as MlMap } from 'maplibre-gl';
import type { LngLat } from '../lib/api';
import { alongLine, timingOf, type Network, type Station } from '../lib/metro';
import type { Predicted } from '../lib/metroSchedule';
import { sameStation, type Arrival } from '../lib/metroEta';

export interface TrainFeature {
  at: LngLat;
  bearing: number;
  colour: string;
  minutes: number;
  /** Direction index in net.dirs, and fractional station index along it. */
  dir: number;
  j: number;
  /** Approaching the station in focus: drawn large, with its minutes. */
  focus: boolean;
  /** Predicted from a sighting, not live; `conf` 0-1 sets its opacity. */
  predicted: boolean;
  conf: number;
}

/** One reading: `minutes` before reaching station `i` of direction `dir`, as of `at`. */
export interface Sighting {
  dir: number;
  i: number;
  minutes: number;
  at: number;
}

/** Turn arrivals at a station into sightings, matching each direction by its terminus. */
export function sightings(net: Network, station: Station, rows: Arrival[], at: number, toward?: Station): Sighting[] {
  const out: Sighting[] = [];
  for (const r of rows) {
    if (r.minutes === null) continue;
    if (toward && !sameStation(r.toward, toward.name)) continue;
    const dir = net.dirs.findIndex((d) => d.seq.includes(station.id) && sameStation(net.stations[d.seq[d.seq.length - 1]].name, r.toward));
    if (dir < 0) continue;
    out.push({ dir, i: net.dirs[dir].seq.indexOf(station.id), minutes: r.minutes, at });
  }
  return out;
}

/** Where a train `j` stops along direction `dir` is, on the drawn line. */
function placeAt(net: Network, dir: number, j: number): { at: LngLat; bearing: number } {
  const d = net.dirs[dir];
  const last = d.seq.length - 1;
  const st = (x: number) => net.stations[d.seq[Math.max(0, Math.min(x, last))]].at;
  const geom = net.geomOf(d.line.ref);
  const k = Math.max(0, Math.min(Math.floor(j), last - 1));
  return alongLine(geom, st(k), st(k + 1), Math.min(1, j - k));
}

function place(net: Network, s: Sighting, now: number, focus: boolean): TrainFeature | null {
  const d = net.dirs[s.dir];
  const m = Math.max(0, s.minutes - (now - s.at) / 60_000);
  const j = Math.min(s.i, s.i - m / timingOf(d.line.ref).ride);
  if (j < -0.25) return null; // not left its terminus yet
  return { ...placeAt(net, s.dir, j), colour: d.line.colour, minutes: Math.round(m), dir: s.dir, j, focus, predicted: false, conf: 1 };
}

// ---------- which trains to show ----------
// Only trains near what is selected: a few stops either side of an open
// station, or along a planned trip's legs (from a few stops before boarding).
// Nothing selected, no trains.

/** Stops either side of a selected station, about ten minutes of travel. */
export const NEAR_STOPS = 4;

/** Stop ranges worth showing, per direction index. */
export type Near = Map<number, [number, number][]>;

export interface LegRef {
  from: number;
  to: number;
  toward: number;
}

export function nearRanges(net: Network, stations: number[], legs: LegRef[]): Near {
  const near: Near = new Map();
  const add = (dir: number, a: number, b: number) => near.set(dir, [...(near.get(dir) ?? []), [a, b]]);
  net.dirs.forEach((d, dir) => {
    for (const id of stations) {
      const i = d.seq.indexOf(id);
      if (i >= 0) add(dir, i - NEAR_STOPS, i + NEAR_STOPS);
    }
    for (const l of legs) {
      if (d.seq[d.seq.length - 1] !== l.toward) continue;
      const a = d.seq.indexOf(l.from);
      const b = d.seq.indexOf(l.to);
      if (a >= 0 && b > a) add(dir, a - NEAR_STOPS, b);
    }
  });
  return near;
}

export const isNear = (near: Near, dir: number, j: number) => near.get(dir)?.some(([a, b]) => j >= a && j <= b) ?? false;

/** Every station inside the ranges: what the sweep should ask about. */
export function nearStations(net: Network, near: Near): number[] {
  const out = new Set<number>();
  for (const [dir, ranges] of near) {
    const seq = net.dirs[dir].seq;
    for (const [a, b] of ranges) for (let i = Math.max(0, a); i <= Math.min(b, seq.length - 1); i++) out.add(seq[i]);
  }
  return [...out];
}

/** Every train now. Readings of one train from neighbouring stations land
 * within a station of each other; the nearest reading wins, being the most
 * precise, and focus readings beat the network sweep. */
export function placeAll(net: Network, network: Sighting[], focus: Sighting[], now: number, predicted: Predicted[] = []): TrainFeature[] {
  const guessed = predicted.map((p): TrainFeature => ({ ...placeAt(net, p.dir, p.j), colour: net.dirs[p.dir].line.colour, minutes: 0, dir: p.dir, j: p.j, focus: false, predicted: true, conf: p.conf }));
  const all = [
    ...focus.map((s) => place(net, s, now, true)),
    ...network.map((s) => place(net, s, now, false)),
  ].filter((t): t is TrainFeature => t !== null);
  const kept: TrainFeature[] = [];
  for (const t of all.sort((a, b) => Number(b.focus) - Number(a.focus) || a.minutes - b.minutes)) {
    if (!kept.some((k) => k.dir === t.dir && Math.abs(k.j - t.j) < 0.8)) kept.push(t);
  }
  return [...kept, ...guessed];
}

// The trains are DOM markers, not a map layer: GeoJSON re-tiles on a worker
// for every update, while a few dozen transformed elements cost almost
// nothing. Positions are recomputed twice a second and the browser glides
// between them with a linear transform transition, on the compositor; while
// the map itself moves they follow it instantly instead.

const TRAIN_SVG = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3.1V7a4 4 0 0 0 8 0V3.1"/><path d="m9 15-1-1"/><path d="m15 15 1-1"/><path d="M9 19c-2.8 0-5-2.2-5-5v-4a8 8 0 0 1 16 0v4c0 2.8-2.2 5-5 5Z"/><path d="m8 19-2 3"/><path d="m16 19 2 3"/></svg>`;
/** Update interval: at network zoom a train covers about a pixel a second,
 * so once a second is plenty; zoomed in, twice. The transition fills the gap. */
const tickMs = (zoom: number) => (zoom < COMPACT_BELOW ? 1000 : 500);
/** Below this zoom the whole network is in view: small trains, no labels. */
const COMPACT_BELOW = 12.2;

type Source = () => TrainFeature[];
type El = { el: HTMLDivElement; dir: HTMLElement; min: HTMLElement; text: string; colour: string; focus: boolean; predicted: boolean; conf: number; dirIdx: number; j: number };

export class TrainMarkers {
  private root = document.createElement('div');
  private els: El[] = [];
  private source: Source | null = null;
  private label: (m: number) => string = String;
  private timer = 0;
  private step = 500;

  constructor(private map: MlMap) {
    this.root.className = 'train-layer';
    map.getCanvasContainer().appendChild(this.root);
    map.on('render', this.follow);
    document.addEventListener('visibilitychange', this.wake);
  }

  /** Follow these trains (or none), labelling minutes with `label`. */
  run(source: Source | null, label?: (m: number) => string) {
    this.source = source;
    if (label) this.label = label;
    this.wake();
  }

  remove() {
    this.run(null);
    this.map.off('render', this.follow);
    document.removeEventListener('visibilitychange', this.wake);
    this.root.remove();
  }

  private wake = () => {
    window.clearTimeout(this.timer);
    this.timer = 0;
    if (!this.source) return this.sync([], false);
    this.sync(this.source(), false);
    if (document.visibilityState === 'visible') this.tick();
  };

  private tick = () => {
    this.step = tickMs(this.map.getZoom());
    this.timer = window.setTimeout(() => {
      if (!this.source) return;
      if (!this.map.isMoving()) this.sync(this.source(), true);
      this.tick();
    }, this.step);
  };

  /** The map moved: snap every train to where it now projects. */
  private follow = () => {
    if (this.source && this.map.isMoving()) this.sync(this.source(), false);
  };

  private sync(trains: TrainFeature[], glide: boolean) {
    // Each train keeps its own element from one update to the next (same
    // direction, nearest position), so a marker glides along its own line
    // and never slides across to some other train.
    const free = new Set(this.els);
    const next: El[] = [];
    for (const tr of trains) {
      let best: El | null = null;
      for (const e of free) if (e.dirIdx === tr.dir && Math.abs(e.j - tr.j) < 1.5 && (!best || Math.abs(e.j - tr.j) < Math.abs(best.j - tr.j))) best = e;
      if (best) free.delete(best);
      next.push(best ?? this.make());
    }
    for (const e of free) e.el.remove();
    this.els = next;
    this.root.classList.toggle('compact', this.map.getZoom() < COMPACT_BELOW);
    const bearing = this.map.getBearing();
    trains.forEach((tr, i) => {
      const e = next[i];
      const p = this.map.project(tr.at);
      const fresh = e.dirIdx === -1;
      e.dirIdx = tr.dir;
      e.j = tr.j;
      e.el.style.transition = glide && !fresh ? `transform ${this.step}ms linear` : 'none';
      e.el.style.transform = `translate(${p.x}px, ${p.y}px)`;
      e.dir.style.transform = `rotate(${tr.bearing - bearing}deg)`;
      // Focus trains draw over the network's.
      e.el.style.zIndex = tr.focus ? '2' : '1';
      if (e.colour !== tr.colour) e.el.style.setProperty('--lc', (e.colour = tr.colour));
      if (e.focus !== tr.focus) e.el.classList.toggle('focus', (e.focus = tr.focus));
      if (e.predicted !== tr.predicted) e.el.classList.toggle('predicted', (e.predicted = tr.predicted));
      // Opacity in tenths: a style write per change, not per tick.
      const conf = Math.round(tr.conf * 10) / 10;
      if (e.conf !== conf) e.el.style.opacity = String((e.conf = conf));
      const text = tr.focus ? this.label(tr.minutes) : '';
      if (e.text !== text) e.min.textContent = e.text = text;
    });
  }

  private make(): El {
    const el = document.createElement('div');
    el.className = 'train';
    el.innerHTML = `<i class="train-pulse"></i><i class="train-dir"></i><span class="train-badge">${TRAIN_SVG}</span><span class="train-min num"></span>`;
    this.root.appendChild(el);
    return { el, dir: el.querySelector('.train-dir')!, min: el.querySelector('.train-min')!, text: '', colour: '', focus: false, predicted: false, conf: 1, dirIdx: -1, j: 0 };
  }
}
