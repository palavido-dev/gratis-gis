// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  GPS_ACCURACY_MAX_M,
  GPS_ACCURACY_MIN_M,
  isValidRequiredAccuracy,
  resolveRequiredAccuracy,
} from '@gratis-gis/shared-types';
import { useT } from '@/lib/i18n/locale-context';
import { parseRequirementInput } from '@/lib/gps-requirement-input';

const key = (dataCollectionId: string) => `gratis:field:gps-required:${dataCollectionId}`;

/** The person's own stricter requirement for a collection, or null. */
export function readUserRequirement(dataCollectionId: string): number | null {
  try {
    const raw = window.localStorage.getItem(key(dataCollectionId));
    if (raw === null) return null;
    const n = Number(raw);
    return isValidRequiredAccuracy(n) ? n : null;
  } catch {
    return null;
  }
}

/**
 * The GPS accuracy requirement in force on this device: the stricter of
 * the collection's and the person's own (kept on this device), never
 * looser than the collection's. Contract: plan/gps-accuracy-contract.md.
 */
export function useGpsRequirement(
  dataCollectionId: string,
  collectionM: number | null,
): {
  requiredM: number | null;
  userM: number | null;
  setUserM: (m: number | null) => void;
} {
  // Read after mount: localStorage does not exist during server render.
  const [userM, setUser] = useState<number | null>(null);
  useEffect(() => {
    setUser(readUserRequirement(dataCollectionId));
  }, [dataCollectionId]);
  const setUserM = useCallback(
    (m: number | null) => {
      setUser(m);
      try {
        if (m === null) window.localStorage.removeItem(key(dataCollectionId));
        else window.localStorage.setItem(key(dataCollectionId), String(m));
      } catch {
        /* private browsing: the setting lasts for this visit only */
      }
    },
    [dataCollectionId],
  );
  return {
    requiredM: resolveRequiredAccuracy(collectionM, userM),
    userM,
    setUserM,
  };
}

/**
 * Lets a person ask for a stricter accuracy than the collection's, on
 * this device. A value looser than the collection's is refused with a
 * message; it would have no effect.
 */
export function GpsRequirementControl({
  collectionM,
  userM,
  onChange,
}: {
  collectionM: number;
  userM: number | null;
  onChange: (m: number | null) => void;
}) {
  const t = useT();
  const [text, setText] = useState(userM === null ? '' : String(userM));
  useEffect(() => {
    setText(userM === null ? '' : String(userM));
  }, [userM]);
  const parsed = parseRequirementInput(text, collectionM);
  const tooLoose = parsed.kind === 'tooLoose';
  const invalid = parsed.kind === 'invalid';
  // Apply only a whole, valid value, when the person is done typing. A
  // value that is not applied leaves the previous setting in force and
  // the box showing what was typed, with the reason under it.
  const commit = () => {
    if (parsed.kind === 'clear') onChange(null);
    else if (parsed.kind === 'ok') onChange(parsed.value);
  };

  return (
    <div className="space-y-1 px-2 py-2 text-sm text-ink-0">
      <label className="block">
        <span className="block">{t('gpsRequirement.title')}</span>
        <span className="block text-xs text-ink-1">
          {t('gpsRequirement.hint', { required: collectionM })}
        </span>
        <span className="mt-1 flex items-center gap-2">
          <input
            type="text"
            inputMode="decimal"
            value={text}
            placeholder={String(collectionM)}
            onChange={(e) => setText(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                commit();
              }
            }}
            aria-invalid={tooLoose || invalid}
            className="h-9 w-24 rounded-md border border-border bg-surface-0 px-2 text-sm"
          />
          <span className="text-muted">{t('gpsRequirement.unit')}</span>
        </span>
      </label>
      {tooLoose ? (
        <p role="alert" className="text-xs text-danger">
          {t('gpsRequirement.tooLoose', { required: collectionM })}
        </p>
      ) : invalid ? (
        <p role="alert" className="text-xs text-danger">
          {t('gpsRequirement.invalid', {
            min: GPS_ACCURACY_MIN_M,
            max: GPS_ACCURACY_MAX_M,
          })}
        </p>
      ) : null}
    </div>
  );
}
