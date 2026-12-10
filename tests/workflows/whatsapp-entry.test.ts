import { expect, test } from 'vitest';
import { readWorkflow } from '../../scripts/lib/workflow.ts';
import { evaluateExpression } from '../helpers/run-expression.ts';

const wf = readWorkflow('workflows/whatsapp-entry.json');
const node = (name: string) => wf.nodes.find((n) => n.name === name);

test('"Process message" runs once per message item, never merging a batch into one run', () => {
  expect(node('Process message')?.parameters.mode).toBe('each');
});

test('the WhatsApp send takes its recipient and phone number id from the message it replies to', () => {
  const send = node('Send WhatsApp reply');
  expect(send?.parameters.recipientPhoneNumber).toBe("={{ $('Normalize message').item.json.phone }}");
  expect(send?.parameters.phoneNumberId).toBe("={{ $('Normalize message').item.json.phone_number_id }}");
});

test('messages are handled one at a time: Loop over messages has batch size 1 and every path ends back at it', () => {
  expect(node('Loop over messages')?.parameters.batchSize).toBe(1);
  const out = (name: string, index: number) => (wf.connections[name] as { main: { node: string }[][] }).main[index]?.map((c) => c.node);
  expect(out('Is there a message', 0)).toEqual(['Loop over messages']);
  expect(out('Loop over messages', 0)).toEqual([]);
  expect(out('Loop over messages', 1)).toEqual(['Normalize message']);
  // The three ways a message ends: no reply, a marked reply, or a failure alert.
  expect(out('Is there a reply', 1)).toEqual(['Loop over messages']);
  expect(out('Mark replied', 0)).toEqual(['Loop over messages']);
  expect(out('Alert failed message', 0)).toEqual(['Loop over messages']);
  // A failure in the process run or the send takes the error output to the alert, not out of the execution.
  for (const name of ['Process message', 'Send WhatsApp reply']) {
    expect(node(name)?.onError, name).toBe('continueErrorOutput');
    expect(out(name, 1), name).toEqual(['Alert failed message']);
  }
  expect(node('Alert failed message')?.parameters.workflowInputs).toMatchObject({ value: { reason: 'tool_failure' } });
});

test('"Mark replied" only runs after the WhatsApp send succeeds', () => {
  const send = wf.connections['Send WhatsApp reply'] as { main?: { node: string }[][] } | undefined;
  expect(send?.main?.[0]?.map((c) => c.node)).toEqual(['Mark replied']);
  // A failed send reaches the alert, never "Mark replied".
  expect(send?.main?.[1]?.map((c) => c.node)).toEqual(['Alert failed message']);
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
  expect(edges.sort()).toEqual([['Send WhatsApp reply', 0], ['Send interactive reply', 0]]);
});

// A fixture webhook item as the WhatsApp Trigger emits it: one change, with every message in it.
const change = (messages: object[], contacts: object[]) => ({ messaging_product: 'whatsapp', metadata: { phone_number_id: '570000000099' }, contacts, messages });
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

test('Split messages splits the messages array, keeping the change\'s other fields, between the two filters, ahead of the loop', () => {
  const split = node('Split messages');
  expect(split?.parameters).toMatchObject({ fieldToSplitOut: 'messages', include: 'allOtherFields', options: { destinationFieldName: 'message' } });
  const next = (name: string) => (wf.connections[name] as { main: { node: string }[][] }).main[0]?.map((c) => c.node);
  expect([next('Receive WhatsApp message'), next('Has messages'), next('Split messages'), next('Is there a message')]).toEqual([
    ['Has messages'],
    ['Split messages'],
    ['Is there a message'],
    ['Loop over messages'],
  ]);
});

test('two text messages from the same sender in one webhook both reach process-message, in order', () => {
  const out = normalizeChange(
    change([text('wamid.same-sender-1', '570000000011', 'Hello', '1767225600'), text('wamid.same-sender-2', '570000000011', 'I need an appointment', '1767225601')], [
      { wa_id: '570000000011', profile: { name: 'Ana Example' } },
    ]),
  );
  expect(out.map((m) => [m.message_id, m.phone, m.name, m.type, m.text])).toEqual([
    ['wamid.same-sender-1', '570000000011', 'Ana Example', 'text', 'Hello'],
    ['wamid.same-sender-2', '570000000011', 'Ana Example', 'text', 'I need an appointment'],
  ]);
  expect(Date.parse(String(out[0]?.received_at))).toBe(1767225600000);
});

test('a webhook holding two senders keeps each message with its own contact name', () => {
  const out = normalizeChange(
    change([text('wamid.two-senders-1', '570000000012', 'Hi', '1767225600'), text('wamid.two-senders-2', '570000000013', 'Hola', '1767225602')], [
      { wa_id: '570000000013', profile: { name: 'Beto Ejemplo' } },
      { wa_id: '570000000012', profile: { name: 'Bea Example' } },
    ]),
  );
  expect(out.map((m) => [m.message_id, m.name])).toEqual([
    ['wamid.two-senders-1', 'Bea Example'],
    ['wamid.two-senders-2', 'Beto Ejemplo'],
  ]);
});

test('a reaction inside a batch is dropped without losing its neighbours, and a missing contact gives a null name', () => {
  const out = normalizeChange(
    change([text('wamid.reaction-batch-1', '570000000014', 'Hi', '1767225600'), { id: 'wamid.reaction-batch-2', from: '570000000014', timestamp: '1767225601', type: 'reaction' }, { id: 'wamid.reaction-batch-3', from: '570000000014', timestamp: '1767225602', type: 'image' }], []),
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

interface Run {
  /** Every step in order, as `<step>:<message id>` or `send:<phone>:<text>`. */
  log: string[];
}

/**
 * Walks the workflow's own connections for each message the way the loop does, one message at a time: the nodes whose
 * work is outside the repo (the process-message run, the WhatsApp send, the Postgres update, the alert) are stubs
 * that log, and every expression and branch comes from the workflow JSON.
 */
/** A mapped field the way n8n resolves it: a literal, one `={{ }}` expression, or text with `{{ }}` segments. */
function field(value: string, scope: { json: unknown; nodes: Record<string, unknown> }): string {
  if (!value.startsWith('=')) return value;
  return value.slice(1).replace(/\{\{([\s\S]+?)\}\}/g, (_, body: string) => String(evaluateExpression(`={{${body}}}`, scope)));
}

function runBatch(
  item: Record<string, unknown>,
  failing: { process?: string[]; send?: string[]; interactive?: string[] } = {},
  replies: Record<string, Record<string, unknown>> = {},
): Run {
  const log: string[] = [];
  const edge = (name: string, output: number) => (wf.connections[name] as { main: { node: string }[][] }).main[output]?.[0]?.node;
  for (const normalized of normalizeChange(item)) {
    const id = String(normalized.message_id);
    const nodes: Record<string, unknown> = { 'Receive WhatsApp message': item, 'Normalize message': normalized };
    let current: string | undefined = 'Normalize message';
    let json: Record<string, unknown> = normalized;
    while (current && current !== 'Loop over messages') {
      let output = 0;
      switch (current) {
        case 'Process message':
          log.push(`process:${id}`);
          if (failing.process?.includes(id)) {
            output = 1;
            json = { error: 'process-message failed' };
          } else json = replies[id] ?? { reply: `reply to ${id}` };
          nodes[current] = json;
          break;
        case 'Read tapped option':
          json = evaluateExpression(String(node(current)?.parameters.jsonOutput), { json, nodes }) as Record<string, unknown>;
          break;
        case 'Is the reply interactive':
        case 'Is there a reply':
          output = evaluateExpression(readConditionExpression(current), { json, nodes }) ? 0 : 1;
          break;
        case 'Send interactive reply':
          if (failing.interactive?.includes(id)) {
            log.push(`interactive-refused:${id}`);
            output = 1;
            json = { error: 'interactive refused' };
          } else log.push(`send-interactive:${id}`);
          break;
        case 'Send WhatsApp reply': {
          const to = evaluateExpression(String(node(current)?.parameters.recipientPhoneNumber), { json, nodes });
          const body = evaluateExpression(String(node(current)?.parameters.textBody), { json, nodes });
          if (failing.send?.includes(id)) {
            log.push(`send-failed:${id}`);
            output = 1;
            json = { error: 'send failed' };
          } else log.push(`send:${String(to)}:${String(body)}`);
          break;
        }
        case 'Mark replied':
          log.push(`marked:${id}`);
          break;
        case 'Alert failed message': {
          const values = (node(current)?.parameters.workflowInputs as { value: Record<string, string> }).value;
          const alert = Object.fromEntries(Object.entries(values).map(([k, v]) => [k, field(v, { json, nodes })]));
          log.push(`alert:${String(alert.reason)}:${String(alert.message_id)}:${String(alert.summary)}`);
          break;
        }
        default:
          break;
      }
      current = edge(current, output);
    }
  }
  return { log };
}

test('a batch is processed, replied and marked one message at a time, in arrival order', () => {
  const { log } = runBatch(
    change([text('m-1', '570000000011', 'one', '1767225600'), text('m-2', '570000000011', 'two', '1767225601'), text('m-3', '570000000012', 'three', '1767225602')], []),
  );
  expect(log).toEqual([
    'process:m-1', 'send:570000000011:reply to m-1', 'marked:m-1',
    'process:m-2', 'send:570000000011:reply to m-2', 'marked:m-2',
    'process:m-3', 'send:570000000012:reply to m-3', 'marked:m-3',
  ]);
});

test('when the middle message fails to process, its siblings are still processed and replied, and the failure alerts', () => {
  const { log } = runBatch(
    change([text('m-1', '570000000011', 'one', '1767225600'), text('m-2', '570000000011', 'two', '1767225601'), text('m-3', '570000000011', 'three', '1767225602')], []),
    { process: ['m-2'] },
  );
  expect(log).toEqual([
    'process:m-1', 'send:570000000011:reply to m-1', 'marked:m-1',
    'process:m-2', 'alert:tool_failure:m-2:whatsapp_entry: process-message failed',
    'process:m-3', 'send:570000000011:reply to m-3', 'marked:m-3',
  ]);
});

test("a send that fails alerts and is not marked replied, and the next message's reply still goes out alone", () => {
  const { log } = runBatch(
    change([text('m-1', '570000000011', 'one', '1767225600'), text('m-2', '570000000012', 'two', '1767225601')], []),
    { send: ['m-1'] },
  );
  expect(log).toEqual([
    'process:m-1', 'send-failed:m-1', 'alert:tool_failure:m-1:whatsapp_entry: send failed',
    'process:m-2', 'send:570000000012:reply to m-2', 'marked:m-2',
  ]);
});

test('in a batch, an interactive reply goes out once through the Graph API, and a refused one goes out once as text', () => {
  const list = { reply: 'times for m-1', interactive: { type: 'list' } };
  const buttons = { reply: 'confirm m-2', interactive: { type: 'button' } };
  const { log } = runBatch(
    change([text('m-1', '570000000011', 'one', '1767225600'), text('m-2', '570000000011', 'two', '1767225601'), text('m-3', '570000000011', 'three', '1767225602')], []),
    { interactive: ['m-2'] },
    { 'm-1': list, 'm-2': buttons },
  );
  expect(log).toEqual([
    'process:m-1', 'send-interactive:m-1', 'marked:m-1',
    'process:m-2', 'interactive-refused:m-2', 'send:570000000011:confirm m-2', 'marked:m-2',
    'process:m-3', 'send:570000000011:reply to m-3', 'marked:m-3',
  ]);
});

test('a tapped list row inside a batch reaches process-message as text, with its id, and its plain-text neighbour is untouched', () => {
  const tap = { id: 'm-1', from: '570000000011', timestamp: '1767225600', type: 'interactive', interactive: { type: 'list_reply', list_reply: { id: 'slot-1', title: 'Thu, Dec 10, 8:00 AM' } } };
  const item = change([tap, text('m-2', '570000000011', 'thanks', '1767225601')], []);
  const read = normalizeChange(item).map(
    (one) => evaluateExpression(String(node('Read tapped option')?.parameters.jsonOutput), { json: one, nodes: { 'Receive WhatsApp message': item } }) as Record<string, unknown>,
  );
  expect(read.map((m) => [m.message_id, m.type, m.text, m.reply_id])).toEqual([
    ['m-1', 'text', 'Thu, Dec 10, 8:00 AM', 'slot-1'],
    ['m-2', 'text', 'thanks', ''],
  ]);
});
