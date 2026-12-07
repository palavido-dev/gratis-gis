// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { Navigation, X } from 'lucide-react';
import { useT } from '@/lib/i18n/locale-context';
import { profileUnitSystem } from '@/lib/profile-units';
import {
  arrivalRadiusM,
  bearingDeg,
  chooseHeading,
  compassFromEvent,
  declinationDeg,
  formatNavDistance,
  haversineM,
  isStaleFix,
  navigationTarget,
  signedTurn,
} from '@/lib/navigate/navigate-math';
import type { GpsPosition } from './use-geolocation';

type OrientationEvt = DeviceOrientationEvent & { webkitCompassHeading?: number };

/**
 * Ask for compass access. iOS gates it behind a permission prompt that
 * only a tap can raise, so the Navigate button calls this directly.
 * Resolves true when events may flow.
 */
export async function requestCompassAccess(): Promise<boolean> {
  if (typeof window === 'undefined' || typeof DeviceOrientationEvent === 'undefined') return false;
  const req = (DeviceOrientationEvent as unknown as {
    requestPermission?: () => Promise<'granted' | 'denied'>;
  }).requestPermission;
  if (typeof req !== 'function') return true;
  try {
    return (await req.call(DeviceOrientationEvent)) === 'granted';
  } catch {
    return false;
  }
}

/** Live compass heading in degrees, or null with no sensor. */
function useCompass(enabled: boolean): number | null {
  const [deg, setDeg] = useState<number | null>(null);
  const lastRef = useRef(0);
  useEffect(() => {
    if (!enabled) return;
    const onEvt = (ev: Event) => {
      const now = Date.now();
      if (now - lastRef.current < 100) return;
      const e = ev as OrientationEvt;
      if (ev.type === 'deviceorientation' && e.absolute === false && e.webkitCompassHeading === undefined) {
        return; // relative-only reading, not north-referenced
      }
      const raw = compassFromEvent(e);
      if (raw === null) return;
      lastRef.current = now;
      const screenAngle = typeof screen !== 'undefined' ? (screen.orientation?.angle ?? 0) : 0;
      setDeg((raw + screenAngle) % 360);
    };
    window.addEventListener('deviceorientationabsolute', onEvt);
    window.addEventListener('deviceorientation', onEvt);
    return () => {
      window.removeEventListener('deviceorientationabsolute', onEvt);
      window.removeEventListener('deviceorientation', onEvt);
    };
  }, [enabled]);
  return deg;
}

/** Keep the screen on while the panel is open, where supported. */
function useWakeLock() {
  useEffect(() => {
    let sentinel: WakeLockSentinel | null = null;
    let cancelled = false;
    const acquire = async () => {
      try {
        if (!('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
        const s = await navigator.wakeLock.request('screen');
        if (cancelled) void s.release();
        else sentinel = s;
      } catch {
        /* not allowed (low battery, etc.): navigation still works */
      }
    };
    void acquire();
    const onVis = () => void acquire();
    document.addEventListener('visibilitychange', onVis);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVis);
      void sentinel?.release();
    };
  }, []);
}

/**
 * Simple "walk to it" guide: straight-line distance and an arrow that
 * points toward the feature relative to where you are heading. Not
 * routing. Compass while standing, GPS course while moving.
 */
export function NavigatePanel({
  geometry,
  title,
  position,
  onClose,
}: {
  geometry: GeoJSON.Geometry | null;
  title: string;
  position: GpsPosition | null;
  onClose: () => void;
}) {
  const t = useT();
  useWakeLock();
  const compass = useCompass(true);
  const system = useMemo(() => profileUnitSystem(), []);
  const [poorCompass, setPoorCompass] = useState(false);

  // The age of the fix is read against a clock that ticks, so a signal that drops shows within a second.
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  const stale = position !== null && isStaleFix(position.fixAt, nowMs);
  const here: [number, number] | null = position && !stale ? [position.lon, position.lat] : null;
  const target = here ? navigationTarget(geometry, here) : null;
  const distance = here && target ? haversineM(here, target) : null;
  const bearing = here && target && distance !== null && distance > 0.5 ? bearingDeg(here, target) : null;
  // The compass reads magnetic north; bearings and GPS course are true.
  // Recomputed per tenth of a degree of movement, as the model barely changes.
  const declination = useMemo(
    () => (here ? declinationDeg(here[1], here[0]) : 0),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [here ? Math.round(here[1] * 10) : null, here ? Math.round(here[0] * 10) : null],
  );
  const heading = chooseHeading({
    speedMps: stale ? null : (position?.speedMps ?? null),
    courseDeg: stale ? null : (position?.headingDeg ?? null),
    compassDeg: compass === null ? null : (compass + declination + 360) % 360,
  });
  const arrived =
    distance !== null && distance <= arrivalRadiusM(position && !stale ? position.accuracyM : null);
  const turn = bearing !== null && heading.deg !== null ? signedTurn(heading.deg, bearing) : null;

  // A compass that swings wildly while we stand still is near metal.
  const samples = useRef<number[]>([]);
  useEffect(() => {
    if (heading.source !== 'compass' || heading.deg === null) return;
    const s = samples.current;
    s.push(heading.deg);
    if (s.length > 20) s.shift();
    if (s.length === 20) {
      let sum = 0;
      for (let i = 1; i < s.length; i++) sum += Math.abs(signedTurn(s[i - 1]!, s[i]!));
      setPoorCompass(sum / 19 > 25);
    }
  }, [heading.deg, heading.source]);

  const accuracy = position && !stale ? position.accuracyM : null;
  const accuracyBad = accuracy !== null && distance !== null && accuracy > Math.max(10, distance / 2);

  return (
    <section
      role="region"
      aria-label={t('fieldRuntime.navTitle', { name: title })}
      className="absolute inset-x-3 top-3 z-20 rounded-xl border border-border bg-surface-1 p-3 shadow-card"
    >
      <div className="flex items-start gap-3">
        <div
          className="flex h-20 w-20 shrink-0 items-center justify-center rounded-full border border-border bg-surface-2"
          aria-hidden="true"
        >
          {arrived ? (
            <Navigation className="h-8 w-8 text-accent" />
          ) : (
            <Navigation
              className="h-10 w-10 text-accent transition-transform duration-150"
              style={{ transform: `rotate(${(turn ?? 0) - 45}deg)`, opacity: turn === null ? 0.3 : 1 }}
            />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate text-xs font-semibold uppercase tracking-wide text-muted">
            {t('fieldRuntime.navHeadingTo')}
          </p>
          <p className="truncate text-sm font-medium text-ink-0">{title}</p>
          <p
            className="mt-1 text-3xl font-semibold leading-none text-ink-0"
            aria-live="polite"
            aria-atomic="true"
          >
            {here === null
              ? stale
                ? t('fieldRuntime.navSignalLost')
                : t('fieldRuntime.navWaitingForGps')
              : arrived
                ? t('fieldRuntime.navArrived')
                : formatNavDistance(distance ?? 0, system)}
          </p>
          {here !== null && accuracy !== null ? (
            <p className="mt-1 text-xs text-muted">
              {t('fieldRuntime.navAccuracy', {
                value: formatNavDistance(accuracy, system),
              })}
            </p>
          ) : null}
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('fieldRuntime.navStop')}
          className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-ink-1 hover:bg-surface-2 active:bg-surface-3"
        >
          <X className="h-5 w-5" />
        </button>
      </div>
      {here !== null && !arrived && heading.source === 'none' ? (
        <p className="mt-2 text-xs text-muted">{t('fieldRuntime.navNoCompass')}</p>
      ) : null}
      {poorCompass && !arrived ? (
        <p role="note" className="mt-2 rounded-md bg-warn/10 px-2 py-1 text-xs text-ink-0">
          {t('fieldRuntime.navCalibrate')}
        </p>
      ) : null}
      {accuracyBad && !arrived ? (
        <p role="note" className="mt-2 rounded-md bg-warn/10 px-2 py-1 text-xs text-ink-0">
          {t('fieldRuntime.navAccuracyPoor')}
        </p>
      ) : null}
      {heading.source !== 'none' && !arrived ? (
        <p className="mt-2 text-xs text-muted">
          {heading.source === 'course'
            ? t('fieldRuntime.navUsingCourse')
            : t('fieldRuntime.navUsingCompass')}
        </p>
      ) : null}
    </section>
  );
}
