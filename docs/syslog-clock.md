# Yearless syslog clocks at New Year

The Fluent Bit RFC 3164 parser keeps the sender's local clock in `time`. Its UTC wrapper can use the collector's current year even when the sender has already entered the next year or is still in the previous year. A bad year can put a fresh record outside the seven-day scoring horizon or send it to the future timestamp guard.

Configure the source's IANA time zone or a known fixed offset. Keep `Time_Keep On` on the yearless parser. The backend checks the retained month, day and second against the whole-second UTC wrapper before correcting the clock. For distant timestamps it considers one adjacent year only on January 1 or December 31. The configured offset must cross the year boundary back to the wrapper year. The resulting instant must agree with receipt within five minutes and the zone offset must still agree at that instant. Corrected events follow the normal delivery hash and scoring path.

An explicit sender date, validated RFC 5424 time, structured inner timestamp, unknown zone, inconsistent clock or an unrelated historical date does not qualify for this correction. An old replay outside the allowed interval cannot be dated safely from receipt alone. The separate replay path already rejects clock-dependent corrections. No change to the queue horizon or system clock is needed.

Check both the age at receipt and the age of unscored events. Compare the ingest ledger's corrected, clamped and failure counters against new rows using receipt time. Existing rows are not rewritten at deployment. For past records check source zone, receipt and event ID time, untouched scoring state, reproducibility of the original delivery digest and uniqueness of every proposed target before any repair. Changing only the event timestamp would leave an inconsistent deduplication key.

Regression tests in `backend/src/modules/ingest/normalize.test.ts` cover both directions, a fractional-hour offset, a retry across UTC midnight and timestamps that must be left alone.
