The saved copy of unsent work (`pending-edits.json`) as the field apps write it. The web import test, the Android
`RescueFileTest` and the iOS `RescueFileTests` all check against this one file, so the three writers cannot drift apart.
Photo files are 3 bytes each: `a.jpg` is 1,2,3; `b.jpg` is 4,5,6; `z.jpg` is 7,8,9.
