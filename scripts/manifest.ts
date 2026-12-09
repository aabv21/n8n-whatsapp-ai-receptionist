export interface WorkflowEntry {
  id: string;
  name: string;
  file: string;
  /** The live webhook path of a plain-webhook trigger, polled to confirm a publish took effect. */
  webhookPath?: string;
}

export interface CredentialEntry {
  id: string;
  name: string;
  type: string;
  env: readonly string[];
  data: (env: Readonly<Record<string, string>>) => Record<string, unknown>;
}

export interface CodeNodeEntry {
  file: string;
  node: string;
  source: string;
  why: string;
}

export const ERROR_WORKFLOW_ID = 'cmbErrorHandler1';
export const LOAD_CONTEXT_ID = 'cmbLoadContext01';

/** `env[key]` widened past `noUncheckedIndexedAccess`; callers only reach here once the key is known to be set. */
// eslint-disable-next-line security/detect-object-injection -- key is always one of this entry's own fixed `env` names
const readEnv = (env: Readonly<Record<string, string>>, key: string): string => env[key] ?? '';

export const WORKFLOWS: readonly WorkflowEntry[] = [
  { id: LOAD_CONTEXT_ID, name: 'Load context', file: 'load-context.json' },
  { id: ERROR_WORKFLOW_ID, name: 'Error handler', file: 'error-handler.json' },
  { id: 'cmbNotifyTeam001', name: 'Notify team', file: 'notify-team.json' },
  { id: 'cmbDevCleanup001', name: 'Dev cleanup', file: 'dev-cleanup.json' },
  { id: 'cmbDevHarness001', name: 'Dev harness', file: 'dev-harness.json', webhookPath: 'dev' },
  { id: 'cmbCheckAvail001', name: 'Check availability', file: 'check-availability.json' },
  { id: 'cmbUpsertPatient', name: 'Upsert patient', file: 'upsert-patient.json' },
  { id: 'cmbBookAppt00001', name: 'Book appointment', file: 'book-appointment.json' },
  { id: 'cmbChangeAppt001', name: 'Change appointment', file: 'change-appointment.json' },
  { id: 'cmbTriageMsg0001', name: 'Triage message', file: 'triage-message.json' },
  { id: 'cmbProcMessage01', name: 'Process message', file: 'process-message.json' },
  { id: 'cmbWhatsappEntry', name: 'WhatsApp entry', file: 'whatsapp-entry.json' },
  { id: 'cmbRetentionJob1', name: 'Retention cleanup', file: 'retention-cleanup.json' },
];

export const CREDENTIALS: readonly CredentialEntry[] = [
  {
    // Every Postgres node: the runtime role, with DML on the app's tables and no DDL.
    id: 'cmbCredAppDb0001',
    name: 'App DB',
    type: 'postgres',
    env: ['APP_RUNTIME_DB_USER', 'APP_RUNTIME_DB_PASSWORD'],
    data: (env) => ({
      host: 'postgres',
      port: 5432,
      database: 'app',
      user: readEnv(env, 'APP_RUNTIME_DB_USER'),
      password: readEnv(env, 'APP_RUNTIME_DB_PASSWORD'),
      ssl: 'disable',
    }),
  },
  {
    // Only the Postgres Chat Memory node: it runs CREATE TABLE IF NOT EXISTS on every execution,
    // which Postgres refuses without CREATE on the schema, so it connects as the owner role
    // (docs/database.md).
    id: 'cmbCredChatMemDb',
    name: 'App DB (chat memory)',
    type: 'postgres',
    env: ['APP_DB_USER', 'APP_DB_PASSWORD'],
    data: (env) => ({
      host: 'postgres',
      port: 5432,
      database: 'app',
      user: readEnv(env, 'APP_DB_USER'),
      password: readEnv(env, 'APP_DB_PASSWORD'),
      ssl: 'disable',
    }),
  },
  {
    id: 'cmbCredAnthropic',
    name: 'Anthropic',
    type: 'anthropicApi',
    env: ['ANTHROPIC_API_KEY'],
    data: (env) => ({ apiKey: readEnv(env, 'ANTHROPIC_API_KEY') }),
  },
  {
    id: 'cmbCredTypeSafe1',
    name: 'TypeSafe',
    type: 'httpHeaderAuth',
    env: ['TYPESAFE_API_KEY'],
    data: (env) => ({ name: 'Authorization', value: `Bearer ${readEnv(env, 'TYPESAFE_API_KEY')}` }),
  },
  {
    id: 'cmbCredDevToken1',
    name: 'Dev harness token',
    type: 'httpHeaderAuth',
    env: ['DEV_HARNESS_TOKEN'],
    data: (env) => ({ name: 'X-Dev-Token', value: readEnv(env, 'DEV_HARNESS_TOKEN') }),
  },
  {
    id: 'cmbCredGCalendar',
    name: 'Google Calendar',
    type: 'googleCalendarOAuth2Api',
    env: ['GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET'],
    data: (env) => ({ clientId: readEnv(env, 'GOOGLE_OAUTH_CLIENT_ID'), clientSecret: readEnv(env, 'GOOGLE_OAUTH_CLIENT_SECRET') }),
  },
  {
    id: 'cmbCredGSheets01',
    name: 'Google Sheets',
    type: 'googleSheetsOAuth2Api',
    env: ['GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET'],
    data: (env) => ({ clientId: readEnv(env, 'GOOGLE_OAUTH_CLIENT_ID'), clientSecret: readEnv(env, 'GOOGLE_OAUTH_CLIENT_SECRET') }),
  },
  {
    // notify-team and error-handler only send mail, so the sign-in asks Google for the send scope
    // alone instead of n8n's default full-mailbox set. Field names from n8n's
    // GmailOAuth2Api.credentials.js (checked against n8n `2.45.7` on 2026-11-11).
    id: 'cmbCredGmail0001',
    name: 'Gmail',
    type: 'gmailOAuth2',
    env: ['GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET'],
    data: (env) => ({
      clientId: readEnv(env, 'GOOGLE_OAUTH_CLIENT_ID'),
      clientSecret: readEnv(env, 'GOOGLE_OAUTH_CLIENT_SECRET'),
      customScopes: true,
      enabledScopes: 'https://www.googleapis.com/auth/gmail.send',
    }),
  },
  {
    id: 'cmbCredWhatsApp1',
    name: 'WhatsApp send',
    type: 'whatsAppApi',
    env: ['WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_BUSINESS_ACCOUNT_ID'],
    data: (env) => ({ accessToken: readEnv(env, 'WHATSAPP_ACCESS_TOKEN'), businessAccountId: readEnv(env, 'WHATSAPP_BUSINESS_ACCOUNT_ID') }),
  },
  {
    id: 'cmbCredWaTrigger',
    name: 'WhatsApp trigger',
    type: 'whatsAppTriggerApi',
    env: ['META_APP_ID', 'META_APP_SECRET'],
    data: (env) => ({ clientId: readEnv(env, 'META_APP_ID'), clientSecret: readEnv(env, 'META_APP_SECRET') }),
  },
];

export const CODE_NODES: readonly CodeNodeEntry[] = [
  {
    file: 'check-availability.json',
    node: 'Check date',
    source: 'src/nodes/compute-free-slots.ts',
    why: 'reuses the date/hours checks from compute-free-slots so an invalid, past, too-far, or closed date is rejected before the Calendar call',
  },
  {
    file: 'check-availability.json',
    node: 'Compute free slots',
    source: 'src/nodes/compute-free-slots.ts',
    why: 'slot arithmetic over opening hours and busy events needs loops no native node expresses',
  },
  {
    file: 'book-appointment.json',
    node: 'Validate booking',
    source: 'src/nodes/validate-booking.ts',
    why: 'ordered checks of service, date, hours, slot grid, notice, booking horizon and booking limit must yield one result',
  },
  {
    file: 'book-appointment.json',
    node: 'Check booking limit',
    source: 'src/nodes/validate-booking.ts',
    why: "reruns validate-booking's ordered checks with the phone's upcoming-booking count, so the limit follows the same rules as the first pass",
  },
  {
    file: 'change-appointment.json',
    node: 'Check change request',
    source: 'src/nodes/plan-appointment-change.ts',
    why: 'ordered checks of the action, the dates, the new slot, ownership and notice must yield one plan, the same function before and after the Calendar read',
  },
  {
    file: 'change-appointment.json',
    node: 'Plan appointment change',
    source: 'src/nodes/plan-appointment-change.ts',
    why: 'ordered checks of the action, the dates, the new slot, ownership and notice must yield one plan, the same function before and after the Calendar read',
  },
  {
    file: 'triage-message.json',
    node: 'Decide route',
    source: 'src/nodes/decide-route.ts',
    why: 'ordered threshold rules pick one route with its flags and notes',
  },
  {
    file: 'process-message.json',
    node: 'Resolve language',
    source: 'src/nodes/resolve-language.ts',
    why: "scoring the message's Spanish and English signals word by word needs a loop and regular expressions, and the configured default is applied in the same step",
  },
  {
    file: 'process-message.json',
    node: 'Build system prompt',
    source: 'src/nodes/build-system-prompt.ts',
    why: 'prompt placeholders are filled verbatim and the local time is formatted',
  },
  {
    file: 'process-message.json',
    node: 'Collect tool calls',
    source: 'src/nodes/collect-tool-calls.ts',
    why: 'tool observations may or may not be JSON, and parsing them needs try/catch',
  },
  {
    file: 'process-message.json',
    node: 'Check reply',
    source: 'src/nodes/check-reply.ts',
    why: 'matching dose, medicine, and peso-amount patterns against the listed prices needs loops and regular expressions',
  },
  {
    file: 'process-message.json',
    node: 'Build interactive reply',
    source: 'src/nodes/build-interactive-reply.ts',
    why: "merging this turn's slots, formatting each row in the reply's language and checking every field against Meta's limits needs loops and one tested function",
  },
  {
    file: 'upsert-patient.json',
    node: 'Merge patient fields',
    source: 'src/nodes/merge-patient.ts',
    why: 'the merge rules (blank keeps the stored value, inquiry never downgrades a status) are product rules, kept as one typed, unit-tested function instead of an expression',
  },
  {
    file: 'notify-team.json',
    node: 'Compose alert',
    source: 'src/nodes/compose-alert.ts',
    why: "every label and reason comes from a two-language message table picked by config.team_locale, which one expression can't hold readably",
  },
  {
    file: 'error-handler.json',
    node: 'Compose error email',
    source: 'src/nodes/compose-error-email.ts',
    why: "every label comes from a two-language message table picked by config.team_locale, which one expression can't hold readably",
  },
  {
    // Why one decision point per delete part: see src/nodes/count-cleanup-outcomes.ts.
    file: 'dev-cleanup.json',
    node: 'Count event outcomes',
    source: 'src/nodes/count-cleanup-outcomes.ts',
    why: "keeps the one rule, any failed delete makes this part's count null, as a tested function beside the Aggregate that fixes the merge race; a Set expression could hold it, but would leave the rule outside the unit tests",
  },
  {
    file: 'dev-cleanup.json',
    node: 'Count row outcomes',
    source: 'src/nodes/count-cleanup-outcomes.ts',
    why: "keeps the one rule, any failed delete makes this part's count null, as a tested function beside the Aggregate that fixes the merge race; a Set expression could hold it, but would leave the rule outside the unit tests",
  },
];
