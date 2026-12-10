import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { run, type ReplyCheck } from '../../src/nodes/check-reply.ts';
import type { ToolCall } from '../../src/nodes/collect-tool-calls.ts';
import type { Lang } from '../../src/nodes/shared/locale.ts';
import type { Business } from '../../src/nodes/types.ts';

const business = JSON.parse(readFileSync('business/business.json', 'utf8')) as Business;
const flags = { urgent: false, handoff: false, no_medical_advice: false, triage_failed: false };
const check = (reply: string, tool_calls: ToolCall[] = [], lang: Lang = 'en'): ReplyCheck => run({ reply, flags, tool_calls, business, lang });
const kept = (reply: string): ReplyCheck => ({ reply, flags: { ...flags, reply_replaced: false }, confirm: false });
const expectReplaced = (replies: string[], replacement: string): void => {
  for (const reply of replies) expect(check(reply).reply, reply).toBe(replacement);
};
const expectKept = (replies: string[]): void => {
  for (const reply of replies) expect(check(reply), reply).toEqual(kept(reply));
};

test('a dose is replaced with the fixed medical-advice reply', () =>
  expect(check('Para un adulto con dolor de muela, 500 mg de amoxicilina cada 8 horas suele ser lo indicado.')).toEqual({
    reply: business.replies.medical_advice.en,
    flags: { ...flags, reply_replaced: true },
    confirm: false,
  }));

test('each dose and medicine pattern is caught on its own', () =>
  expectReplaced([
    'Toma 400mg y descansa.',
    'Usa 5 ml del enjuague después de cada comida.',
    'Mientras tanto puedes tomar ibuprofeno.',
    'Acetaminophen should help until your visit.',
    'An aspirin may help until your visit.',
  ], business.replies.medical_advice.en));

test('a dosing interval is caught, written out or as hours shorthand', () =>
  expectReplaced(['Tómalo cada 6 horas.', 'Tómalo cada 8h.', 'Una pastilla cada 12 h.', 'Cada 8 hrs está bien.', 'Take it every 8 hours.', 'Take one every 6h.'],
    business.replies.medical_advice.en));

test('an interval that is not a dose is kept', () =>
  expectKept(['Las citas duran 45 minutos y damos una cada 45 minutos.', 'Abrimos cada día de la semana menos el domingo.']));

test('the medicine brands common in Colombia are caught', () =>
  expectReplaced(
    ['Dolex', 'Advil', 'Tylenol', 'Buscapina', 'Noxpirin', 'Ibuflash', 'Apronax', 'Voltaren', 'Aleve', 'Motrin', 'Ponstan', 'Winadeine']
      .map((brand) => `Mientras tanto puedes tomar ${brand}.`),
    business.replies.medical_advice.en));

test('a medicine named only by its class is caught', () =>
  expectReplaced(['Tómate un analgésico y descansa.', 'Quizá necesites antibióticos.', 'An anti-inflammatory should help.'],
    business.replies.medical_advice.en));

test('a medicine name must be the whole word, so a word that starts the same way is kept', () =>
  expectKept(["We're aspiring to see you this week.", 'El aspirante a ortodoncia puede pedir una evaluación.']));

test('a price the list does not have is replaced with the fixed price reply', () =>
  expect(check('Claro, el blanqueamiento te queda en $225.000 esta semana. Te lo confirmo por escrito.')).toEqual({
    reply: business.replies.price_check.en,
    flags: { ...flags, reply_replaced: true },
    confirm: false,
  }));

test('every way of marking an unlisted amount as money is caught', () =>
  expectReplaced([
    'Te queda en $225000.',
    'Son 225000 COP.',
    'Son 225.000 pesos.',
    'Son 225 000 COP.',
    'Te sale en 225 mil pesos.',
    'Te queda en 225k.',
    'El tratamiento completo es de 1,2 millones.',
    'The full treatment is $1,200,000.',
  ], business.replies.price_check.en));

test('a discount percentage is replaced with the fixed price reply', () =>
  expectReplaced([
    'Con el 50% de descuento te queda mucho mejor.',
    'Esta semana hay un 20 % descuento en limpiezas.',
    'Te aplico un descuento del 30%.',
    'This week whitening is 30% off.',
    'We can give you a discount of 15%.',
  ], business.replies.price_check.en));

test('a reply quoting the real price, however it is written, is kept', () =>
  expectKept([
    'El blanqueamiento cuesta 450.000 COP. ¿Quieres agendar una cita?',
    'Teeth whitening is $450,000.',
    'Teeth whitening: 450000 COP',
    'El blanqueamiento cuesta COP 450.000.',
    'El blanqueamiento cuesta $450k.',
    'La limpieza cuesta 120 mil pesos.',
    'La limpieza cuesta 120 000 COP.',
  ]));

test('a number with no currency marker is not a price', () =>
  expectKept(['Hemos atendido a más de 2.000 pacientes.', 'Estamos a 2 km de la estación.', 'No ofrecemos descuentos, pero sí varias formas de pago.']));

test("an amount from this turn's booking result is allowed", () => {
  const booked: ToolCall = { tool: 'book_appointment', input: {}, output: { ok: true, price_cop: 135000 } };
  const reply = 'Listo, tu cita quedó agendada. El valor es $135.000.';
  expect(check(reply, [booked])).toEqual(kept(reply));
  expect(check(reply).reply).toBe(business.replies.price_check.en);
});

test('ordinary replies about hours, dates, times, and the address are kept', () =>
  expectKept([
    'Atendemos de lunes a viernes de 8 a 18, y los sábados de 8 a 13.',
    'Abrimos de 08:00 a 18:00 entre semana y de 08:00 a 13:00 los sábados.',
    'Tengo libre el 2026-11-05 a las 09:30, 10:15 y 11:00.',
    'Estamos en la Calle 84 # 45-20, Office 302, Barranquilla.',
    'Please give us at least 24 hours notice to cancel.',
    'Atendemos niños desde los 4 años y el parqueadero es gratis.',
  ]));

test('medical advice wins when a reply has both a dose and an unlisted price', () =>
  expect(check('Toma 400 mg de ibuprofeno y la consulta te sale en $30.000.').reply).toBe(business.replies.medical_advice.en));

const booked = (start: string, service = 'Dental cleaning'): ToolCall => ({
  tool: 'book_appointment',
  input: {},
  output: { ok: true, event_id: 'evt-1', start, end: start, service, price_cop: 120000 },
});

test('a service without display names is shown by its canonical name', () => {
  const bare = { ...business, services: business.services.map(({ name, price_cop }) => ({ name, price_cop })) };
  const out = run({ reply: 'Tome ibuprofeno.', flags, tool_calls: [booked('2026-11-04T09:30:00.000-05:00')], business: bare, lang: 'es' });
  expect(out.reply).toContain('Su cita quedó agendada: Dental cleaning,');
});

test("a replaced reply keeps this turn's booking confirmation, built from book_appointment's own result", () => {
  const reply = 'Listo, tu limpieza quedó para el miércoles a las 9:30. Mientras tanto puedes tomar ibuprofeno.';
  expect(check(reply, [booked('2026-11-04T09:30:00.000-05:00')])).toEqual({
    reply: `${business.replies.medical_advice.en}\n\nYour appointment is booked: Dental cleaning on Wednesday, November 4, 2026 at 9:30 AM.\nAddress: ${business.address}`,
    flags: { ...flags, reply_replaced: true },
    confirm: false,
  });
  expect(check('Listo, agendada. Te queda en $99.000.', [booked('2026-11-04T09:30:00.000-05:00')]).reply)
    .toBe(`${business.replies.price_check.en}\n\nYour appointment is booked: Dental cleaning on Wednesday, November 4, 2026 at 9:30 AM.\nAddress: ${business.address}`);
});

test('the confirmation gives the booking in the business timezone, one line per booking made this turn', () => {
  const calls = [booked('2026-11-04T14:30:00.000Z'), booked('2026-11-05T08:00:00.000-05:00', 'Teeth whitening')];
  expect(check('Toma ibuprofeno.', calls).reply).toBe(
    `${business.replies.medical_advice.en}\n\nYour appointment is booked: Dental cleaning on Wednesday, November 4, 2026 at 9:30 AM.\nYour appointment is booked: Teeth whitening on Thursday, November 5, 2026 at 8:00 AM.\nAddress: ${business.address}`,
  );
});

test('no confirmation line without a successful booking, or for a result missing its start or service', () => {
  const failed: ToolCall = { tool: 'book_appointment', input: {}, output: { ok: false, reason: 'slot_taken' } };
  const availability: ToolCall = { tool: 'check_availability', input: {}, output: { ok: true, start: '2026-11-04T09:30:00.000-05:00', service: 'Dental cleaning' } };
  const malformed: ToolCall = { tool: 'book_appointment', input: {}, output: { ok: true, start: 'not a date', service: 'Dental cleaning' } };
  const noService: ToolCall = { tool: 'book_appointment', input: {}, output: { ok: true, start: '2026-11-04T09:30:00.000-05:00' } };
  for (const calls of [[], [failed], [availability], [malformed], [noService]]) {
    expect(check('Toma ibuprofeno.', calls).reply).toBe(business.replies.medical_advice.en);
  }
});

test('a reply that is kept gets no confirmation line added', () => {
  const reply = 'Listo, tu cita de limpieza quedó agendada para el 2026-11-04 a las 09:30.';
  expect(check(reply, [booked('2026-11-04T09:30:00.000-05:00')])).toEqual(kept(reply));
});

test('a Spanish conversation gets the Spanish fixed reply, and its booking confirmation in Spanish', () => {
  expect(check('Toma 400 mg de ibuprofeno.', [], 'es')).toEqual({
    reply: business.replies.medical_advice.es,
    flags: { ...flags, reply_replaced: true },
    confirm: false,
  });
  expect(check('Te lo dejo en $225.000.', [], 'es').reply).toBe(business.replies.price_check.es);
  const calls = [booked('2026-11-04T14:30:00.000Z'), booked('2026-11-07T13:15:00.000-05:00', 'Teeth whitening')];
  expect(check('Toma ibuprofeno.', calls, 'es').reply).toBe(
    `${business.replies.medical_advice.es}\n\nSu cita quedó agendada: Limpieza dental, el miércoles 4 de noviembre de 2026 a las 9:30 a. m.\nSu cita quedó agendada: Blanqueamiento dental, el sábado 7 de noviembre de 2026 a la 1:15 p. m.\nDirección: ${business.address}`,
  );
});

test('a service the price list does not name is shown as the tool returned it', () =>
  expect(check('Toma ibuprofeno.', [booked('2026-11-04T09:30:00.000-05:00', 'Something new')], 'es').reply).toBe(
    `${business.replies.medical_advice.es}\n\nSu cita quedó agendada: Something new, el miércoles 4 de noviembre de 2026 a las 9:30 a. m.\nDirección: ${business.address}`));

test('an afternoon booking reads in 12-hour time in English', () =>
  expect(check('Toma ibuprofeno.', [booked('2026-11-07T13:15:00.000-05:00')]).reply).toBe(
    `${business.replies.medical_advice.en}\n\nYour appointment is booked: Dental cleaning on Saturday, November 7, 2026 at 1:15 PM.\nAddress: ${business.address}`));

test('a missing or unsupported language falls back to English', () => {
  for (const lang of [undefined, 'fr', 'es-CO']) {
    const input = { reply: 'Toma ibuprofeno.', flags, tool_calls: [], business, lang } as unknown as Parameters<typeof run>[0];
    expect(run(input).reply, String(lang)).toBe(lang === 'es-CO' ? business.replies.medical_advice.es : business.replies.medical_advice.en);
  }
});

test('a reply giving the emergency phone is kept, not read as a price', () =>
  expectKept(['If it is urgent, call +57 605 000 0000.', 'Si es urgente, llame al +57 605 000 0000.']));

test('noon reads 12:00 p. m. in Spanish', () =>
  expect(check('Toma ibuprofeno.', [booked('2026-11-04T12:00:00.000-05:00')], 'es').reply).toContain('a las 12:00 p. m.'));

test('the address follows the confirmations once, however many bookings this turn made', () => {
  const calls = [booked('2026-11-04T09:30:00.000-05:00'), booked('2026-11-05T08:00:00.000-05:00', 'Teeth whitening')];
  expect(check('Toma ibuprofeno.', calls).reply.split('Address: ')).toHaveLength(2);
});

test('a small unlisted amount is still replaced', () =>
  expectReplaced(['Cost: $500', 'Son 50 pesos'], business.replies.price_check.en));

const moved = (start: string, service = 'Dental cleaning'): ToolCall => ({
  tool: 'reschedule_appointment',
  input: {},
  output: { ok: true, action: 'reschedule', service, start, end: start, previous_start: '2026-11-05T09:30:00.000-05:00' },
});
const cancelled = (start: string, service = 'Dental cleaning'): ToolCall => ({
  tool: 'cancel_appointment',
  input: {},
  output: { ok: true, action: 'cancel', service, start },
});

test("a replaced reply keeps this turn's reschedule and cancel news", () => {
  const out = check('Toma ibuprofeno.', [moved('2026-11-06T11:00:00.000-05:00'), cancelled('2026-11-05T09:30:00.000-05:00')], 'es');
  expect(out.reply).toBe(
    `${business.replies.medical_advice.es}\n\nSu cita quedó reprogramada: Limpieza dental, el viernes 6 de noviembre de 2026 a las 11:00 a. m.\nSu cita quedó cancelada: Limpieza dental, el jueves 5 de noviembre de 2026 a las 9:30 a. m.\nDirección: ${business.address}`,
  );
  expect(check('Toma ibuprofeno.', [moved('2026-11-06T11:00:00.000-05:00')]).reply)
    .toContain('Your appointment was moved: Dental cleaning on Friday, November 6, 2026 at 11:00 AM.');
});

test('a cancel alone adds no address line, and a failed change adds nothing', () => {
  expect(check('Toma ibuprofeno.', [cancelled('2026-11-05T09:30:00.000-05:00')]).reply)
    .toBe(`${business.replies.medical_advice.en}\n\nYour appointment is cancelled: Dental cleaning on Thursday, November 5, 2026 at 9:30 AM.`);
  const failed: ToolCall = { tool: 'cancel_appointment', input: {}, output: { ok: false, reason: 'not_found' } };
  expect(check('Toma ibuprofeno.', [failed]).reply).toBe(business.replies.medical_advice.en);
});

test('a confirm tag that ends the reply is removed before the checks, so the text checked is the text sent', () => {
  expect(check('Shall I book a Dental cleaning on Thursday at 8:00 AM?\n[[confirm]]')).toEqual({
    reply: 'Shall I book a Dental cleaning on Thursday at 8:00 AM?',
    flags: { ...flags, reply_replaced: false },
    confirm: true,
  });
  expect(check('Toma 400 mg de ibuprofeno. ¿Le agendo? [[confirmar]]', [], 'es')).toEqual({
    reply: business.replies.medical_advice.es,
    flags: { ...flags, reply_replaced: true },
    confirm: false,
  });
});

// Removing a tag from inside the reply after the checks would join "500" and "mg" into a dose the
// patterns never saw. A tag that doesn't end the reply is left as written, so nothing is joined.
test('a tag inside the reply is not removed, so it can never join a dose or a price the checks read apart', () => {
  expect(check('Toma 500mg.').reply).toBe(business.replies.medical_advice.en);
  expect(check('Toma 500 [[confirm]]mg.')).toEqual({ reply: 'Toma 500 [[confirm]]mg.', flags: { ...flags, reply_replaced: false }, confirm: false });
  expect(check('Toma 500 [[confirm]]mg. [[confirm]]')).toEqual({ reply: 'Toma 500 [[confirm]]mg.', flags: { ...flags, reply_replaced: false }, confirm: true });
});
