import type { ToolCall } from './collect-tool-calls.ts';
import { detectLanguage } from './shared/detect-language.ts';
import { BUTTON_IDS, clip, INTERACTIVE_LABELS, INTERACTIVE_LIMITS, slotId, type ButtonId } from './shared/interactive.ts';
import { normalizeLocale, pick, type Lang } from './shared/locale.ts';
import {
  BOOK_APPOINTMENT_TOOL,
  CANCEL_APPOINTMENT_TOOL,
  CHECK_AVAILABILITY_TOOL,
  RESCHEDULE_APPOINTMENT_TOOL,
  toolResults,
} from './shared/tool-results.ts';
import type { Business } from './types.ts';

export interface InteractiveReplyInput {
  /** The reply exactly as `Check reply` checked it; this module never edits it. */
  reply: string;
  /** `Check reply`'s flags; `reply_replaced` means the reply is a fixed one, which gets no buttons. */
  flags: Record<string, boolean>;
  /** `Check reply` found the confirm tag ending the reply, and removed it before its checks. */
  confirm: boolean;
  tool_calls: ToolCall[];
  business: Business;
  /** The message's language from `Resolve language`, used when the reply's own language can't be told. */
  lang: Lang;
}

export interface ListRow {
  id: string;
  title: string;
  description: string;
}

/** WhatsApp Cloud API `interactive` objects: the part of the message body this module decides. */
export type Interactive =
  | { type: 'list'; body: { text: string }; action: { button: string; sections: { title: string; rows: ListRow[] }[] } }
  | { type: 'button'; body: { text: string }; action: { buttons: { type: 'reply'; reply: { id: ButtonId; title: string } }[] } };

export interface InteractiveReply {
  reply: string;
  flags: Record<string, boolean>;
  /** The interactive message to send instead of `reply` as text, or null to send `reply` as text. */
  interactive: Interactive | null;
}

const CHANGE_TOOLS: readonly string[] = [BOOK_APPOINTMENT_TOOL, RESCHEDULE_APPOINTMENT_TOOL, CANCEL_APPOINTMENT_TOOL];

const field = (value: unknown, key: string): unknown =>
  // eslint-disable-next-line security/detect-object-injection -- key is one of the fixed tool input names below
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined;

/**
 * The slot id of every booking or move this turn that came back `slot_taken`: the day and time the
 * agent asked for (`date` and `time` to book, `new_date` and `new_time` to move), in the business timezone.
 */
function takenSlots(toolCalls: readonly ToolCall[], zone: string): Set<string> {
  const taken = new Set<string>();
  for (const call of toolCalls) {
    if (field(call.output, 'reason') !== 'slot_taken') continue;
    const move = call.tool === RESCHEDULE_APPOINTMENT_TOOL;
    const date = field(call.input, move ? 'new_date' : 'date');
    const time = field(call.input, move ? 'new_time' : 'time');
    if (typeof date !== 'string' || typeof time !== 'string') continue;
    const at = DateTime.fromFormat(`${date} ${time}`, 'yyyy-LL-dd H:mm', { zone });
    if (at.isValid) taken.add(slotId(at));
  }
  return taken;
}

/**
 * The slots to offer: those `check_availability` returned after this turn's last booking, move or
 * cancel attempt, whatever it returned, since the reply after an attempt is about that attempt.
 * In the business timezone, in time order, each once, and never one an attempt this turn found
 * taken. Null when one can't be read: a list with a slot missing would offer less than the reply
 * says, so the reply goes as text instead.
 */
function offeredSlots(toolCalls: readonly ToolCall[], zone: string): DateTime[] | null {
  let lastAttempt = -1;
  toolCalls.forEach((call, index) => {
    if (CHANGE_TOOLS.includes(call.tool)) lastAttempt = index;
  });
  const taken = takenSlots(toolCalls, zone);
  const starts = new Map<string, DateTime>();
  for (const result of toolResults(toolCalls.slice(lastAttempt + 1), CHECK_AVAILABILITY_TOOL)) {
    if (result.ok !== true || !Array.isArray(result.slots)) continue;
    for (const slot of result.slots as unknown[]) {
      const start = field(slot, 'start');
      if (typeof start !== 'string') return null;
      const at = DateTime.fromISO(start, { setZone: true }).setZone(zone);
      if (!at.isValid) return null;
      if (!taken.has(slotId(at))) starts.set(slotId(at), at);
    }
  }
  return [...starts.values()].sort((a, b) => a.toMillis() - b.toMillis());
}

/** True when the reply body and every label are within Meta's limits; anything else goes as plain text. */
function withinLimits(interactive: Interactive): boolean {
  const { body } = interactive;
  if (body.text.trim() === '' || body.text.length > INTERACTIVE_LIMITS.body) return false;
  if (interactive.type === 'button') {
    const { buttons } = interactive.action;
    return (
      buttons.length >= 1 &&
      buttons.length <= INTERACTIVE_LIMITS.buttons &&
      new Set(buttons.map((b) => b.reply.id)).size === buttons.length &&
      buttons.every((b) => b.reply.title.trim() !== '' && b.reply.title.length <= INTERACTIVE_LIMITS.buttonTitle && b.reply.id.length <= INTERACTIVE_LIMITS.buttonId)
    );
  }
  const { button, sections } = interactive.action;
  const rows = sections.flatMap((section) => section.rows);
  return (
    button.trim() !== '' &&
    button.length <= INTERACTIVE_LIMITS.listButton &&
    sections.every((section) => section.title.length <= INTERACTIVE_LIMITS.sectionTitle) &&
    rows.length >= 1 &&
    rows.length <= INTERACTIVE_LIMITS.rows &&
    new Set(rows.map((row) => row.id)).size === rows.length &&
    rows.every(
      (row) =>
        row.id.length <= INTERACTIVE_LIMITS.rowId &&
        row.title.trim() !== '' &&
        row.title.length <= INTERACTIVE_LIMITS.rowTitle &&
        row.description.length <= INTERACTIVE_LIMITS.rowDescription,
    )
  );
}

/**
 * Shapes the checked reply for WhatsApp, without changing a character of it. A reply `Check reply`
 * marked as a confirmation question gets three reply buttons (confirm, change, talk to the team);
 * otherwise slots `check_availability` returned after the turn's last booking or change attempt
 * become a list, one row per slot, built from the tool's own output and never from the reply's
 * text. The buttons win over a list, since a move
 * checks availability in the same turn it asks to confirm. Labels follow the reply's language, else
 * the message's. A replaced reply, an empty or over-long body, or anything past Meta's limits gets
 * no interactive message, and the reply goes as plain text.
 */
export function run(input: InteractiveReplyInput): InteractiveReply {
  const { business, flags, confirm, reply: text } = input;
  const lang = detectLanguage(text) ?? normalizeLocale(input.lang) ?? 'en';
  if (text.trim() === '') return { reply: pick(business.replies.technical_issue_retry, lang), flags, interactive: null };
  if (flags.reply_replaced === true) return { reply: text, flags, interactive: null };

  const labels = pick(INTERACTIVE_LABELS, lang);
  let interactive: Interactive | null = null;
  if (confirm) {
    const buttons = BUTTON_IDS.map((id) => {
      // eslint-disable-next-line security/detect-object-injection -- id is one of the fixed BUTTON_IDS
      const title = labels.buttons[id];
      return { type: 'reply' as const, reply: { id, title } };
    });
    interactive = { type: 'button', body: { text }, action: { buttons } };
  } else {
    const slots = offeredSlots(input.tool_calls, business.timezone);
    if (slots !== null && slots.length > 0) {
      const rows = slots.map((at) => ({
        id: slotId(at),
        title: clip(labels.slotTitle(at), INTERACTIVE_LIMITS.rowTitle),
        description: clip(labels.slotDescription(at), INTERACTIVE_LIMITS.rowDescription),
      }));
      interactive = { type: 'list', body: { text }, action: { button: labels.listButton, sections: [{ title: labels.section, rows }] } };
    }
  }
  return { reply: text, flags, interactive: interactive !== null && withinLimits(interactive) ? interactive : null };
}
