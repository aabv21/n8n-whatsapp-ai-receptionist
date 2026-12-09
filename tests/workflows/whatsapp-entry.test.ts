import { expect, test } from 'vitest';
import { readWorkflow } from '../../scripts/lib/workflow.ts';
import { evaluateExpression } from '../helpers/run-expression.ts';

const wf = readWorkflow('workflows/whatsapp-entry.json');
const node = (name: string) => wf.nodes.find((n) => n.name === name);

test('"Process message" runs once per WhatsApp Trigger item, so a batch never merges into one run', () => {
  expect(node('Process message')?.parameters.mode).toBe('each');
});

test('the WhatsApp send takes its recipient from Normalize message and its phone number id from the trigger', () => {
  const send = node('Send WhatsApp reply');
  expect(send?.parameters.recipientPhoneNumber).toBe("={{ $('Normalize message').item.json.phone }}");
  expect(send?.parameters.phoneNumberId).toBe("={{ $('Receive WhatsApp message').item.json.metadata.phone_number_id }}");
});

test('"Mark replied" only runs after the WhatsApp send succeeds', () => {
  const send = wf.connections['Send WhatsApp reply'] as { main?: { node: string }[][] } | undefined;
  expect(send?.main?.[0]?.map((c) => c.node)).toEqual(['Mark replied']);
  expect(send?.main?.[1] ?? []).toEqual([]);
});

// The other retry exception: Meta's rate limits clear more slowly than a 1000 ms wait.
test('the WhatsApp send makes 3 tries, 2000 ms apart', () => {
  const send = node('Send WhatsApp reply');
  expect([send?.retryOnFail, send?.maxTries, send?.waitBetweenTries]).toEqual([true, 3, 2000]);
});

test('Mark replied has the successful send as its only input', () => {
  const edges: [string, number][] = [];
  for (const [source, value] of Object.entries(wf.connections)) {
    ((value as { main?: { node: string }[][] }).main ?? []).forEach((branch, index) => {
      if (branch.some((e) => e.node === 'Mark replied')) edges.push([source, index]);
    });
  }
  expect(edges).toEqual([['Send WhatsApp reply', 0]]);
});

// A fixture webhook item as the WhatsApp Trigger emits it: one change, with every message in it.
const change = (messages: object[], contacts: object[]) => ({ messaging_product: 'whatsapp', metadata: { phone_number_id: '5700000099' }, contacts, messages });
const text = (id: string, from: string, body: string, timestamp: string) => ({ id, from, timestamp, type: 'text', text: { body } });

/** Runs the entry's front half the way n8n does: the two filters and Split Out as JS, "Normalize message" through its own expression. */
function normalizeChange(item: Record<string, unknown>): Record<string, unknown>[] {
  const bool = (name: string, json: unknown) => evaluateExpression(readConditionExpression(name), { json });
  if (!bool('Has messages', item)) return [];
  const split = (item.messages as object[]).map((message) => ({ ...item, message }));
  return split
    .filter((one) => bool('Is there a message', one))
    .map((one) => evaluateExpression(String(node('Normalize message')?.parameters.jsonOutput), { json: one }) as Record<string, unknown>);
}

function readConditionExpression(name: string): string {
  const conditions = (node(name)?.parameters.conditions as { conditions: { leftValue: string }[] }).conditions;
  return conditions[0]?.leftValue ?? '';
}

test('Split messages splits the messages array, keeping the change\'s other fields, between the two filters', () => {
  const split = node('Split messages');
  expect(split?.parameters).toMatchObject({ fieldToSplitOut: 'messages', include: 'allOtherFields', options: { destinationFieldName: 'message' } });
  const next = (name: string) => (wf.connections[name] as { main: { node: string }[][] }).main[0]?.map((c) => c.node);
  expect([next('Receive WhatsApp message'), next('Has messages'), next('Split messages'), next('Is there a message')]).toEqual([
    ['Has messages'],
    ['Split messages'],
    ['Is there a message'],
    ['Normalize message'],
  ]);
});

test('two text messages from the same sender in one webhook both reach process-message, in order', () => {
  const out = normalizeChange(
    change([text('wamid.same-sender-1', '5700000001', 'Hello', '1767225600'), text('wamid.same-sender-2', '5700000001', 'I need an appointment', '1767225601')], [
      { wa_id: '5700000001', profile: { name: 'Ana Example' } },
    ]),
  );
  expect(out.map((m) => [m.message_id, m.phone, m.name, m.type, m.text])).toEqual([
    ['wamid.same-sender-1', '5700000001', 'Ana Example', 'text', 'Hello'],
    ['wamid.same-sender-2', '5700000001', 'Ana Example', 'text', 'I need an appointment'],
  ]);
  expect(Date.parse(String(out[0]?.received_at))).toBe(1767225600000);
});

test('a webhook holding two senders keeps each message with its own contact name', () => {
  const out = normalizeChange(
    change([text('wamid.two-senders-1', '5700000002', 'Hi', '1767225600'), text('wamid.two-senders-2', '5700000003', 'Hola', '1767225602')], [
      { wa_id: '5700000003', profile: { name: 'Beto Ejemplo' } },
      { wa_id: '5700000002', profile: { name: 'Bea Example' } },
    ]),
  );
  expect(out.map((m) => [m.message_id, m.name])).toEqual([
    ['wamid.two-senders-1', 'Bea Example'],
    ['wamid.two-senders-2', 'Beto Ejemplo'],
  ]);
});

test('a reaction inside a batch is dropped without losing its neighbours, and a missing contact gives a null name', () => {
  const out = normalizeChange(
    change([text('wamid.reaction-batch-1', '5700000004', 'Hi', '1767225600'), { id: 'wamid.reaction-batch-2', from: '5700000004', timestamp: '1767225601', type: 'reaction' }, { id: 'wamid.reaction-batch-3', from: '5700000004', timestamp: '1767225602', type: 'image' }], []),
  );
  expect(out.map((m) => [m.message_id, m.type, m.name])).toEqual([
    ['wamid.reaction-batch-1', 'text', null],
    ['wamid.reaction-batch-3', 'other', null],
  ]);
});

test('an item with no messages array starts nothing', () => {
  expect(normalizeChange({ statuses: [{ id: 'x' }] })).toEqual([]);
  expect(normalizeChange({ messages: [] })).toEqual([]);
});
