// Fixed, process-local counters for the existing RAM-only collector snapshot.
// No event, template, system, provider or credential data is retained here.
export const localPageStats = {
  adaptive_reviewed: 0, adaptive_learned: 0, adaptive_blocked: 0, adaptive_published: 0,
  quota_passes: 0, quota_errors: 0, quota_ms: 0, quota_excluded: 0,
  quota_cache: 0, quota_direct: 0, quota_linked_pending: 0, quota_older: 0,
  cache_published: 0, numeric_cache_published: 0, direct_published: 0,
  sent_groups: 0, sent_events: 0, sent_numeric_groups: 0, sent_numeric_events: 0,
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
