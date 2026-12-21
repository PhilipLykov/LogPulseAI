// Fixed, process-local counters for the existing RAM-only collector snapshot.
// No event, template, system, provider or credential data is retained here.
export const localPageStats = {
  committed: 0, linked: 0, marked: 0, cache_marked: 0, acknowledged: 0,
  unscored: 0, publication_ms: 0, longest_ms: 0,
  fallback_pages: 0, fallback_events: 0, retries: 0, aborted: 0,
  regular_combined_pages: 0, regular_combined_events: 0, regular_link_changes: 0,
  regular_saved_updates: 0, regular_acknowledged: 0, regular_publication_ms: 0,
  regular_longest_ms: 0, regular_retries: 0, regular_aborted: 0,
  removed_before_dispatch: 0, templates_removed_before_dispatch: 0,
  midpoint_passes: 0, midpoint_scored: 0, midpoint_errors: 0, midpoint_wakes: 0,
  busy_midpoint_passes: 0, busy_midpoint_scored: 0, busy_midpoint_errors: 0,
  midpoint_elapsed_ms: 0, midpoint_longest_ms: 0,
  regular_pages: 0, regular_events: 0, regular_local_marks: 0,
};
