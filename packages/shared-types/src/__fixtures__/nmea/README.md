# NMEA fixtures

Recorded-style NMEA 0183 logs used by the TypeScript spec and by the
Android tests (`clients/android/device/gnss`), so web and Android are
checked against the same bytes. They are synthetic (no receiver was
attached to produce them) but shaped like u-blox and Trimble output:
CRLF line endings, mixed GP and GN talkers, GSV and PUBX lines the
parser ignores, and a few damaged lines.

| File | What it holds |
| --- | --- |
| `walk-gps.nmea` | 40 s of a standalone GPS walk at 1 Hz, about 1.4 m/s toward 40 degrees, with a bad-checksum line, a truncated line and a PUBX line. Starts 2026-12-03 10:15:00 UTC. |
| `rtk-fixed.nmea` | 15 s with GST error estimates, RTK float for 3 s then RTK fixed, correction age 1.0 s, station 0042. |
| `signal-loss.nmea` | 5 s of GPS, 6 s of no-fix GGA (quality 0), then 7 s of DGPS with a station id. |
| `midnight.nmea` | Five seconds across UTC midnight, the RMC date changing from 031226 to 041226. |
