import type { Lang } from './locale.ts';

/**
 * Meta's limits on a WhatsApp interactive message, in characters. `body` is 1024 for both kinds:
 * reply buttons allow no more, and one number keeps a list and its buttons interchangeable.
 */
export const INTERACTIVE_LIMITS = {
  body: 1024,
  rows: 10,
  rowId: 200,
  rowTitle: 24,
  rowDescription: 72,
  listButton: 20,
  sectionTitle: 24,
  buttons: 3,
  buttonId: 256,
  buttonTitle: 20,
} as const;

/** The reply buttons under a confirmation question, by the id a tap sends back. */
export type ButtonId = 'confirm' | 'change' | 'team';

export const BUTTON_IDS: readonly ButtonId[] = ['confirm', 'change', 'team'];

/** A list row's id: `slot:` then the slot's start in the business timezone, `yyyy-MM-ddTHH:mm`. */
const SLOT_ID_PREFIX = 'slot:';
const SLOT_ID_RE = /^slot:(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})$/;

export interface InteractiveLabels {
  /** The button that opens the list. */
  listButton: string;
  /** The list's one section title. */
  section: string;
  buttons: Record<ButtonId, string>;
  /** A slot row's title, short enough for the 24-character limit in every month. */
  slotTitle: (at: DateTime) => string;
  /** A slot row's description: the full date the short title abbreviates. */
  slotDescription: (at: DateTime) => string;
}

// Fixed abbreviations, not Intl's: ICU versions disagree ("sep" or "sept."), and a title must fit 24.
const EN_WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;
const EN_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;
const ES_WEEKDAYS = ['lun', 'mar', 'mié', 'jue', 'vie', 'sáb', 'dom'] as const;
const ES_MONTHS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'] as const;

/** Luxon's weekday (1 = Monday) and month (1 = January) as a 0-based index into the tables above. */
const nth = <T>(table: readonly T[], oneBased: number): T => {
  const value = table[oneBased - 1];
  if (value === undefined) throw new Error('unreachable: a valid DateTime has a weekday and a month');
  return value;
};

export const INTERACTIVE_LABELS: Record<Lang, InteractiveLabels> = {
  en: {
    listButton: 'See times',
    section: 'Available times',
    buttons: { confirm: 'Confirm', change: 'Change', team: 'Talk to the team' },
    slotTitle: (at) => `${nth(EN_WEEKDAYS, at.weekday)}, ${nth(EN_MONTHS, at.month)} ${String(at.day)}, ${at.toFormat('h:mm')} ${at.hour < 12 ? 'AM' : 'PM'}`,
    slotDescription: (at) => at.setLocale('en-US').toFormat('EEEE, MMMM d, yyyy'),
  },
  es: {
    listButton: 'Ver horarios',
    section: 'Horarios disponibles',
    buttons: { confirm: 'Confirmar', change: 'Cambiar', team: 'Hablar con el equipo' },
    // Spanish writes 12-hour times as "8:00 a. m." (the same form as the booking confirmations).
    slotTitle: (at) => `${nth(ES_WEEKDAYS, at.weekday)} ${String(at.day)} ${nth(ES_MONTHS, at.month)}, ${at.toFormat('h:mm')} ${at.hour < 12 ? 'a. m.' : 'p. m.'}`,
    slotDescription: (at) => at.setLocale('es-CO').toFormat("EEEE d 'de' MMMM 'de' yyyy"),
  },
};

/**
 * `text` as it fits in `max` characters, counted in UTF-16 units, which is never less than the
 * code-point count Meta may use. A longer text ends with an ellipsis, and never in half an emoji.
 */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  let kept = '';
  for (const char of text) {
    if (kept.length + char.length > max - 1) break;
    kept += char;
  }
  return `${kept}…`;
}

/** The tag the system prompt asks the agent to end a confirmation question with. */
export const CONFIRM_TAG = '[[confirm]]';

// Only a tag that ends the reply counts, in any case, with spaces inside the brackets or in Spanish.
// Removing one from the middle would join the text around it after the reply check had read it apart,
// so a tag anywhere else stays as written and the check reads exactly what is sent.
const CONFIRM_TAG_RE = /\[\[\s*confirm(?:ar)?\s*\]\]\s*$/iu;

/**
 * `text` without the confirm tag that ends it, and whether it carried one. Text that doesn't end in
 * the tag comes back exactly as written, including a tag anywhere else.
 */
export function readConfirmTag(text: string): { text: string; confirm: boolean } {
  const match = CONFIRM_TAG_RE.exec(text);
  return match ? { text: text.slice(0, match.index).trimEnd(), confirm: true } : { text, confirm: false };
}

/** `text` without the confirm tag, as the team should read the assistant's own replies. */
export function stripConfirmTag(text: string): string {
  return readConfirmTag(text).text;
}

/** The id a slot row carries: its start, read in the business timezone. */
export function slotId(start: DateTime): string {
  return `${SLOT_ID_PREFIX}${start.toFormat("yyyy-LL-dd'T'HH:mm")}`;
}

export type Tap = { kind: 'slot'; date: string; time: string } | { kind: 'button'; id: ButtonId };

/**
 * A tapped option, read only from the id formats these replies send: a slot row's `slot:` id with a
 * real date and time, or one of the three button ids. Anything else, which only a forged reply can
 * carry, is null, so no patient-controlled text ever reaches the system prompt through a tap.
 */
export function parseTapId(id: unknown): Tap | null {
  if (typeof id !== 'string') return null;
  if ((BUTTON_IDS as readonly string[]).includes(id)) return { kind: 'button', id: id as ButtonId };
  const match = SLOT_ID_RE.exec(id);
  if (!match) return null;
  const [, date = '', time = ''] = match;
  const at = DateTime.fromFormat(`${date} ${time}`, 'yyyy-LL-dd HH:mm');
  return at.isValid ? { kind: 'slot', date, time } : null;
}

// NOTE: the tap carries no link to the message its button was under, so a Confirm tapped on an older
// message reads as a yes to the latest question. Ceiling: a stale tap confirms what the agent asked last
// (a cancel still needs its own rules to pass). Upgrade: keep the wamid "Send interactive reply" gets
// back and compare it with the tap's context.id.
const BUTTON_NOTES: Record<ButtonId, string> = {
  confirm:
    'TAPPED: The patient tapped Confirm: an explicit yes to what your last message asked them to confirm. If it asked nothing, ask what they want to confirm.',
  change: 'TAPPED: The patient tapped Change: they want something different from what your last message proposed. Ask what they would like to change.',
  team: 'TAPPED: The patient tapped Talk to the team: they are asking for a person.',
};

/** The system prompt's note for a tapped option, or null when `replyId` is no option these replies send. */
export function tapNote(replyId: unknown): string | null {
  const tap = parseTapId(replyId);
  if (tap === null) return null;
  if (tap.kind === 'slot') {
    return `TAPPED: The patient tapped the slot on ${tap.date} at ${tap.time} in the list you sent. Treat it as their choice of that day and time.`;
  }
  return BUTTON_NOTES[tap.id];
}
