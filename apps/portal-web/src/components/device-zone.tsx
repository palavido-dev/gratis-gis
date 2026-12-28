// SPDX-License-Identifier: AGPL-3.0-or-later
import type { ReactElement } from 'react';

/** The browser's own time zone. Read after mount only (see OrganizationForm). */
export function browserTimeZone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
}

/** The zones this browser knows, for the suggestions under the time zone field. Empty where it cannot say. */
export function knownTimeZones(): string[] {
  try {
    return (
      (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.('timeZone') ?? []
    );
  } catch {
    return [];
  }
}

/**
 * "Use this device's zone". Shown only once the browser's zone is known (nothing is drawn before that, on the server
 * and on the first browser render alike, so the two pages match) and only when it differs from what is typed.
 */
export function UseDeviceZone({
  deviceZone,
  current,
  onUse,
  label,
}: {
  deviceZone: string | null;
  current: string;
  onUse: (zone: string) => void;
  label: (zone: string) => string;
}): ReactElement | null {
  if (!deviceZone || deviceZone === current) return null;
  return (
    <button
      type="button"
      onClick={() => onUse(deviceZone)}
      className="h-10 shrink-0 rounded-md border border-border px-3 text-xs text-ink-1 hover:bg-surface-2"
    >
      {label(deviceZone)}
    </button>
  );
}
