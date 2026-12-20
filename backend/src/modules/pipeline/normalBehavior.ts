import type { Knex } from 'knex';
import { localTimestamp } from '../../config/index.js';
import { logger } from '../../config/logger.js';

/** PostgreSQL aliases e = events and n = applicable normal behavior rule.
 * Keep the short, often selective fields ahead of the log body. CASE makes
 * that order explicit. Missing fields match the empty string as in JS. */
export const NORMAL_MATCH_SQL = `CASE
  WHEN n.program_pattern IS NOT NULL AND COALESCE(e.program, '') !~* n.program_pattern THEN FALSE
  WHEN n.host_pattern IS NOT NULL AND COALESCE(e.host, '') !~* n.host_pattern THEN FALSE
  ELSE e.message ~* n.pattern_regex END`;

/** Correlated form for multi-system lookups. A single-system query may
 * instead preselect its rules once and use NORMAL_MATCH_SQL directly. */
// The only role of an ignore rule is exclusion. Other policies retain both
// evidence and eligibility. Older databases and unclassified masks use ignore.
export function excludesFromAnalysis(alias: 'n' | 'normal_behavior_templates'): string {
  return `coalesce(to_jsonb(${alias})->>'attention_mode','ignore')='ignore'`;
}

export const NOT_NORMAL_SQL = `NOT EXISTS (
  SELECT 1 FROM normal_behavior_templates n
  WHERE n.enabled AND (n.system_id IS NULL OR n.system_id=e.system_id)
    AND CASE WHEN ${NORMAL_MATCH_SQL} THEN ${excludesFromAnalysis('n')} ELSE false END
)`;

/**
 * Normal Behavior Templates — regex pattern generation, matching, and loading.
 *
 * Users mark events as "normal behavior," which generates a context-aware
 * regex pattern.  Future events matching the pattern (and optional host /
 * program filters) are excluded from LLM scoring and meta-analysis,
 * reducing noise and saving tokens.
 *
 * Patterns are stored as full regex strings (anchored with ^ … $) so
 * users can express precise match conditions.
 *
 * Suggestions match the complete example including codes, quantities, levels
 * and endpoint identities. Broader patterns require an explicit operator edit.
 */

// ── Types ────────────────────────────────────────────────────

export interface NormalBehaviorTemplate {
  id: string;
  system_id: string | null;
  pattern: string;
  pattern_regex: string;
  host_pattern: string | null;
  program_pattern: string | null;
  original_message: string;
  original_event_id: string | null;
  created_by: string;
  created_at: string;
  enabled: boolean;
  notes: string | null;
}

/** Template with pre-compiled RegExp for efficient matching. */
interface CompiledTemplate extends NormalBehaviorTemplate {
  _compiledRegex: RegExp;
  _compiledHostRegex: RegExp | null;
  _compiledProgramRegex: RegExp | null;
}

/** Result returned by generateNormalPattern. */
export interface GeneratedPattern {
  pattern: string;
  host_pattern: string | null;
  program_pattern: string | null;
}

// ── Regex Helpers ────────────────────────────────────────────

/**
 * Escape regex special characters in a literal string segment.
 *
 * Characters escaped (special in POSIX ERE / JavaScript / PostgreSQL ARE):
 *   . * + ? ^ $ { } ( ) | [ ] \  /
 *
 * `/` is not syntactically special in POSIX or JS `new RegExp()`, but we
 * escape it for safety and consistency (e.g. forward-compat, readability).
 */
export function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

/**
 * An arbitrary number or token can be the only indication of a fault. Even
 * an interface name, path or hex string may encode its scope or error code.
 * Do not guess which fields are disposable, including in multiline messages.
 * Existing operator-authored expressions are never rewritten here.
 */
export function generateNormalPattern(
  message: string,
  host?: string | null,
  program?: string | null,
): GeneratedPattern {
  // A browser textarea normalizes CRLF to LF. Represent both explicitly.
  const exact = (text: string) => '^' + escapeRegex(text)
    .replace(/\r/g, '\\r').replace(/\n/g, '\\n') + '$';
  const pattern = exact(message);
  const host_pattern = host ? exact(host) : null;
  const program_pattern = program ? exact(program) : null;

  return { pattern, host_pattern, program_pattern };
}

// ── Legacy Support ───────────────────────────────────────────

/**
 * Convert a legacy wildcard pattern (using `*`) to a regex string.
 * Kept for backward compatibility with any code that still sends
 * wildcard-style patterns from the UI.
 *
 * @deprecated — patterns are now stored as regex directly.
 */
export function patternToRegex(pattern: string): string {
  const segments = pattern.split('*');
  const escaped = segments.map(escapeRegex);
  return `^${escaped.join('.*')}$`;
}

/**
 * Detect whether a pattern string is a legacy wildcard pattern (contains
 * `*` but no regex anchors) vs a modern regex pattern.
 */
export function isLegacyWildcardPattern(pattern: string): boolean {
  return pattern.includes('*') && !pattern.startsWith('^');
}

/**
 * Ensure a pattern is in regex format.  Converts legacy wildcards if needed.
 */
export function ensureRegexPattern(pattern: string): string {
  if (isLegacyWildcardPattern(pattern)) {
    return patternToRegex(pattern);
  }
  return pattern;
}

// ── Matching ─────────────────────────────────────────────────

/** Safely compile a regex string, returning null on failure. */
function safeCompileRegex(source: string, label: string, templateId: string): RegExp | null {
  if (!source) return null;
  try {
    return new RegExp(source, 'i');
  } catch {
    logger.error(
      `[${localTimestamp()}] Invalid ${label} regex in normal_behavior_template ${templateId}`,
    );
    return null;
  }
}

/** Compile a template's regexes once for efficient repeated matching. */
function compileTemplate(template: NormalBehaviorTemplate): CompiledTemplate {
  const messageRegex = safeCompileRegex(template.pattern_regex, 'message', template.id);
  return {
    ...template,
    _compiledRegex: messageRegex ?? /(?!)/, // never-match fallback
    _compiledHostRegex: template.host_pattern
      ? safeCompileRegex(template.host_pattern, 'host', template.id) ?? /(?!)/
      : null,
    _compiledProgramRegex: template.program_pattern
      ? safeCompileRegex(template.program_pattern, 'program', template.id) ?? /(?!)/
      : null,
  };
}

/**
 * Check if an event matches any active normal-behavior template.
 * Uses pre-compiled regex patterns for efficiency.
 *
 * Matching logic (all must be true for a match):
 *  1. system_id: system-specific templates only match their own system
 *  2. message: must match template.pattern_regex
 *  3. host: if template.host_pattern is set, event.host must match
 *  4. program: if template.program_pattern is set, event.program must match
 */
export function matchesNormalBehavior(
  message: string,
  compiledTemplates: CompiledTemplate[],
  eventSystemId?: string,
  eventHost?: string,
  eventProgram?: string,
): NormalBehaviorTemplate | null {
  for (const t of compiledTemplates) {
    // System-specific templates only apply to events from the same system.
    if (t.system_id && t.system_id !== eventSystemId) {
      continue;
    }

    // Message must match
    if (!t._compiledRegex.test(message)) {
      continue;
    }

    // Host filter (if template specifies one)
    if (t._compiledHostRegex) {
      const hostStr = eventHost ?? '';
      if (!t._compiledHostRegex.test(hostStr)) {
        continue;
      }
    }

    // Program filter (if template specifies one)
    if (t._compiledProgramRegex) {
      const progStr = eventProgram ?? '';
      if (!t._compiledProgramRegex.test(progStr)) {
        continue;
      }
    }

    return t;
  }
  return null;
}

// ── Loading from DB ──────────────────────────────────────────

/**
 * Load and compile all active normal-behavior templates relevant to a system.
 * Returns global templates (system_id IS NULL) plus system-specific ones.
 *
 * For score publication, lock the relevant rows in a stable order after
 * locking their systems. FOR SHARE blocks edits to non-key columns as well.
 */
export async function loadNormalBehaviorTemplates(
  db: Knex,
  systemId?: string,
  lockForSystems?: readonly string[],
): Promise<CompiledTemplate[]> {
  let query = db('normal_behavior_templates').where({ enabled: true });

  if (lockForSystems) {
    if (!db.isTransaction) throw new Error('Normal rule locks require a transaction');
    query = query.andWhere(q => q.whereNull('system_id').orWhereIn('system_id', lockForSystems))
      .orderBy('id').forShare();
  } else if (systemId) {
    query = query.andWhere(function () {
      this.whereNull('system_id').orWhere('system_id', systemId);
    });
  }

  const rows: NormalBehaviorTemplate[] = await query.select('*');
  return rows.filter((row: NormalBehaviorTemplate & { attention_mode?: string | null }) =>
    !row.attention_mode || row.attention_mode === 'ignore').map(compileTemplate);
}

/**
 * Filter events, removing those that match normal-behavior templates.
 * Returns only events that should be sent to the LLM.
 *
 * System-aware: system-specific templates only filter events from the
 * same system. Global templates (system_id IS NULL) filter all events.
 *
 * Host/program-aware: if a template specifies host_pattern or
 * program_pattern, those fields must also match.
 */
export function filterNormalBehaviorEvents<
  T extends { id: string; message: string; system_id?: string; host?: string; program?: string },
>(
  events: T[],
  templates: CompiledTemplate[],
): { filtered: T[]; excluded: T[]; excludedCount: number } {
  if (templates.length === 0) {
    return { filtered: events, excluded: [], excludedCount: 0 };
  }

  const filtered: T[] = [];
  const excluded: T[] = [];

  for (const event of events) {
    if (matchesNormalBehavior(event.message, templates, event.system_id, event.host, event.program)) {
      excluded.push(event);
    } else {
      filtered.push(event);
    }
  }

  return { filtered, excluded, excludedCount: excluded.length };
}
