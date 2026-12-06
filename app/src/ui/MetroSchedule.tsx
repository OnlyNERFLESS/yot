// "Next trains" for lines with no live data (6 and 7): predicted from a
// sighting the user marks with "Train here now" (see lib/metroSchedule.ts),
// or, with none yet, just how often trains come.
import { useEffect, useState, type CSSProperties } from 'react';
import { Clock } from 'lucide-react';
import { useApp } from '../app/ctx';
import { nf } from '../lib/i18n';
import { sameStation } from '../lib/metroEta';
import type { Leg, Network, Station } from '../lib/metro';
import { anchorFor, nextAt, scheduledDirs, type Anchor, type Expected } from '../lib/metroSchedule';

/** The time now, refreshed every `ms` while `on`: enough for minute counts. */
export function useNow(on: boolean, ms = 15_000): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(id);
  }, [on, ms]);
  return now;
}

/** "~6 ±2 min", "arriving", or "every ~10 min" with no sighting. */
export function useExpectedText() {
  const { t, lang } = useApp();
  return (x: Expected) =>
    x.minutes === null
      ? `${t('schedEvery')}${nf(lang, x.headway)} ${t('etaMin')}`
      : x.minutes === 0
        ? t('etaArriving')
        : `~${nf(lang, x.minutes)} ±${nf(lang, x.spread)} ${t('etaMin')}`;
}

/** Predicted next train for a journey's first leg, when it rides a scheduled line. */
export function legExpected(net: Network, anchors: Anchor[], leg: Leg, now: number): Expected | null {
  const dir = scheduledDirs(net, leg.from.id).find((d) => {
    const seq = net.dirs[d].seq;
    return seq[seq.length - 1] === leg.toward.id;
  });
  return dir === undefined ? null : nextAt(net, anchors, dir, leg.from.id, now);
}

interface Props {
  net: Network;
  station: Station;
  anchors: Anchor[];
  onMark: (a: Anchor) => void;
  label: (s: Station) => string;
}

export function MetroSchedule({ net, station, anchors, onMark, label }: Props) {
  const { t, lang } = useApp();
  const dirs = scheduledDirs(net, station.id);
  const now = useNow(dirs.length > 0);
  const text = useExpectedText();
  if (!dirs.length) return null;

  return (
    <section className="arrivals sched" aria-live="polite">
      <p className="arr-head">
        <span><Clock aria-hidden className="inline" /> {t('etaTitle')}</span>
        <span className="muted small">{t('schedPredicted')}</span>
      </p>
      <ul className="arr-list">
        {dirs.map((dir) => {
          const d = net.dirs[dir];
          const end = net.stations[d.seq[d.seq.length - 1]];
          const x = nextAt(net, anchors, dir, station.id, now);
          const a = anchorFor(net, anchors, dir);
          const ago = a ? Math.max(0, Math.round((now - a.at) / 60_000)) : 0;
          const seenAt = a && net.stations.find((s) => sameStation(s.name, a.station));
          return (
            <li key={dir} className={x.minutes === 0 ? 'now' : ''} style={{ '--lc': d.line.colour } as CSSProperties}>
              <span className="arr-to"><i className="ldot" aria-hidden />{t('metroToward')} {label(end)}</span>
              <span className="num arr-min">{text(x)}</span>
              <button
                type="button"
                className="btn sm sched-mark"
                onClick={() => onMark({ ref: d.line.ref, toward: end.name, station: station.name, at: Date.now() })}
              >
                {t('schedMark')}
              </button>
              {a && (
                <span className="seen muted small">
                  {t('schedSeen')} {seenAt ? label(seenAt) : a.station} · {ago === 0 ? t('schedJustNow') : `${nf(lang, ago)} ${t('schedAgo')}`}
                </span>
              )}
            </li>
          );
        })}
      </ul>
      {!dirs.some((dir) => anchorFor(net, anchors, dir)) && <p className="muted small">{t('schedHint')}</p>}
    </section>
  );
}
