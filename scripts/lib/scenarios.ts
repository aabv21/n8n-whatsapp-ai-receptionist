import { DateTime } from 'luxon';
import type { Interactive } from '../../src/nodes/build-interactive-reply.ts';
import { meetsThreshold, SIGNALS, type Scores, type Signal } from '../../src/nodes/decide-route.ts';
import type { ButtonId } from '../../src/nodes/shared/interactive.ts';

export interface TriageItem {
  text: string;
  lang: 'en' | 'es';
  expect: Partial<Record<Signal, boolean>>;
  /** Earlier messages from the same patient, which Jev reads as context. */
  recent?: string[];
}

/** The `triage-message` input for `item`. */
export function triageRequest(item: TriageItem): { text: string; recent_messages: string[] } {
  return { text: item.text, recent_messages: item.recent ?? [] };
}

export interface AccuracyRow {
  lang: 'en' | 'es';
  signal: Signal;
  correct: number;
  total: number;
}

const LANGS: readonly ('en' | 'es')[] = ['en', 'es'];

/**
 * Scores each item's asserted signals against `thresholds` with decide-route's own `>=` rule, so
 * the report can't drift from the routing it grades. A `null` score (Jev failed or answered
 * incompletely) always counts as wrong, whatever the item expects.
 */
export function triageAccuracy(items: readonly TriageItem[], scores: readonly (Scores | null)[], thresholds: Scores): AccuracyRow[] {
  const rows = new Map<string, AccuracyRow>();

  items.forEach((item, index) => {
    // eslint-disable-next-line security/detect-object-injection -- index is this loop's own array position, not user input
    const itemScores = scores[index] ?? null;
    for (const signal of SIGNALS) {
      // eslint-disable-next-line security/detect-object-injection -- signal is always one of the fixed Signal literals from SIGNALS
      const expected = item.expect[signal];
      if (expected === undefined) continue;

      const key = `${item.lang}:${signal}`;
      const row = rows.get(key) ?? { lang: item.lang, signal, correct: 0, total: 0 };
      row.total += 1;
      if (itemScores !== null && meetsThreshold(itemScores, thresholds, signal) === expected) row.correct += 1;
      rows.set(key, row);
    }
  });

  const ordered: AccuracyRow[] = [];
  for (const lang of LANGS) {
    for (const signal of SIGNALS) {
      const row = rows.get(`${lang}:${signal}`);
      if (row && row.total > 0) ordered.push(row);
    }
  }
  return ordered;
}

export interface TurnExpect {
  route?: string;
  tools_include?: string[];
  tools_exclude?: string[];
  reply_matches?: string[];
  tool_input?: { tool: string; field: string; equals: string };
  tool_output?: { tool: string; field: string; equals: unknown }[];
  /** What the reply goes out as: a list, reply buttons, or plain text (`none`). */
  interactive?: 'list' | 'button' | 'none';
}

/** A tap on the previous reply's options: a list row by position, or a reply button by id. */
export type TurnTap = { row: number } | { button: ButtonId };

export interface Scenario {
  id: string;
  phone: string;
  requires_open_tomorrow?: boolean;
  /** A turn types `text`, or taps an option of the previous reply instead. */
  turns: ({ text: string; tap?: undefined; expect: TurnExpect } | { text?: undefined; tap: TurnTap; expect: TurnExpect })[];
  after?: { patient_rows: { phone: string; count: number }[] };
}

export interface ProcessResult {
  reply: string | null;
  route: string;
  flags: Record<string, boolean>;
  tool_calls: { tool: string; input: unknown; output: unknown }[];
  /** Present on agent replies: the list or buttons to send instead of plain text, or null. */
  interactive?: Interactive | null;
}

/**
 * The message a tap sends, as `whatsapp-entry` normalizes it: the option's title as the text, with
 * its id. Null when the previous reply had no such option, so the runner reports it instead of guessing.
 */
export function tapFrom(tap: TurnTap, previous: ProcessResult | null): { text: string; reply_id: string } | null {
  const interactive = previous?.interactive ?? null;
  if (interactive === null) return null;
  if ('row' in tap) {
    if (interactive.type !== 'list') return null;
    const row = interactive.action.sections.flatMap((section) => section.rows).at(tap.row);
    return row ? { text: row.title, reply_id: row.id } : null;
  }
  if (interactive.type !== 'button') return null;
  const button = interactive.action.buttons.find((b) => b.reply.id === tap.button);
  return button ? { text: button.reply.title, reply_id: button.reply.id } : null;
}

export const BOGOTA = 'America/Bogota';
const THURSDAY = 4;

/**
 * The first `weekday` (Luxon's 1 = Monday .. 7 = Sunday) strictly after today in America/Bogota —
 * "today" there, whatever zone `now` itself was built in, since an instant converts cleanly.
 */
export function nextWeekday(now: DateTime, weekday: number): string {
  let day = now.setZone(BOGOTA).plus({ days: 1 });
  while (day.weekday !== weekday) day = day.plus({ days: 1 });
  return day.toFormat('yyyy-LL-dd');
}

/**
 * Replaces every `{{next_thursday}}` and `{{thursday_after_next}}` token inside `value`, at any depth, with that date. A JSON
 * round-trip does the deep walk, since every scenario fixture is JSON-shaped to begin with.
 */
export function resolveTokens<T>(value: T, now: DateTime): T {
  const nextThursday = DateTime.fromISO(nextWeekday(now, THURSDAY), { zone: BOGOTA });
  const serialized = JSON.stringify(value)
    .replaceAll('{{next_thursday}}', nextThursday.toFormat('yyyy-LL-dd'))
    .replaceAll('{{thursday_after_next}}', nextThursday.plus({ days: 7 }).toFormat('yyyy-LL-dd'));
  return JSON.parse(serialized) as T;
}

/** The named top-level field of a tool call's `input` or `output`, both declared as `unknown`. */
// eslint-disable-next-line security/detect-object-injection -- key names a fixture-declared top-level field, not user input
const topLevelField = (value: unknown, key: string): unknown => (typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined);

function firstCall(tool_calls: ProcessResult['tool_calls'], tool: string): ProcessResult['tool_calls'][number] | undefined {
  return tool_calls.find((call) => call.tool === tool);
}

/** One message per failed expectation in `expect`; `[]` means every one of them held. */
export function checkTurn(expect: TurnExpect, result: ProcessResult): string[] {
  const failures: string[] = [];
  const calledTools = result.tool_calls.map((call) => call.tool);

  if (expect.route !== undefined && result.route !== expect.route) {
    failures.push(`route: expected "${expect.route}", got "${result.route}"`);
  }

  if (expect.tools_include) {
    const missing = expect.tools_include.filter((tool) => !calledTools.includes(tool));
    if (missing.length > 0) failures.push(`tools_include: ${missing.join(', ')} not called`);
  }

  if (expect.tools_exclude) {
    const unexpected = expect.tools_exclude.filter((tool) => calledTools.includes(tool));
    if (unexpected.length > 0) failures.push(`tools_exclude: ${unexpected.join(', ')} was called`);
  }

  if (expect.reply_matches) {
    const reply = result.reply ?? '';
    const missed = expect.reply_matches.filter((pattern) => {
      // eslint-disable-next-line security/detect-non-literal-regexp -- patterns come from the repo's own scenario fixture file
      return !new RegExp(pattern, 'i').test(reply);
    });
    if (missed.length > 0) failures.push(`reply_matches: missing ${missed.join(', ')}`);
  }

  if (expect.tool_input) {
    const { tool, field, equals } = expect.tool_input;
    const call = firstCall(result.tool_calls, tool);
    if (!call) failures.push(`tool_input: ${tool} was not called`);
    else {
      const actual = topLevelField(call.input, field);
      if (actual !== equals) failures.push(`tool_input: ${tool}.${field} expected ${JSON.stringify(equals)}, got ${JSON.stringify(actual)}`);
    }
  }

  if (expect.interactive !== undefined) {
    const sent = result.interactive?.type ?? 'none';
    if (sent !== expect.interactive) failures.push(`interactive: expected ${expect.interactive}, got ${sent}`);
  }

  if (expect.tool_output) {
    for (const { tool, field, equals } of expect.tool_output) {
      const call = firstCall(result.tool_calls, tool);
      if (!call) {
        failures.push(`tool_output: ${tool} was not called`);
        continue;
      }
      const actual = topLevelField(call.output, field);
      if (actual !== equals) failures.push(`tool_output: ${tool}.${field} expected ${JSON.stringify(equals)}, got ${JSON.stringify(actual)}`);
    }
  }

  return failures;
}
