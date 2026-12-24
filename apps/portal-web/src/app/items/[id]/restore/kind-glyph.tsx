// SPDX-License-Identifier: AGPL-3.0-or-later
import { KIND_COLOR, KIND_SHAPE, type KindShape, type RestoreKind } from '@/lib/restore-flow';

/** The path of each shape in a 12 by 12 box. Shared by the list, the legend and the map icons. */
export const SHAPE_PATH: Record<KindShape, string> = {
  circle: 'M6 1.2a4.8 4.8 0 1 0 0 9.6a4.8 4.8 0 0 0 0-9.6z',
  square: 'M1.6 1.6h8.8v8.8H1.6z',
  diamond: 'M6 .8l5.2 5.2L6 11.2.8 6z',
  triangle: 'M6 1l5.2 9.4H.8z',
  cross: 'M2.2.9L6 4.7 9.8.9l1.3 1.3L7.3 6l3.8 3.8-1.3 1.3L6 7.3l-3.8 3.8-1.3-1.3L4.7 6 .9 2.2z',
};

/**
 * A kind of change as its shape in its colour: a cross for deleted, a circle
 * for changed, a diamond for moved, a square for added. The shape carries the
 * meaning, so the colour is a second cue, not the only one.
 */
export function KindGlyph({ kind, size = 12 }: { kind: RestoreKind; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 12 12"
      aria-hidden
      className="inline-block shrink-0"
      focusable="false"
    >
      <path
        d={SHAPE_PATH[KIND_SHAPE[kind]]}
        fill={KIND_COLOR[kind]}
        stroke="#ffffff"
        strokeWidth={0.8}
        paintOrder="stroke"
      />
    </svg>
  );
}
