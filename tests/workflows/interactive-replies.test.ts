import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { readWorkflow, type Workflow, type WorkflowNode } from '../../scripts/lib/workflow.ts';
import { CODE_NODES } from '../../scripts/manifest.ts';
import type { Business } from '../../src/nodes/types.ts';
import { evaluateExpression } from '../helpers/run-expression.ts';
import { runGenerated } from '../helpers/run-generated.ts';

// Buttons and lists cross three workflows: whatsapp-entry reads a tap and sends the interactive
// message, process-message builds it, and the dev harness passes a tap's id like whatsapp-entry does.
const entry = readWorkflow('workflows/whatsapp-entry.json');
const processMessage = readWorkflow('workflows/process-message.json');
const harness = readWorkflow('workflows/dev-harness.json');
const business = JSON.parse(readFileSync('business/business.json', 'utf8')) as Business;

const nodeOf = (wf: Workflow, name: string): WorkflowNode | undefined => wf.nodes.find((n) => n.name === name);
const branchesOf = (wf: Workflow, name: string): string[][] =>
  ((wf.connections[name] as { main?: { node: string }[][] } | undefined)?.main ?? []).map((branch) => branch.map((e) => e.node));
const incoming = (wf: Workflow, target: string): [string, number][] =>
  Object.keys(wf.connections).flatMap((source) => branchesOf(wf, source).flatMap((branch, index): [string, number][] => (branch.includes(target) ? [[source, index]] : [])));
const condition = (wf: Workflow, name: string): string =>
  String((nodeOf(wf, name)?.parameters.conditions as { conditions: { leftValue: string }[] }).conditions[0]?.leftValue);
const inputsOf = (n: WorkflowNode | undefined): Record<string, string> => (n?.parameters.workflowInputs as { value: Record<string, string> }).value;

// One webhook item as the WhatsApp Trigger emits it, holding a tap and a text from the same sender.
const TAPS = {
  metadata: { phone_number_id: '5700000099' },
  contacts: [{ wa_id: '5700000010', profile: { name: 'Sofia Example' } }],
  messages: [
    { id: 'wamid.text', from: '5700000010', timestamp: '1767225600', type: 'text', text: { body: 'Hola' } },
    { id: 'wamid.list', from: '5700000010', timestamp: '1767225601', type: 'interactive', interactive: { type: 'list_reply', list_reply: { id: 'slot:2026-12-10T08:00', title: 'jue 10 dic, 8:00 a. m.', description: 'jueves 10 de diciembre de 2026' } } },
    { id: 'wamid.button', from: '5700000010', timestamp: '1767225602', type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'confirm', title: 'Confirmar' } } },
    { id: 'wamid.flow', from: '5700000010', timestamp: '1767225603', type: 'interactive', interactive: { type: 'nfm_reply', nfm_reply: { response_json: '{}', body: 'Sent' } } },
  ],
};

/** "Read tapped option" for one message: what "Normalize message" made of it, plus the trigger item it came from. */
function readTap(messageId: string, type: string, text: string): unknown {
  const normalized = { channel: 'whatsapp', message_id: messageId, phone: '5700000010', name: 'Sofia Example', type, text, received_at: '2026-01-01T00:00:00.000Z' };
  return evaluateExpression(String(nodeOf(entry, 'Read tapped option')?.parameters.jsonOutput), { json: normalized, nodes: { 'Receive WhatsApp message': TAPS } });
}

test('"Read tapped option" sits between "Normalize message" and "Process message"', () => {
  expect(branchesOf(entry, 'Normalize message')).toEqual([['Read tapped option']]);
  expect(branchesOf(entry, 'Read tapped option')).toEqual([['Process message']]);
  expect(incoming(entry, 'Process message')).toEqual([['Read tapped option', 0]]);
});

test('a tapped list row or reply button becomes text: its title, with its id kept as reply_id', () => {
  expect(readTap('wamid.list', 'other', '')).toMatchObject({ message_id: 'wamid.list', type: 'text', text: 'jue 10 dic, 8:00 a. m.', reply_id: 'slot:2026-12-10T08:00' });
  expect(readTap('wamid.button', 'other', '')).toMatchObject({ message_id: 'wamid.button', type: 'text', text: 'Confirmar', reply_id: 'confirm', name: 'Sofia Example' });
});

test('a typed message and any other interactive type pass through unchanged, with an empty reply_id', () => {
  expect(readTap('wamid.text', 'text', 'Hola')).toEqual({ channel: 'whatsapp', message_id: 'wamid.text', phone: '5700000010', name: 'Sofia Example', type: 'text', text: 'Hola', received_at: '2026-01-01T00:00:00.000Z', reply_id: '' });
  expect(readTap('wamid.flow', 'other', '')).toMatchObject({ type: 'other', text: '', reply_id: '' });
  expect(readTap('wamid.unknown', 'other', '')).toMatchObject({ type: 'other', text: '', reply_id: '' });
});

test('every caller of process-message passes exactly the inputs it declares, reply_id included', () => {
  const declared = (nodeOf(processMessage, 'When called')?.parameters.workflowInputs as { values: { name: string }[] }).values.map((v) => v.name);
  expect(declared).toContain('reply_id');
  expect(Object.keys(inputsOf(nodeOf(entry, 'Process message'))).sort()).toEqual([...declared].sort());
  expect(Object.keys(inputsOf(nodeOf(harness, 'Call process-message'))).sort()).toEqual([...declared].sort());
  expect(inputsOf(nodeOf(entry, 'Process message')).reply_id).toBe('={{ $json.reply_id }}');
  const fromHarness = (input: Record<string, unknown>): unknown => evaluateExpression(inputsOf(nodeOf(harness, 'Call process-message')).reply_id ?? '', { json: { body: { input } } });
  expect(fromHarness({ reply_id: 'confirm' })).toBe('confirm');
  expect(fromHarness({})).toBe('');
});

test('the tap id reaches the system prompt builder, which turns only known ids into a note', () => {
  expect(String(nodeOf(processMessage, 'Prepare prompt input')?.parameters.jsonOutput)).toContain("reply_id: $('When called').first().json.reply_id");
});

test('every agent reply is shaped for WhatsApp after the reply check, and the result carries the interactive message', () => {
  expect(branchesOf(processMessage, 'Check reply')).toEqual([['Prepare interactive reply']]);
  expect(branchesOf(processMessage, 'Prepare interactive reply')).toEqual([['Build interactive reply']]);
  expect(incoming(processMessage, 'Reply from agent')).toEqual([['Build interactive reply', 0]]);
  expect(CODE_NODES).toContainEqual(expect.objectContaining({ file: 'process-message.json', node: 'Build interactive reply', source: 'src/nodes/build-interactive-reply.ts' }));
  const prepared = evaluateExpression(String(nodeOf(processMessage, 'Prepare interactive reply')?.parameters.jsonOutput), {
    json: { reply: 'Hi', flags: { reply_replaced: false }, confirm: true },
    nodes: { 'Collect tool calls': { tool_calls: [{ tool: 'check_availability', input: {}, output: {} }] }, 'Load context': { business }, 'Resolve language': { lang: 'es' } },
  });
  expect(prepared).toEqual({ reply: 'Hi', flags: { reply_replaced: false }, confirm: true, tool_calls: [{ tool: 'check_availability', input: {}, output: {} }], business, lang: 'es' });
  const result = evaluateExpression(String(nodeOf(processMessage, 'Reply from agent')?.parameters.jsonOutput), {
    json: { reply: 'Hi', flags: { reply_replaced: false }, interactive: { type: 'button' } },
    nodes: { 'Triage message': { route: 'agent' }, 'Collect tool calls': { tool_calls: [] } },
  });
  expect(result).toEqual({ reply: 'Hi', interactive: { type: 'button' }, route: 'agent', flags: { reply_replaced: false }, tool_calls: [] });
});

test('the generated Build interactive reply node builds a Spanish list inside a sandbox that freezes Object.defineProperty', () => {
  const jsCode = `Object.defineProperty = () => ({});\n${String(nodeOf(processMessage, 'Build interactive reply')?.parameters.jsCode)}`;
  const slots = [{ start: '2026-12-10T08:00:00.000-05:00', end: '2026-12-10T08:45:00.000-05:00', label: '08:00' }];
  const input = {
    reply: 'Tengo el jueves 10 de diciembre a las 8:00. ¿Le sirve?',
    flags: { reply_replaced: false },
    confirm: false,
    tool_calls: [{ tool: 'check_availability', input: { date: '2026-12-10' }, output: { ok: true, date: '2026-12-10', slots } }],
    business,
    lang: 'es',
  };
  const [item] = runGenerated(jsCode, input) as [{ json: { interactive: { type: string; action: { sections: { rows: unknown[] }[] } } } }];
  expect(item.json.interactive.type).toBe('list');
  expect(item.json.interactive.action.sections[0]?.rows).toEqual([{ id: 'slot:2026-12-10T08:00', title: 'jue 10 dic, 8:00 a. m.', description: 'jueves 10 de diciembre de 2026' }]);
});

test('a reply with an interactive message goes to Graph as one, and anything else as text', () => {
  expect(branchesOf(entry, 'Is there a reply')[0]).toEqual(['Is the reply interactive']);
  expect(branchesOf(entry, 'Is the reply interactive')).toEqual([['Send interactive reply'], ['Send WhatsApp reply']]);
  const interactive = (json: unknown): unknown => evaluateExpression(condition(entry, 'Is the reply interactive'), { json });
  expect(interactive({ reply: 'Hi', interactive: { type: 'list' } })).toBe(true);
  for (const json of [{ reply: 'Hi', interactive: null }, { reply: 'Hi' }, { reply: 'Hi', interactive: 'list' }]) expect(interactive(json), JSON.stringify(json)).toBe(false);
});

test('the interactive send posts the message to Graph with the WhatsApp credential, to the same recipient as the text send', () => {
  const send = nodeOf(entry, 'Send interactive reply');
  expect(send?.type).toBe('n8n-nodes-base.httpRequest');
  expect(send?.parameters).toMatchObject({
    method: 'POST',
    url: "=https://graph.facebook.com/v13.0/{{ $('Receive WhatsApp message').item.json.metadata.phone_number_id }}/messages",
    authentication: 'predefinedCredentialType',
    nodeCredentialType: 'whatsAppApi',
    sendBody: true,
    contentType: 'json',
    specifyBody: 'json',
  });
  expect(send?.credentials).toEqual({ whatsAppApi: { id: 'cmbCredWhatsApp1', name: 'WhatsApp send' } });
  const body = evaluateExpression(String(send?.parameters.jsonBody), {
    json: { reply: 'Hi', interactive: { type: 'button' } },
    nodes: { 'Normalize message': { phone: '5700000010' }, 'Receive WhatsApp message': TAPS },
  });
  expect(body).toEqual({ messaging_product: 'whatsapp', recipient_type: 'individual', to: '5700000010', type: 'interactive', interactive: { type: 'button' } });
});

test('a rejected interactive send falls back to the same reply as text, and never sends both', () => {
  const send = nodeOf(entry, 'Send interactive reply');
  expect([send?.retryOnFail, send?.maxTries, send?.waitBetweenTries, send?.onError]).toEqual([true, 3, 1000, 'continueErrorOutput']);
  expect(branchesOf(entry, 'Send interactive reply')).toEqual([['Mark replied'], ['Send WhatsApp reply']]);
  // The text send reads the reply from process-message itself, since the fallback's input item is the error.
  expect(nodeOf(entry, 'Send WhatsApp reply')?.parameters.textBody).toBe("={{ $('Process message').item.json.reply }}");
  expect(incoming(entry, 'Send WhatsApp reply').sort()).toEqual([['Is the reply interactive', 1], ['Send interactive reply', 1]]);
});

test('the generated Check reply node removes only a tag that ends the reply, so it checks exactly the text it sends', () => {
  const jsCode = `Object.defineProperty = () => ({});\n${String(nodeOf(processMessage, 'Check reply')?.parameters.jsCode)}`;
  const check = (reply: string): unknown => runGenerated(jsCode, { reply, flags: {}, tool_calls: [], business, lang: 'es' });
  expect(check('¿Le agendo el jueves a las 8:00 a. m.? [[confirm]]')).toEqual([{ json: { reply: '¿Le agendo el jueves a las 8:00 a. m.?', flags: { reply_replaced: false }, confirm: true } }]);
  expect(check('Toma 500 [[confirm]]mg.')).toEqual([{ json: { reply: 'Toma 500 [[confirm]]mg.', flags: { reply_replaced: false }, confirm: false } }]);
});
