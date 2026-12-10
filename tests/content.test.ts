import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { FREE_SLOT_REASONS } from '../src/nodes/compute-free-slots.ts';
import { CONFIRM_TAG, readConfirmTag } from '../src/nodes/shared/interactive.ts';
import { LANGS } from '../src/nodes/shared/locale.ts';
import { REPLY_KEYS, type Business } from '../src/nodes/types.ts';
import { CHANGE_REASONS } from '../src/nodes/plan-appointment-change.ts';
import { BOOKING_REASONS } from '../src/nodes/validate-booking.ts';

const business = JSON.parse(readFileSync('business/business.json', 'utf8')) as Business;
const kb = readFileSync('business/knowledge-base.md', 'utf8');
const prompt = readFileSync('prompts/system-prompt.md', 'utf8');
/** The body of the prompt's `## <heading>` section, up to the next heading. */
const section = (heading: string): string => prompt.split(`## ${heading}\n`)[1]?.split('\n## ')[0] ?? '';

test('services and prices are pinned', () => expect(business.services.map(({ name, price_cop }) => ({ name, price_cop }))).toEqual([
  { name: 'Initial evaluation', price_cop: 50000 },
  { name: 'Dental cleaning', price_cop: 120000 },
  { name: 'Teeth whitening', price_cop: 450000 },
  { name: 'Composite filling (per tooth)', price_cop: 150000 },
  { name: 'Orthodontic evaluation', price_cop: 80000 },
  { name: 'Dental emergency', price_cop: 100000 },
]));
test('every service has a display name in every language, the English one being its canonical name', () => {
  for (const service of business.services) {
    const shown = service.name_i18n;
    expect(shown, service.name).toBeDefined();
    if (!shown) continue;
    expect(Object.keys(shown).sort(), service.name).toEqual([...LANGS].sort());
    for (const lang of LANGS) expect(shown[lang].trim(), `${service.name}.${lang}`).not.toBe('');
    expect(shown.en, service.name).toBe(service.name);
  }
  expect(business.services.map((s) => s.name_i18n?.es)).toEqual([
    'Evaluación inicial', 'Limpieza dental', 'Blanqueamiento dental', 'Resina (por diente)', 'Valoración de ortodoncia', 'Urgencia odontológica',
  ]);
});
test('no two services share a canonical or display name, so a translated name maps back to one service', () => {
  const names = business.services.flatMap((s) => [s.name, ...Object.values(s.name_i18n ?? {})].map((n) => n.toLowerCase()));
  const perService = business.services.map((s) => new Set([s.name, ...Object.values(s.name_i18n ?? {})].map((n) => n.toLowerCase())).size);
  expect(new Set(names).size).toBe(perService.reduce((a, b) => a + b, 0));
});
test('opening hours and scheduling rules are pinned', () => {
  for (const d of ['mon', 'tue', 'wed', 'thu', 'fri'] as const) expect(business.hours[d]).toEqual(['08:00', '18:00']);
  expect(business.hours.sat).toEqual(['08:00', '13:00']);
  expect(business.hours.sun).toBeNull();
  expect([business.appointment_minutes, business.max_slots_offered, business.min_notice_minutes]).toEqual([45, 3, 60]);
  expect(business.timezone).toBe('America/Bogota');
});
test('payment methods include Nequi', () =>
  expect(business.payment_methods).toEqual(['Cash', 'Card', 'Bank transfer', 'Nequi']));
test('business identity is pinned', () => {
  expect(business.name).toBe('Cumbident');
  expect(business.address).toBe('Calle 84 # 45-20, Office 302, Barranquilla, Colombia');
});
test('knowledge base covers the FAQ topics: parking, children, insurance, and cancellations', () => {
  for (const re of [/parking/i, /free/i, /age 4/i, /insurance/i, /reimburs/i, /24 hours' notice/]) expect(kb).toMatch(re);
});
test('knowledge base leaves structured facts to business.json', () => {
  for (const re of [/Calle 84/, /\d{1,3}[.,]\d{3}/, /\bCOP\b/, /\b\d{1,2}:\d{2}\b/, /^#+ *Payments/im]) expect(kb).not.toMatch(re);
});
test('system prompt has each placeholder once, volatile ones last', () => {
  for (const p of ['<<BUSINESS>>', '<<KNOWLEDGE_BASE>>', '<<NOW>>', '<<LANGUAGE>>', '<<TRIAGE_NOTES>>']) expect(prompt.split(p)).toHaveLength(2);
  expect(prompt.indexOf('<<NOW>>')).toBeGreaterThan(prompt.indexOf('<<KNOWLEDGE_BASE>>'));
  expect(prompt.indexOf('<<LANGUAGE>>')).toBeGreaterThan(prompt.indexOf('<<KNOWLEDGE_BASE>>'));
  expect(prompt.indexOf('<<TRIAGE_NOTES>>')).toBeGreaterThan(prompt.indexOf('<<KNOWLEDGE_BASE>>'));
});
test('system prompt reads values from BUSINESS and guards other patients', () => {
  expect(prompt).not.toMatch(/up to \d|\d{1,3}[.,]\d{3}/);
  expect(prompt).toMatch(/other patients/i);
});
test('every fixed reply is written in every language, and nothing else', () => {
  expect(Object.keys(business.replies).sort()).toEqual([...REPLY_KEYS].sort());
  for (const key of REPLY_KEYS) {
    expect(Object.keys(business.replies[key]).sort(), key).toEqual([...LANGS].sort());
    for (const lang of LANGS) expect(business.replies[key][lang].trim(), `${key}.${lang}`).not.toBe('');
  }
});
test('the Spanish replies address the patient as usted, never as tú', () => {
  for (const key of REPLY_KEYS) expect(business.replies[key].es, key).not.toMatch(/(?<!\p{L})(?:tú|tu|tus|te|ti|contigo|puedes|quieres|tienes|necesitas|dime|escribe|escríbeme|espera|intenta)(?!\p{L})/iu);
});
test('the retry reply claims no team alert', () => {
  expect(business.replies.technical_issue_retry.en).toBe("Sorry, I'm having a technical issue right now. Please try again in a few minutes.");
  expect(business.replies.technical_issue_retry.en).not.toMatch(/team|notif|alert/i);
  expect(business.replies.technical_issue_retry.es).not.toMatch(/equipo|notific|avis|alert|enterad/i);
});
test('the reply-check replies are pinned, offer an evaluation, and quote no number', () => {
  expect(business.replies.medical_advice.en).toBe(
    "I can't give medical advice or recommend medicines or doses. The right next step is an initial evaluation with our dentist. Would you like me to find you a time?");
  expect(business.replies.price_check.en).toBe(
    "I can only quote the prices on Cumbident's price list, and I can't confirm discounts or other amounts. Tell me which service you're interested in and I'll give you its listed price.");
  expect(business.replies.medical_advice.en).toMatch(/evaluation/i);
  expect(business.replies.medical_advice.es).toMatch(/evaluación/i);
  expect(business.replies.price_check.es).toMatch(/lista de precios/i);
  for (const lang of LANGS) {
    for (const reply of [business.replies.medical_advice[lang], business.replies.price_check[lang]]) expect(reply).not.toMatch(/\d/);
  }
});
test('the prompt tells the agent what to do with every booking limit the tools enforce', () => {
  const errors = section('Tool errors');
  for (const reason of ['off_grid', 'too_far', 'too_many_bookings']) expect(errors).toContain(reason);
});
test('cancel and reschedule go through the tools, after confirmation, and are claimed only on ok: true', () => {
  const rule = section('Cancellations and changes');
  for (const text of ['my_appointments', 'cancel_appointment', 'reschedule_appointment', 'only after the tool returns ok: true', 'call notify_team with reason other']) {
    expect(rule, text).toContain(text);
  }
  expect(rule).toMatch(/confirm/i);
  expect(rule).toMatch(/confirmed to true[^.]*explicit yes/i);
});
test('a suppressed alert is never presented as a forwarded request', () => {
  const errors = section('Tool errors');
  expect(errors).toContain('suppressed: true');
  expect(errors).toMatch(/team already has (their|the patient's) earlier request/i);
  expect(errors).toMatch(/never say this new request was forwarded/i);
});

// The workflows' own failure reasons, besides the ones validate-booking and compute-free-slots export.
const WORKFLOW_REASONS = ['slot_taken', 'calendar_unavailable', 'sheets_unavailable', 'invalid_input'];

test('every reason a tool can return has a rule in the Tool errors section', () => {
  const errors = section('Tool errors');
  for (const reason of new Set([...BOOKING_REASONS, ...CHANGE_REASONS, ...FREE_SLOT_REASONS, ...WORKFLOW_REASONS])) expect(errors, reason).toContain(reason);
});

// A translated service or a malformed date is the model's own mistake: sending the patient away
// to "try again shortly" would fail the same way every time.
test('argument errors tell the agent to fix its own call, never to send the patient away', () => {
  const lines = section('Tool errors').split('\n');
  const line = lines.find((l) => l.includes('invalid_service')) ?? '';
  for (const reason of ['missing_field', 'invalid_datetime', 'invalid_date']) expect(line, reason).toContain(reason);
  expect(line).toMatch(/fix/i);
  expect(line).toContain("Don't ask the patient to try again later");
  // invalid_input means a phone or status the workflow itself supplied, which the model can't fix.
  expect(line).not.toContain('invalid_input');
  expect(lines.find((l) => l.includes('invalid_input'))).toMatch(/^- Any other error/);
});

test("the clinic's emergency phone is a placeholder that reads as fake", () =>
  expect(business.emergency_phone).toBe('+57 605 000 0000'));

test('blocked, rate_limited, non_text, and handed_off each end with a way forward: the emergency phone', () => {
  for (const key of ['blocked', 'rate_limited', 'non_text', 'handed_off', 'emergency_paused'] as const)
    for (const lang of LANGS) expect(business.replies[key][lang], `${key}.${lang}`).toContain(business.emergency_phone);
});

test('the first-message rule greets, names three things, and states the retention from BUSINESS', () => {
  const rule = section('First message');
  expect(rule).toContain('chat_retention_days');
  expect(rule).toContain('automated assistant');
  // An emergency comes first: the urgent guidance is answered before the greeting and the retention line.
  expect(rule).toMatch(/URGENT[^.]*first/);
  for (const thing of ['prices', 'opening hours', 'booking a visit']) expect(rule, thing).toContain(thing);
  expect(rule).not.toMatch(/\d/);
  expect(prompt.indexOf('## First message')).toBeGreaterThan(prompt.indexOf('## Identity and language'));
  expect(prompt.indexOf('## First message')).toBeLessThan(prompt.indexOf('## Knowledge limits'));
});

test('the prompt gives the emergency phone when today has no slot, and sends severe cases to the emergency room', () => {
  const notes = section('Triage notes');
  expect(notes).toContain('BUSINESS emergency_phone');
  expect(notes).toMatch(/nearest emergency room/);
});

test('change_notice_hours is 24, matching the knowledge base\'s 24 hours\' notice', () => {
  expect(business.change_notice_hours).toBe(24);
  expect(kb).toMatch(/24 hours' notice/);
});

test('the prompt asks for the exact confirm tag the reply builder strips, and explains a tapped option', () => {
  const rule = section('Buttons and lists');
  expect(rule).toContain(CONFIRM_TAG);
  expect(readConfirmTag(`Shall I book it?\n${CONFIRM_TAG}`)).toEqual({ text: 'Shall I book it?', confirm: true });
  for (const text of ['check_availability', 'a booking, a cancellation, or a move', 'very last line', 'TAPPED', 'explicit yes']) expect(rule, text).toContain(text);
  expect(prompt.indexOf('## Buttons and lists')).toBeLessThan(prompt.indexOf('## Business facts'));
});
