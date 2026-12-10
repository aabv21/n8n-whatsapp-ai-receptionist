import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { run, type InteractiveReplyInput } from '../../src/nodes/build-interactive-reply.ts';
import type { ToolCall } from '../../src/nodes/collect-tool-calls.ts';
import type { Business } from '../../src/nodes/types.ts';

const business = JSON.parse(readFileSync('business/business.json', 'utf8')) as Business;

const slot = (start: string, end: string, label: string): { start: string; end: string; label: string } => ({ start, end, label });
const THURSDAY = [
  slot('2026-12-10T08:00:00.000-05:00', '2026-12-10T08:45:00.000-05:00', '08:00'),
  slot('2026-12-10T08:45:00.000-05:00', '2026-12-10T09:30:00.000-05:00', '08:45'),
  slot('2026-12-10T09:30:00.000-05:00', '2026-12-10T10:15:00.000-05:00', '09:30'),
];
const FRIDAY = [
  slot('2026-12-11T14:00:00.000-05:00', '2026-12-11T14:45:00.000-05:00', '14:00'),
  slot('2026-12-11T14:45:00.000-05:00', '2026-12-11T15:30:00.000-05:00', '14:45'),
];
const availability = (date: string, slots: unknown[]): ToolCall => ({ tool: 'check_availability', input: { date }, output: { ok: true, date, slots } });

const EN_OFFER = 'Here are the times on Thursday, December 10: 8:00, 8:45 and 9:30. Which one works for you?';
const ES_OFFER = 'Estos son los horarios del jueves 10 de diciembre: 8:00, 8:45 y 9:30. ¿Cuál le sirve?';

const input = (overrides: Partial<InteractiveReplyInput>): InteractiveReplyInput => ({
  reply: EN_OFFER,
  flags: { triage_failed: false, reply_replaced: false },
  confirm: false,
  tool_calls: [],
  business,
  lang: 'en',
  ...overrides,
});

test('a reply with no slots this turn and no confirm tag stays plain text, unchanged', () => {
  const result = run(input({ reply: 'We open at 8:00.', tool_calls: [{ tool: 'upsert_patient', input: {}, output: { ok: true } }] }));
  expect(result).toEqual({ reply: 'We open at 8:00.', flags: { triage_failed: false, reply_replaced: false }, interactive: null });
});

test('slots from check_availability become an English list, one row per slot, in slot order', () => {
  const result = run(input({ tool_calls: [availability('2026-12-10', THURSDAY)] }));
  expect(result.reply).toBe(EN_OFFER);
  expect(result.interactive).toEqual({
    type: 'list',
    body: { text: EN_OFFER },
    action: {
      button: 'See times',
      sections: [
        {
          title: 'Available times',
          rows: [
            { id: 'slot:2026-12-10T08:00', title: 'Thu, Dec 10, 8:00 AM', description: 'Thursday, December 10, 2026' },
            { id: 'slot:2026-12-10T08:45', title: 'Thu, Dec 10, 8:45 AM', description: 'Thursday, December 10, 2026' },
            { id: 'slot:2026-12-10T09:30', title: 'Thu, Dec 10, 9:30 AM', description: 'Thursday, December 10, 2026' },
          ],
        },
      ],
    },
  });
});

test('a Spanish reply gets a Spanish list, whatever language the message resolved to', () => {
  const result = run(input({ reply: ES_OFFER, lang: 'en', tool_calls: [availability('2026-12-10', THURSDAY)] }));
  expect(result.interactive).toMatchObject({
    type: 'list',
    body: { text: ES_OFFER },
    action: {
      button: 'Ver horarios',
      sections: [{ title: 'Horarios disponibles', rows: [{ id: 'slot:2026-12-10T08:00', title: 'jue 10 dic, 8:00 a. m.', description: 'jueves 10 de diciembre de 2026' }, {}, {}] }],
    },
  });
});

test("a reply whose language can't be told uses the message's language, and an unsupported one English", () => {
  const rows = (lang: string): unknown => {
    const result = run(input({ reply: '8:00 · 8:45 · 9:30', lang: lang as 'en', tool_calls: [availability('2026-12-10', THURSDAY)] }));
    return result.interactive?.type === 'list' ? result.interactive.action.button : null;
  };
  expect(rows('es')).toBe('Ver horarios');
  expect(rows('en')).toBe('See times');
  expect(rows('fr')).toBe('See times');
});

test('slots from several days are merged in time order, each slot once', () => {
  const result = run(input({ tool_calls: [availability('2026-12-11', FRIDAY), availability('2026-12-10', THURSDAY), availability('2026-12-10', THURSDAY)] }));
  expect(result.interactive?.type === 'list' ? result.interactive.action.sections[0]?.rows.map((r) => r.id) : null).toEqual([
    'slot:2026-12-10T08:00', 'slot:2026-12-10T08:45', 'slot:2026-12-10T09:30', 'slot:2026-12-11T14:00', 'slot:2026-12-11T14:45',
  ]);
});

test('more than 10 slots is over the list limit, so the reply goes as plain text', () => {
  const many = Array.from({ length: 11 }, (_, i) => {
    const start = DateTime.fromISO('2026-12-10T08:00:00.000-05:00', { setZone: true }).plus({ minutes: 45 * i });
    return slot(start.toISO() ?? '', start.plus({ minutes: 45 }).toISO() ?? '', start.toFormat('HH:mm'));
  });
  expect(run(input({ tool_calls: [availability('2026-12-10', many)] })).interactive).toBeNull();
  expect(run(input({ tool_calls: [availability('2026-12-10', many.slice(0, 10))] })).interactive?.type).toBe('list');
});

const rows = (tool_calls: ToolCall[]): string[] | null => {
  const { interactive } = run(input({ tool_calls }));
  return interactive?.type === 'list' ? interactive.action.sections.flatMap((section) => section.rows.map((row) => row.id)) : null;
};
const CHANGE_TOOLS = ['book_appointment', 'reschedule_appointment', 'cancel_appointment'];

// The reply after a booking or change attempt is about that attempt: done, refused or raced. Slots
// found before it no longer answer the patient, so only availability checked after it counts.
test('only availability checked after the last booking, move or cancel attempt makes a list, whatever that attempt returned', () => {
  for (const tool of CHANGE_TOOLS) {
    const done: ToolCall = { tool, input: {}, output: { ok: true, start: THURSDAY[0]?.start, service: 'Dental cleaning' } };
    expect(rows([availability('2026-12-10', THURSDAY), done]), `${tool} done`).toBeNull();
    for (const reason of ['too_many_bookings', 'too_late_to_change', 'slot_taken', 'calendar_unavailable']) {
      const refused: ToolCall = { tool, input: {}, output: { ok: false, reason } };
      expect(rows([availability('2026-12-10', THURSDAY), refused]), `${tool} ${reason}`).toBeNull();
    }
  }
  const done: ToolCall = { tool: 'book_appointment', input: {}, output: { ok: true, start: THURSDAY[0]?.start, service: 'Dental cleaning' } };
  expect(rows([availability('2026-12-10', THURSDAY), done, availability('2026-12-11', FRIDAY)])).toEqual(['slot:2026-12-11T14:00', 'slot:2026-12-11T14:45']);
});

test('a slot an attempt this turn found taken is never offered, even when a later check still lists it', () => {
  const taken: ToolCall = { tool: 'book_appointment', input: { date: '2026-12-10', time: '08:00' }, output: { ok: false, reason: 'slot_taken' } };
  expect(rows([availability('2026-12-10', THURSDAY), taken, availability('2026-12-10', THURSDAY)])).toEqual(['slot:2026-12-10T08:45', 'slot:2026-12-10T09:30']);
  const moveTaken: ToolCall = { tool: 'reschedule_appointment', input: { date: '2026-12-09', time: '10:00', new_date: '2026-12-10', new_time: '08:45' }, output: { ok: false, reason: 'slot_taken' } };
  expect(rows([moveTaken, availability('2026-12-10', THURSDAY)])).toEqual(['slot:2026-12-10T08:00', 'slot:2026-12-10T09:30']);
});

test('no list when availability found nothing or answered in a shape it cannot read', () => {
  const none: ToolCall = { tool: 'check_availability', input: { date: '2026-12-13' }, output: { ok: false, reason: 'closed' } };
  expect(run(input({ tool_calls: [none] })).interactive).toBeNull();
  const unread: ToolCall = { tool: 'check_availability', input: {}, output: '[{"ok":true}]' };
  expect(run(input({ tool_calls: [unread] })).interactive).toBeNull();
});

test('a slot the builder cannot read makes the whole list fall back to plain text', () => {
  for (const bad of [{ start: 'not a date', end: '', label: '' }, { label: '08:00' }, null, 'slot']) {
    expect(run(input({ tool_calls: [availability('2026-12-10', [...THURSDAY, bad])] })).interactive, JSON.stringify(bad)).toBeNull();
  }
});

test('a confirmation question gets the three buttons, in English, around the reply exactly as checked', () => {
  const result = run(input({ reply: 'Shall I book a Dental cleaning on Thursday, December 10 at 8:00 AM?', confirm: true }));
  expect(result.reply).toBe('Shall I book a Dental cleaning on Thursday, December 10 at 8:00 AM?');
  expect(result.interactive).toEqual({
    type: 'button',
    body: { text: 'Shall I book a Dental cleaning on Thursday, December 10 at 8:00 AM?' },
    action: {
      buttons: [
        { type: 'reply', reply: { id: 'confirm', title: 'Confirm' } },
        { type: 'reply', reply: { id: 'change', title: 'Change' } },
        { type: 'reply', reply: { id: 'team', title: 'Talk to the team' } },
      ],
    },
  });
});

test('a Spanish confirmation question gets Spanish buttons', () => {
  const result = run(input({ reply: '¿Le cancelo la cita del jueves 10 de diciembre a las 8:00 a. m.?', confirm: true, lang: 'en' }));
  expect(result.reply).toBe('¿Le cancelo la cita del jueves 10 de diciembre a las 8:00 a. m.?');
  expect(result.interactive?.type === 'button' ? result.interactive.action.buttons.map((b) => b.reply.title) : null).toEqual(['Confirmar', 'Cambiar', 'Hablar con el equipo']);
});

test('a confirmation question wins over slots found in the same turn', () => {
  const result = run(input({ reply: 'Shall I move it to Thursday at 8:00 AM?', confirm: true, tool_calls: [availability('2026-12-10', THURSDAY)] }));
  expect(result.interactive?.type).toBe('button');
});

test('a reply the reply check replaced never gets buttons or a list', () => {
  const flags = { triage_failed: false, reply_replaced: true };
  expect(run(input({ reply: business.replies.price_check.en, flags, tool_calls: [availability('2026-12-10', THURSDAY)] }))).toEqual({
    reply: business.replies.price_check.en,
    flags,
    interactive: null,
  });
  expect(run(input({ reply: business.replies.medical_advice.en, confirm: true, flags }))).toEqual({ reply: business.replies.medical_advice.en, flags, interactive: null });
});

test('a body over 1024 characters goes as plain text, whole, and one at the limit still gets its list', () => {
  const atLimit = `${'a'.repeat(1022)}😀`;
  expect(atLimit.length).toBe(1024);
  expect(run(input({ reply: atLimit, tool_calls: [availability('2026-12-10', THURSDAY)] })).interactive?.type).toBe('list');
  const over = `${'a'.repeat(1023)}😀`;
  expect(run(input({ reply: over, tool_calls: [availability('2026-12-10', THURSDAY)] }))).toMatchObject({ reply: over, interactive: null });
  expect(run(input({ reply: over, confirm: true }))).toMatchObject({ reply: over, interactive: null });
});

test('a reply that was only the tag becomes the fixed retry reply instead of an empty message', () => {
  expect(run(input({ reply: '', confirm: true, lang: 'es' }))).toMatchObject({ reply: business.replies.technical_issue_retry.es, interactive: null });
  expect(run(input({ reply: ' \n', confirm: true, lang: 'en' }))).toMatchObject({ reply: business.replies.technical_issue_retry.en, interactive: null });
});

test('the builder never edits the checked text: what it sends is byte for byte what the reply check read', () => {
  for (const reply of ['Toma 500 [[confirm]]mg.', 'Shall I book it? [[confirm]]', `${EN_OFFER}\n`]) {
    expect(run(input({ reply })).reply, reply).toBe(reply);
    expect(run(input({ reply, confirm: true })).interactive?.body.text, reply).toBe(reply);
  }
});

test("every row's id, title and description stay within Meta's limits", () => {
  const result = run(input({ tool_calls: [availability('2026-12-10', THURSDAY)] }));
  const rows = result.interactive?.type === 'list' ? result.interactive.action.sections[0]?.rows ?? [] : [];
  for (const row of rows) {
    expect(row.title.length).toBeLessThanOrEqual(24);
    expect(row.description.length).toBeLessThanOrEqual(72);
    expect(row.id.length).toBeLessThanOrEqual(200);
  }
});
