// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

/**
 * Asks which parent a placed record belongs to when its location does
 * not decide it: the point is in no parent, or in several. Never
 * guesses. Candidates arrive nearest first from `readParentChoices`.
 */
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useT } from '@/lib/i18n/locale-context';
import { formatCandidateDistance, type ParentChoice } from '@/lib/parent-choice';

interface Props {
  open: boolean;
  /** What the parent is called, singular, e.g. "Park". */
  parentName: string;
  choice: ParentChoice | null;
  /** Label of the parent the record has now. Shown as "Keep" when the point moved. */
  currentLabel?: string;
  onPick: (key: string | number) => void;
  /** Keep the current parent (reason "moved"). */
  onKeepCurrent?: () => void;
  onCancel: () => void;
}

export function ParentChoiceDialog({ open, parentName, choice, currentLabel, onPick, onKeepCurrent, onCancel }: Props) {
  const t = useT();
  const reason = choice?.reason ?? 'none';
  return (
    <Dialog open={open} onOpenChange={(o) => (o ? undefined : onCancel())}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('fieldRuntime.parentChoiceTitle', { name: parentName })}</DialogTitle>
          <DialogDescription>
            {reason === 'several'
              ? t('fieldRuntime.parentChoiceSeveral', { name: parentName })
              : reason === 'moved'
                ? t('fieldRuntime.parentChoiceMoved', { name: parentName })
                : t('fieldRuntime.parentChoiceNone', { name: parentName })}
          </DialogDescription>
        </DialogHeader>
        <ul className="flex flex-col gap-2">
          {(choice?.candidates ?? []).map((c) => (
            <li key={String(c.key)}>
              <button
                type="button"
                className="flex min-h-12 w-full items-center justify-between rounded-md border border-border px-3 text-left"
                onClick={() => onPick(c.key)}
              >
                <span className="text-ink-1">
                  {reason === 'moved'
                    ? t('fieldRuntime.parentChoiceNowInside', { name: c.label })
                    : c.label}
                </span>
                {c.distanceM !== undefined ? (
                  <span className="text-sm text-ink-3">{formatCandidateDistance(c.distanceM)}</span>
                ) : null}
              </button>
            </li>
          ))}
        </ul>
        <DialogFooter>
          {reason === 'moved' && onKeepCurrent ? (
            <button type="button" className="min-h-12 px-4" onClick={onKeepCurrent}>
              {currentLabel
                ? t('fieldRuntime.parentChoiceKeep', { name: currentLabel })
                : t('fieldRuntime.parentChoiceKeepCurrent')}
            </button>
          ) : null}
          <button type="button" className="min-h-12 px-4" onClick={onCancel}>
            {t('fieldRuntime.parentChoiceBack')}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
