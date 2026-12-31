# Android drafts: one owner per draft (for 1.7)

1.6.1 ships the insert-only first write, the wait for a closing form's write (refuses when it runs out), saving at once on close, and a kept id for a form-first record. An insert conflict with nothing held goes on under a new id. With anything held, the save fails, so the form stays open and asks on Close.

## Left for 1.7

1. **Newest form wins.** Two forms can hold the same draft: the map form lives in the home nav entry store and keeps its view model while Collections opens the same draft from `onResumeDraft` (a new `pendingText` and openId, so a new view model). A claim that refuses locks the person out of their own draft. Instead, a new form takes the draft over, tells the old one to write once and stop (a `superseded` flag checked in `persist()`), waits for that write as `settleDraft` does, then opens. The old form never writes again. Nobody sees "already open". Claims are per owner so a late `onCleared` of the old form cannot release the new one's.
2. **Move held photos and shape file on an id switch.** Move held blob rows, their files and the shape draft file to the new id in one transaction, re-key the photo holder record, and carry on. If the move fails, treat it as a failed save (form stays open and asks).
3. **Tests.** (a) A form open on the map, the same draft opened from Collections, answers typed in both: nothing typed may disappear. (b) Map form open on D, `pendingText` set to D again with a new openId: it opens and holds the last answers. (c) A form with a held photo meets a rival row: photos and answers end up together under one id.

## Reviewer paths (2026-12-31-pr2482-android-draft-guard.md)
- Must 1: the orphaned claim lock-out (map then Collections).
- Must 2: a refused switch looked like success and lost typing on Close.

## Known limit in 1.6.1
After the held-photo conflict the form still carries the other draft's id, so it is marked conflicted: Submit is refused with the same message, and Discard only closes the form. It deletes no row, photo or drawing. What was typed in that form is not saved anywhere until the person closes it with the "could not be saved" dialog and reopens the work. 1.7 moves the held photos, files and shape file to a new id so this state goes away.
