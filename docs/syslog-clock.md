# Yearless syslog clocks at New Year

The Fluent Bit RFC 3164 parser keeps the sender's local clock in `time`. Its UTC wrapper can use the collector's current year even when the sender has already entered the next year or is still in the previous year. A bad year can put a fresh record outside the seven-day scoring horizon or send it to the future timestamp guard.

Configure the source's IANA time zone or a known fixed offset. Keep `Time_Keep On` on the yearless parser. The backend checks the retained month, day and second against the whole-second UTC wrapper before correcting the clock. For distant timestamps it considers one adjacent year only on January 1 or December 31. The configured offset must cross the year boundary back to the wrapper year. The resulting instant must agree with receipt within five minutes and the zone offset must still agree at that instant. Corrected events follow the normal delivery hash and scoring path.

An explicit sender date, validated RFC 5424 time, structured inner timestamp, unknown zone, inconsistent clock or an unrelated historical date does not qualify for this correction. An old replay outside the allowed interval cannot be dated safely from receipt alone. The separate replay path already rejects clock-dependent corrections. No change to the queue horizon or system clock is needed.

Check both the age at receipt and the age of unscored events. Compare the ingest ledger's corrected, clamped and failure counters against new rows using receipt time. Existing rows are not rewritten at deployment. For past records check source zone, receipt and event ID time, untouched scoring state, reproducibility of the original delivery digest and uniqueness of every proposed target before any repair. Changing only the event timestamp would leave an inconsistent deduplication key.

Regression tests in `backend/src/modules/ingest/normalize.test.ts` cover both directions, a fractional-hour offset, a retry across UTC midnight and timestamps that must be left alone.

## Sequenced network messages

A frame such as `<188>4521: Dec 31 22:59:23.698: %STACK-4-REDUNDANCY_LOSS: sample` is not a BSD header. Running the generic parser first can consume the counter as a month, use a day as a hostname and put the hour into the program field. The mixed syslog filter now tests RFC 5424, its invalid-header guard, the strict network header and finally the BSD parser. The network branch requires a complete clock and a percent-prefixed facility, level and mnemonic. Keep the complete event code in the message and keep PRI for severity. A numeric sequence participates in delivery identity, separate from template grouping.

The collector retains the receipt timestamp for replay and extracts `device_clock` separately. The backend uses the original collection instant as the reference for a UTC-compatible sender time. It only accepts a valid calendar date within five minutes before receipt or at most five seconds ahead, respecting a smaller future drift limit. Adjacent years are checked around midnight UTC. Unsynchronized clocks, other zones and uncorroborated dates keep the collection instant and preserve the device clock for inspection. The sender year is never taken from the date a replay is run.

The mixed TCP listener uses a bounded `net.io_timeout` of 2,100 seconds for senders that can be quiet for 30 minutes. The [Fluent Bit networking reference](https://docs.fluentbit.io/manual/administration/networking) describes the input idle limit. Idle clients can now occupy a socket longer. The dedicated RFC 5424 TCP, UDP, connection setup and HTTP output policies are unchanged. A downstream idle timeout does not count dropped records. Compare sender-side forwarding closures and resumptions, collector retries, failed retries and drops separately.

Run `python docker/fluent-bit/test-full-config.py` with the pinned local images. Verify both single- and double-digit days, marked clocks, TCP and UDP, RFC 5424 priority and existing BSD hosts. Deploy the backend first. Check `raw.device_clock`, `raw.syslog_identity.seq`, the event timestamp, message prefix and absence of numeric hours in the program field on new traffic. No historical delivery keys are recomputed as part of installing the new collector.

## Padded device headers with numbered events

Some appliances pad the field after PRI. For example, `<188> Jan  1 02:40:14 192.0.2.1 00001 ports:  first` has a space before the month. A permissive BSD parser can take an empty month, report an invalid time, and use the hour as the program. The dedicated parser requires a full wall clock, a five-digit event code and a topic. It accepts an absent host and preserves the transport address. The topic becomes the program and the original message keeps the event code. Unlike a sequence, that code can recur.

This header has no UTC offset. The collector preserves the local clock in `device_clock` and keeps the UTC collection instant as the event timestamp. The backend checks UTC agreement only for the separate percent-prefixed network format. Receiver time can differ from occurrence time for delayed packets. The usual BSD and RFC 5424 clocks and delivery policies remain in place.

## Sequenced continuations

A restart banner can span several frames. Some carry only PRI, a sequence and text. When a complete network clock and event code are absent, preserve the body after the numeric prefix, use the collection instant and route by sender. This fallback runs after the complete network parser and before BSD. A date fragment inside the text cannot become a host or a program. Two continuation lines may have the same sequence. Keep their different message bodies in the delivery hash. Evaluate sequence gaps only within a single sender session because devices can reset the counter at startup.
