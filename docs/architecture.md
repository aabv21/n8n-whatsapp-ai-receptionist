# How the Cumbident WhatsApp receptionist works

This page follows a patient's WhatsApp message from webhook to reply, then covers failures, scaling, security, the reasons behind each design choice, and how to regenerate the diagrams.

![System architecture: WhatsApp reaches n8n through a one-path ngrok tunnel, and n8n's workflows call Postgres, Google, Anthropic, and TypeSafe](diagrams/architecture.svg)

System architecture: [interactive page](diagrams/architecture.html) · [source](diagrams/architecture.json)

The diagram tool [archify](https://github.com/tt-a1i/archify) generates every diagram on this page from its JSON source, and [Regenerating the diagrams](#regenerating-the-diagrams) below shows how. Each interactive page adds search, focus, and both color themes; open it in a browser.

## What the system does and where it runs

Cumbident is a fictional dental studio in Barranquilla, Colombia, and patients write to its WhatsApp number. The assistant does four jobs:

- answers questions from the studio's facts and knowledge base
- offers and books appointments in Google Calendar
- keeps a patient list in a Google Sheet
- emails the team when a person needs to step in

Everything runs in one Docker Compose project, `cumbident-whatsapp`:

- **n8n, on the 2.45 line**: runs every workflow, and Compose publishes its port on `127.0.0.1:5678` only, so nothing outside the host reaches it directly
- **Postgres 17**: holds two databases, `n8n` for n8n's own data and `app` for messages and chat memory
- **ngrok** (Compose profile `tunnel`): the only public entry point, and it forwards one path
- **Redis and `n8n-worker`** (optional, `compose.queue.yaml`): queue mode, covered under scaling

The external services are Meta's WhatsApp Cloud API, Anthropic (Claude Haiku 5.5), TypeSafe (its Jev model), and Google Calendar, Sheets, and Gmail.

## What each component does

Thirteen n8n workflows split the work. Each has a fixed ID in `scripts/manifest.ts`, and every one except `error-handler` sends its failures to `error-handler`:

| Workflow | Started by | What it does |
|---|---|---|
| `whatsapp-entry` | Meta's webhook, through the WhatsApp Trigger | Checks the webhook signature, skips anything that isn't a message, normalizes `messages[0]`, runs `process-message` once per change, sends the reply, and sets `replied_at` |
| `process-message` | `whatsapp-entry` or the dev harness | Records and dedupes the message, resolves its language, rate-limits, triages, routes, alerts, runs the AI Agent, saves the route, and returns `{ reply, route, flags, tool_calls }` |
| `triage-message` | `process-message` | Asks Jev (`jev-1.14.0`, set in `config.triage.model`) five yes/no questions, or only the emergency question when `emergency_only` is true (the handoff pause), and turns the scores into a route, flags, and notes |
| `check-availability` | The AI Agent | Offers up to 3 free 45-minute slots on one day, from the opening hours and Calendar's busy events, inside the booking horizon `book-appointment` enforces |
| `book-appointment` | The AI Agent | Validates the request against the hours, the slot grid, notice, and the booking horizon before any Calendar call, then counts the phone's upcoming bookings against the per-phone limit, re-checks the slot, creates the Calendar event, and marks the patient `booked` |
| `change-appointment` | The AI Agent (`my_appointments`, `cancel_appointment`, `reschedule_appointment`), the dev harness | Lists, cancels or moves one of the sender's own appointments. `src/nodes/plan-appointment-change.ts` makes every decision, before and after one Calendar read: it matches an event only by an exact phone line plus the assistant's booking line, checks a move's new slot with the booking rules (`checkSlot`), requires `change_notice_hours` of notice, then deletes or updates exactly the event it found and updates the Patients row |
| `upsert-patient` | The AI Agent, `book-appointment`, `process-message` | Merges (in `src/nodes/merge-patient.ts`) and writes the patient's row in the Patients sheet; a missing, blank, or whitespace-only field keeps the stored value |
| `notify-team` | The AI Agent, `process-message`, and the three tools above | Emails the team a plain-text alert in `config.team_locale`'s language, with the subject `[<business.name>] <reason>: <name or phone>`, led by `URGENT` (`URGENTE` in Spanish) for an emergency, bounded per phone by the cooldown rules in [what happens when something fails](#what-happens-when-something-fails), except `tool_failure` alerts. It reads earlier alerts from `inbound_messages` in Postgres and records each sent one there. Returns `{ ok }`, with `suppressed: true` inside the cooldown |
| `load-context` | Every workflow that needs business data | Reads the four mounted files and combines them into one item with one four-input Merge; a missing file fails the run |
| `error-handler` | Any other workflow's failure | Emails the team the failed workflow, node, error, and execution link, in `config.team_locale`'s language |
| `retention-cleanup` | A schedule, daily at 03:00 Bogota time | Deletes old chat memory, then old messages |
| `dev-harness` | `POST /webhook/dev` with `X-Dev-Token` | Runs a named target (any sub-workflow, plus `find-patient`, `cleanup`, and `raise-error`) for tests |
| `dev-cleanup` | `dev-harness`'s `cleanup` target | Deletes a phone prefix's test data from Calendar, Sheets and Postgres, and reports a count per part, or `null` for a part that failed |

The AI Agent is a node inside `process-message`. It uses the Anthropic Chat Model node with Claude Haiku 5.5, a Postgres chat memory of the last 10 exchanges per phone, and seven tools: `check_availability`, `book_appointment`, `my_appointments`, `cancel_appointment`, `reschedule_appointment`, `upsert_patient`, and `notify_team`. `pnpm run build:workflows` generates every Code node from a pure function in `src/nodes/*.ts`.

The business content lives in four files that n8n reads from read-only mounts: `business/business.json` (facts, prices, fixed replies), `business/knowledge-base.md`, `prompts/system-prompt.md`, and `config/config.json` (Google IDs, team email, the patients' default language and the team's language, triage thresholds, limits).

## How a message becomes a reply

A text message goes through ten steps from the WhatsApp Trigger to the reply, and the numbers match the bands in the two sequence diagrams below, steps 1 to 6 in intake and 7 to 10 in reply, and the lifecycle diagram shows the states a message passes through and how it ends. Three failures send no reply, because `process-message` throws into `error-handler`: Postgres down at the record step, an invalid `triage.thresholds`, and a WhatsApp send that still fails after its 3 tries:

![Message intake: signature check, normalize, record and dedupe, language and rate limit, triage, and route](diagrams/message-intake.svg)

Message intake: [interactive page](diagrams/message-intake.html) · [source](diagrams/message-intake.json)

![Message reply: the agent with tool calls, reply check, send, and mark replied](diagrams/message-reply.svg)

Message reply: [interactive page](diagrams/message-reply.html) · [source](diagrams/message-reply.json)

Two things the diagram leaves to text. `Check reply` replaces a dose or an unlisted price with a fixed reply before the send. And when `process-message` throws, `error-handler` emails the team and the patient gets no reply.

![Message lifecycle: the states a message passes through, and the ways out](diagrams/message-lifecycle.svg)

Message lifecycle: [interactive page](diagrams/message-lifecycle.html) · [source](diagrams/message-lifecycle.json)

1. **Signature check**: Meta posts the webhook to the tunnel, which forwards only the trigger's path. The trigger computes a hash-based message authentication code (HMAC-SHA256) of the raw body with the app secret. It compares the result with `X-Hub-Signature-256`, and a mismatch starts nothing; otherwise n8n starts the execution and then answers 200.
2. **Normalize**: One webhook call from Meta can hold more than one change, each with its own `messages` array. `whatsapp-entry` drops changes without a message, plus reactions and system messages. For the rest, it maps `messages[0]` to the `process-message` input, with `type: other` and empty text for anything but text, and runs `process-message` once per change.
3. **Record and dedupe**: `process-message` trims the text, cuts it to 2,000 characters, and inserts the message with `ON CONFLICT (message_id) DO NOTHING`. Zero inserted rows means Meta already delivered it, so the result is `duplicate` with no reply.
4. **Language and rate limit**: First, `Resolve language` (`src/nodes/resolve-language.ts`) picks the language every fixed reply in this run uses: the one the text shows, from a deterministic word check, or `config.locale.default` (Spanish in the example config) when it shows none, as for a non-text message, "ok", or an emoji.
   - A non-text or whitespace-only message gets the fixed `non_text` reply, and `Alert non-text message` asks `notify-team` for a `non_text` alert first; `notify-team`'s per-phone cooldown bounds it, and a failed alert still sends the reply.
   - For text, Postgres counts the phone's text messages in a sliding 10-minute window.
   - The message that brings the count to 21 gets the `rate_limited` notice; later messages get no reply until the window holds 20 or fewer again.
   - **Handoff pause**: `Check handoff pause` looks for a `handoff` route from this phone within `config.limits.handoff_pause_hours` (12 in the example config), counting a handoff whose agent run failed too, since that saves as `fallback`. Inside it, the run skips triage and the agent.
     - `Check urgent message` first asks Jev the emergency question alone. A hit gets the fixed `emergency_paused` reply with `business.emergency_phone`, route `emergency`, and an `emergency` alert, held back only by the short emergency dedupe described in [the failure table](#what-happens-when-something-fails); the pause stays on.
     - If that check fails (Jev down, no scores, or a score that isn't a number), the patient gets the `handed_off` line and the team a `triage_failed` alert, never the emergency reply, since nobody knows it is an emergency.
     - Any other message is answered once: the first paused message, by recorded order, gets the fixed `handed_off` reply, which ends with `business.emergency_phone`, and one `handoff_followup` re-alert. Later ones get no reply. The first is decided from the recorded rows (received time, then `message_id`, among messages after the handoff still in flight or already `handoff_paused`), so two messages in the same second can't both be first.
     - A missing or invalid `handoff_pause_hours` turns the pause off, so the agent answers.
5. **Triage**: `triage-message` sends the text and up to 3 earlier messages to Jev. The thresholds pick one route: manipulation means `blocked`, an emergency means `emergency`, a request for a person or a complaint means `handoff`, and anything else means `agent`. Missing or invalid scores fail open: the route is `agent`, with `triage_failed: true`.
6. **Route**: `blocked` gets a fixed reply and stops; that reply, `rate_limited` and `non_text` each end with `business.emergency_phone`, so the patient always has a way forward.
   - `emergency` alerts the team, and `handoff` marks the patient `handed_off` and then alerts; both continue to the agent, as `agent` does.
   - An alert's recent messages are the last 6 lines of the patient's chat memory, each labeled `Patient` or `Assistant`, plus the current message, so the team reads the assistant's own replies in the thread.
   - Before it sends, `notify-team` asks Postgres whether this phone's messages already carry a recent alert, and after a send it records the alert and its reason on the message's `triage` JSON.
7. **Agent with tool calls**: The system prompt gets the business facts (with `chat_retention_days` from `config.limits.retention_days`, which the first-message rule states), the knowledge base, the current Bogota time, a hint naming the message's language, and the triage notes.
   - A tap on one of the assistant's own buttons or list rows adds a fixed TAPPED note, such as the exact slot a row stands for.
   - The URGENT note tells the agent to give the patient `business.emergency_phone` when today has no free slot.
   - A TEAM ALERTED note joins them only when the alert sent, not when `notify-team`'s cooldown held it back.
   - The agent runs up to 6 iterations, and its tools take the phone from the workflow input.
   - `book_appointment` books in two passes: `Validate booking` checks the request against the hours, the slot grid, notice, and the booking horizon with no Calendar call, then the workflow reads the upcoming events and checks the phone's count against `max_upcoming_bookings`, re-reads the exact slot, and only then creates the event.
   - If the agent fails or returns no text, the team gets a `tool_failure` alert, and the patient gets a fixed apology with route `fallback`.
8. **Reply check**: `Check reply` (`src/nodes/check-reply.ts`) replaces a reply that gives a dose or names a medicine with the fixed `medical_advice` reply, and one that offers a discount or quotes a peso amount that isn't a listed price with the fixed `price_check` reply, both in the message's language, setting `flags.reply_replaced`.
   - A replaced reply keeps one fixed confirmation line for each appointment `book_appointment` booked that turn, with its service, date, and time written out in that language, so a replacement never hides a booking.
   - The lines are followed by one address line, and Spanish times read in 12-hour form (`a las 9:30 a. m.`).
   - Before its patterns, `Check reply` removes the prompt's confirm tag when it ends the reply, and only then, so it checks exactly the text that is sent, and reports `confirm`.
   - `Build interactive reply` (`src/nodes/build-interactive-reply.ts`) then shapes that text for WhatsApp without changing it: **Confirm**, **Change** and **Talk to the team** buttons for a confirmation question, else a list of the slots `check_availability` returned after the turn's last booking or change attempt. A replaced reply, an over-long one, or anything past Meta's limits gets `interactive: null`.
   - `process-message` then saves the route and returns `{ reply, route, flags, tool_calls }`, plus `interactive` on an agent reply.
9. **Reply**: `whatsapp-entry` sends a reply that carries `interactive` through the Graph API, with 3 tries 1000 ms apart, and if Meta still refuses it, sends the same reply as text instead. Every other non-empty reply goes through the WhatsApp node as text, with 3 tries 2000 ms apart.
10. **Mark replied**: Only a send that succeeds sets `replied_at`, which records that Meta accepted the message; [Known limits](#known-limits-of-the-current-design) says what that doesn't prove.

The limits in steps 3 and 4 are the defaults in `config/config.example.json`.

**Buttons and lists.** Replies stay text everywhere a list or buttons can't help, and a list or buttons always carry the full reply as their body, so the text fallback loses nothing:

- **Slot lists come from the tool, not the model.** Each row is one slot from this turn's `check_availability` results: its id is `slot:` plus the start in the business timezone, its title a short day and time (`Thu, Dec 10, 8:00 AM`, `jue 10 dic, 8:00 a. m.`), its description the full date. Only `check_availability` calls after the turn's last booking, move or cancel attempt count, whatever that attempt returned, since the reply after an attempt is about the attempt; a slot an attempt this turn found taken is left out. More than 10 slots, or a slot it can't read, sends plain text.
- **Buttons follow a tag.** The prompt asks the agent to end a question that confirms a booking, a cancellation or a move with `[[confirm]]`. Only a tag that ends the reply counts: `Check reply` removes it before its checks, and the team's alert thread leaves it out too. A tag anywhere else stays in the text as written, because removing it after the check could join a dose or a price the patterns read apart. A question that carries the tag gets the buttons even if the same turn found slots, since a move checks availability in the turn it asks to confirm.
- **Language.** Labels and rows use the language the reply itself shows, else the message's language: a tap such as "Confirm" carries no language of its own.
- **Taps.** `whatsapp-entry`'s `Read tapped option` turns an incoming `button_reply` or `list_reply` into a text message, its title, with its id as `reply_id`; `Build system prompt` turns only the ids these replies send (`slot:YYYY-MM-DDTHH:mm`, `confirm`, `change`, `team`) into a TAPPED note, and ignores any other.
- **Limits.** The body is at most 1024 characters, counted in UTF-16 units, a row title 24, a description 72, a button 20, and a list 10 rows. A body over the limit goes as plain text, never cut; a generated title or description over its limit ends with an ellipsis.

## What gets stored where

Postgres keeps the conversation state, Google keeps the records staff work with, and each store has its own lifetime:

| Store | What it holds | How long |
|---|---|---|
| Table `inbound_messages` in database `app` | One row per inbound message: `message_id` (primary key), `channel` (`whatsapp` or `test`), `phone`, `body` (`NULL` for non-text), `triage` (JSON, which gains `team_alerted: true` and that alert's `alerted_reason` once an alert for that message sent), `route`, `received_at`, `replied_at`; indexed on `(phone, received_at DESC)` | `retention_days` (30 by default), then `retention-cleanup` deletes it |
| Table `n8n_chat_histories` in database `app` | The agent's memory, one row per message; `session_id` is the phone, or `test:` plus the phone on the test channel | Until its phone has no message inside `retention_days` |
| Postgres database `n8n` | n8n's workflows, its credentials (encrypted with `N8N_ENCRYPTION_KEY`), and its executions | Executions: 168 hours |
| Google Sheet, `Patients` tab | One row per phone: `last_contact`, `name`, `phone`, `service_of_interest`, `status` (`inquiry`, `booked`, `handed_off`, or `cancelled`), `last_appointment` (the earliest upcoming booked appointment's start: `change-appointment` sets it on a reschedule and clears it on a cancel when the patient has none left; `book-appointment` writes the start it just booked, even when the patient already holds an earlier one, so a later reschedule can move it back to the earliest); written raw, so the phone stays text | Until staff delete it |
| Google Calendar | One event per booking, titled like `Appointment: Dental cleaning - Test Patient`, with the phone in the description | Until staff delete it |

## What happens when something fails

The table lists what each failure does to the patient, how you find out, and how to recover. Unless a row says otherwise, an external call retries 3 times, 1000 ms apart, before it counts as failed.

| Failure | Behavior | Detection | Recovery |
|---|---|---|---|
| Meta delivers a message twice | The insert finds the `message_id` and adds no row, so the result is `duplicate` with `reply: null`: no second triage, agent run, or reply. One statement inserts and counts, so concurrent copies can't both pass. | The second `process-message` run ends at `Return duplicate`. | None needed. |
| Jev is down or answers incompletely | Jev gets 2 tries with a 3000 ms timeout each. After that, or when any score is missing or outside 0 to 1, triage fails open: route `agent`, `triage_failed: true`, and no notes. | `inbound_messages.triage` has `"scores": null`. | Automatic. With no notes, the prompt tells the agent to call `notify_team` itself for an emergency, a complaint, or a request for a person. |
| Anthropic is down | The model call retries transient errors up to 6 times, but not request errors like 400 or 401, and then the agent fails. `notify-team` sends a `tool_failure` alert, and the patient gets `technical_issue` if it sent or `technical_issue_retry` if not. | The alert email; rows with `route = 'fallback'`. | The patient writes again later; the team follows up from the alert. |
| A delete or move fails after its retries | `change-appointment` alerts the team as `tool_failure` and returns `calendar_unavailable`, except a delete whose error says the event is already gone (404 or 410, as the retry of a delete that had worked gets), which counts as cancelled; nothing is marked cancelled or rebooked in the Patients sheet. | The alert email. | The patient tries again, or staff change it by hand. |
| Google Calendar is down | `check-availability`, `book-appointment` or `change-appointment` alerts the team and returns `calendar_unavailable`, with `team_notified: true` only when the alert sent. The prompt lets the agent promise a follow-up only in that case, and `book-appointment` creates no event. | The alert email. | The patient tries again, or staff call back. |
| Google Sheets is down | `upsert-patient` alerts the team and returns `sheets_unavailable`, with `team_notified` set the same way. A booking still succeeds, because the Calendar event is the booking. | The alert email. | Staff update the row from the alert, and the next upsert for that phone merges again. |
| Gmail is down | Every alert returns `email_failed`, so no result has `team_notified`, no prompt note claims an alert, and an agent failure gets `technical_issue_retry`. The email from `error-handler` fails too, but `error-handler` has no `errorWorkflow` of its own, so that failure is bounded: the handler fails once and stops, instead of starting another run of itself. | Only n8n's executions list: `error-handler` runs fail, and `notify-team` runs end at `Return failure`. | Reconnect the Gmail credential, then review the outage's executions within 168 hours. |
| A lookup returns nothing | Lookups aggregate in SQL (`count(*)`, `coalesce(array_agg(…), '{}')`) or set Always Output Data, so a first message, an empty calendar day, or a phone with no sheet row still continues. | `tests/nodes/compute-free-slots.test.ts` pins the empty-calendar case. | None needed. |
| Two bookings for the same slot | `book-appointment` re-reads Calendar for exactly `[start, end)` before it creates the event, so a slot that someone took after `check-availability` offered it returns `slot_taken`. Nothing locks the slot between that read and the create, so two requests for one slot at the same moment can both pass and both create events. | Two overlapping events in the calendar. | Staff move one patient. Upgrade: reserve the slot first, with a unique row per slot start in Postgres. |
| Several messages from one phone book at the same moment | Each `book-appointment` run counts that phone's upcoming events before it creates its own, and nothing serializes the runs, so concurrent runs can each see a count below `limits.max_upcoming_bookings` and each book. The per-phone rate limit bounds how many runs can overlap. | More upcoming events for one phone than the limit allows. | Staff remove the extras. Upgrade: record bookings in Postgres and enforce the per-phone limit in one transaction. |
| n8n restarts mid-execution | n8n answered Meta 200 when the execution started, so Meta won't redeliver. A run still going at shutdown isn't resumed: at the next start, n8n marks it crashed. | The crashed execution. When its event log shows a node that started and never finished, n8n also runs `error-handler`. | The patient writes again. While n8n is down, Meta gets no 200 and redelivers for up to 7 days ([Meta webhook retries](https://developers.facebook.com/docs/whatsapp/cloud-api/guides/set-up-webhooks)), and the `message_id` dedupe turns repeats into `duplicate`. |
| Postgres is down | If the `app` database fails mid-run, `Record inbound message` fails after its 3 tries, the run fails into `error-handler`, and the patient gets no reply. If the whole server is down, n8n can't create the execution either, because its own database is on that server. Meta then gets no 200 and redelivers later. | The `error-handler` email, if Gmail works; `docker compose ps` shows `postgres` unhealthy. | Restore Postgres, and redelivered messages run normally. Upgrade, noted in `whatsapp-entry`: an error output that alerts and sends `technical_issue_retry`. |
| One patient sends a burst | Only text counts toward the limit: 20 messages in a sliding 10-minute window. The message that brings the count to 21 gets one `rate_limited` notice; later ones get no reply, and make no triage or agent call, until the window holds 20 or fewer again. Each non-text message gets the fixed `non_text` reply, with no paid call. A Meta batch runs `process-message` once per change. | Rows with `route = 'rate_limited'`. | Automatic once the window holds 20 or fewer. |
| One phone sets off alert after alert | Before it sends, `notify-team` asks Postgres whether any of this phone's messages within `config.limits.alert_cooldown_minutes` (60 by default) carries the same reason in the `alerted_reasons` list that `Mark team alerted` keeps. If one does, it returns `ok: true, suppressed: true` without sending. The cooldown is per phone and per reason, so a voice-note alert never holds back a handoff, a complaint or a re-alert. A `tool_failure` alert always sends. An emergency, and a `triage_failed` alert (a failed emergency check may hide a missed emergency), are each held back only by an earlier alert of the same reason for the same phone within `config.limits.emergency_alert_dedupe_minutes` (5 by default), so a flood of emergencies sends one email per window while the patient still gets the emergency reply every time. Every other reason except `human_requested`, `complaint` and `handoff_followup` also shares a per-phone cap of `config.limits.max_alerts_per_phone_per_hour` (6 by default) alerts in an hour, across those reasons. The cap never holds back, and never counts, an emergency, a `triage_failed` alert or one of the three reasons for which the patient is told the team has the conversation, so that line is always backed by an alert (each is still held back by an earlier alert of its own reason). A missing or invalid value of either keeps its default. A held-back request never reached the team, so `process-message` adds no TEAM ALERTED note for it. An `alert_cooldown_minutes` that isn't an integer of 1 or more switches off only the same-reason window: the query still runs with 0 minutes, so the emergency dedupe and the hourly cap still apply, and `Compose alert` ends each alert with a line naming the setting; a cooldown check that itself fails, such as a Postgres error, sends anyway. A new request of the same reason inside the cooldown, such as a second question about an unlisted treatment, doesn't reach the team as an alert of its own: the prompt tells the agent to say the team already has the earlier request, to ask the patient to repeat the new one when the team contacts them, and never to claim it was forwarded. A re-alert after a handoff has its own reason, `handoff_followup`, so only an earlier re-alert holds it back. | `notify-team` runs that end at `Return suppressed`, or the note line in an alert email for an invalid setting. | Automatic once the cooldown passes; fix an invalid setting in `config/config.json`. |
| The emergency check during a handoff pause fails | `Check urgent message` continues on error, and `Did the urgency check fail` treats a missing route or `triage_failed` as a failure: the patient gets the `handed_off` line and the team a `triage_failed` alert, so a paused message is never silently treated as not urgent. | A `triage_failed` alert email, and a `triage-message` run in the executions list. | Fix the Jev credential or `config.triage` as for any triage failure. |
| `Check handoff pause` fails after 3 tries | The run fails and reaches `error-handler`, as every Postgres node does; a `handoff_pause_hours` that is missing or invalid never fails it, it switches the pause off. | A `process-message` run that ends at `Check handoff pause`, or an error email. | Automatic once Postgres is back; fix an invalid setting in `config/config.json`. |
| An emergency, handoff, non-text, or fallback alert throws | `Mark patient handed off`, `Alert the team`, `Re-alert the team`, `Alert urgent message`, `Alert non-text message`, and `Report agent failure` continue on error, so the agent still replies. With no `ok: true` from the alert, the prompt gets no TEAM ALERTED note, and after an agent failure the patient gets `technical_issue_retry`. | `error-handler` runs for the failed sub-run, through that sub-workflow's own error workflow, and emails the team if Gmail works. | Fix the cause the `error-handler` email names; the patient already has a reply. |
| The agent's reply gives a dose or quotes an unlisted price | `Check reply` replaces it with the fixed `medical_advice` or `price_check` reply and sets `flags.reply_replaced`. If `book_appointment` booked that turn, the replacement ends with a fixed line confirming each booking's service, date, and time, built from the tool's own result. It's a pattern check, so it has false positives and false negatives; the [red-team doc](red-team.md) lists them. | `flags.reply_replaced` in the result. | None needed. |
| Meta refuses an interactive message | `Send interactive reply` retries 3 times, 1000 ms apart, and its error output sends the same reply as plain text through `Send WhatsApp reply`, so the patient gets one message. `Mark replied` runs after whichever send succeeded. | The execution shows `Send interactive reply`'s error output. | None needed; a payload Meta keeps refusing points at a builder bug, which `tests/nodes/build-interactive-reply.test.ts` should then cover. |
| A reaction or system message arrives | `whatsapp-entry` stops it: no reply, no row, and no rate-limit count. | None needed. | None needed. |
| `config.locale.default` or `config.team_locale` names no supported language | Neither stops anything. `Resolve language` treats an unsupported `locale.default` as English, so a patient whose message doesn't show its language gets English replies, and it never reads `team_locale`. `notify-team` and `error-handler` send in English and add a line saying `team_locale` is wrong, so an emergency still reaches the team. A locale such as `es-CO` counts as `es`, and a config without either setting, written before they existed, falls back to English. | English replies where Spanish was expected, or the note line in a team email. `tests/runtime.test.ts` checks the example config's values. | Fix `config/config.json`; n8n reads it on every run. |
| A `config.triage.thresholds` value is missing, misspelled, or outside (0, 1] | `Decide route` throws "config.triage.thresholds must give every signal a number in (0, 1]", so `triage-message` and `process-message` fail into `error-handler`, and the patient gets no reply. A missing threshold would otherwise turn its signal off without a trace. | The `error-handler` email. | Fix `config/config.json`; n8n reads it on every run. |
| `max_booking_days_ahead` or `max_upcoming_bookings` is missing or invalid | Availability and every booking fail closed before any Calendar call. `check-availability`'s `Check date` throws "config.limits.max_booking_days_ahead must be an integer of 1 or more", and `book-appointment`'s `Validate booking` throws "config.limits.max_booking_days_ahead and config.limits.max_upcoming_bookings must be integers of 1 or more"; either run fails into `error-handler`. | The `error-handler` email. | Fix `config/config.json`. |
| `retention_days` is missing or invalid | `retention-cleanup` refuses to delete unless the value is an integer of 1 or more, and fails into `error-handler` with "config.limits.retention_days must be an integer of 1 or more". | The `error-handler` email. | Fix `config/config.json`; the next run prunes. |
| A file `load-context` reads (config, business, knowledge base, system prompt) is missing or unparseable | A missing file fails its read with "No file(s) found" (Read/Write Files typeVersion 1.1; version 1 returned nothing instead), and the calling run fails with it rather than continuing with no context. Each read also sets Always Output Data and Execute Once, so a read that ever returned no item would still fail at its parse step. `error-handler` loads the same files, so it can't email; it fails once and stops, because `load-context` names no error workflow of its own. | Only n8n's executions list, where `load-context` and its caller show as failed. | Fix the file; n8n reads it on every run. Then review the affected executions within 168 hours. |

`compose.yaml` sets `stop_grace_period: 30s` on `n8n`, so a stop gives running executions n8n's full 30 s before Compose kills the container ([Compose reference](https://docs.docker.com/reference/compose-file/services/#stop_grace_period)); `n8n-worker` inherits it.

## Known limits of the current design

The current design accepts these gaps:

- After an empty agent reply that followed tool calls, the fallback result has `tool_calls: []`. The team alert names the execution ID, and that execution keeps the steps.
- Tool calls per message have no cap. `maxIterations: 6` bounds the agent's turns, not the calls within one turn. The per-phone rate limit bounds messages, not what each one sets off: alert emails are bounded by `notify-team`'s per-phone cooldown, and bookings by `book-appointment`'s per-phone limit and booking horizon.
- The reply check is a pattern check, not a classifier. It replaces a reply that only names a medicine to refuse it, and a total for two services, and it misses a dose or an amount written out in words, or an amount with no currency marker ("te queda en 225.000"). The agent's chat memory keeps the reply it wrote, not the replacement. The [red-team doc](red-team.md) covers these.
- The upcoming-booking count matches the phone in an event's description as `book-appointment` writes it. An event that staff created by hand, or edited so its description changed, isn't counted.
- Cancel and reschedule find only appointments the assistant booked: an event staff made by hand, or edited so its phone or booking line changed, isn't listed, and the prompt sends the patient to the team through `notify_team`. The claim that a change happened is prompt-only until the tool returns `ok: true`, and `Check reply` appends the fixed confirmation when it replaces a reply.
- The handoff alert waits for the Sheets upsert, including its retries.
- `whatsapp-entry` reads only `messages[0]` of each change, so a change with more than one message loses the rest. The upgrade is a Split Out node on `messages`.
- `replied_at` means Meta accepted the send, not that the phone received it, because the trigger takes no status callbacks.
- `upsert-patient` reads the row, merges, and then writes, so two upserts for one phone at the same moment can lose one update.
- `Create calendar event` retries without a client-supplied event ID, so a create that succeeded but returned an error can leave a second event.
- A slow TypeSafe adds up to about 7 s before triage fails open: 2 tries with a 3000 ms timeout each, plus a 1000 ms wait. A reply can then take longer than 10 s end to end.
- A booking returns `ok: true` without checking `upsert-patient`'s result, so it doesn't check the Patients sheet write. The Calendar event is the booking, and `upsert-patient` alerts the team itself when Sheets fails.
- Confirmation buttons depend on the agent's tag at the very end of the reply; a question without it goes as plain text, as before, and a tag anywhere else reaches the patient as written.
- A response lost after Meta accepted an interactive send can repeat the list or buttons through the node's retry, or add the same reply as text if every try fails, so the patient sees the reply twice. The text send has the same property. Upgrade: Never Error with a status-code check, falling back only on a 4xx.
- A tap on an older list or button set reads as a new choice. The TAPPED note names the tapped slot, and `book-appointment` still checks it. A **Confirm** tapped under an older message counts as a yes to the latest question, since the tap's `context.id` isn't kept; a cancel still needs `confirmed`, the patient's own appointment and the 24-hour rule. Upgrade: keep the wamid `Send interactive reply` gets back and compare it with the tap's `context.id`.

## Scaling limits and what to change

The default stack is one n8n process and one Postgres server. These are the limits it meets first, and what to change:

- **One n8n process**: In regular mode, one process receives webhooks and runs every execution. Executions run concurrently, because `compose.yaml` sets no production concurrency limit. Waiting on Anthropic doesn't block other runs, so the ceiling is CPU and memory, which webhook intake and the editor share with every execution.
- **Queue mode**: `compose.queue.yaml` adds Redis and `n8n-worker` containers.
  - The main process then only receives webhooks and queues them, each worker runs up to 10 jobs at once by default, and `--scale n8n-worker=N` adds workers.
  - Switch when the main process runs short of CPU or memory, or when intake must stay responsive under load.
  - The override gives Redis no named volume, so a `down` or a crash can lose queued jobs.
  - `n8n-worker` extends `compose.yaml`'s own `n8n` service, so it shares the encryption key, the database settings, and the read-only `/files` mounts, and it resets the published port so it scales past one replica without a conflict.
- **WhatsApp Cloud API**: A business number can send up to 80 messages per second by default ([Meta throughput and pair rate limits](https://developers.facebook.com/docs/whatsapp/cloud-api/overview)).
  - To one user, it can send one message every 6s, and a burst of up to 45 borrows from later quota.
  - The per-phone limit of 20 text messages per 10 minutes keeps text replies to one patient below that rate.
  - Non-text messages each get a reply, though, so a flood of them can exceed it.
- **Anthropic**: Anthropic sets limits per organization and model class, in requests, input tokens, and output tokens per minute, and raises them with the usage tier.
  - At the Start tier, Claude Haiku 5.5 allows 4,000 requests per minute ([Anthropic rate limits](https://platform.claude.com/docs/en/api/rate-limits)).
  - Each message makes one request per agent iteration, up to 6.
  - Past a limit the API answers 429, and once the client's retries run out the message ends like any other agent failure.
- **TypeSafe**: TypeSafe publishes no rate-limit figures; it answers 429 or 529 and asks clients to back off exponentially ([TypeSafe request rules and errors](https://docs.typesafe.ai/api/errors)). Triage makes one request per text message, plus one retry, and a failure only skips triage: the message still reaches the agent.
- **Google Sheets**: The API allows 60 write requests per minute per user per project, and 300 per project ([Sheets API limits](https://developers.google.com/workspace/sheets/api/limits)). Every write uses the one Google account behind the credential, so the whole clinic shares those 60. Each `upsert-patient` call also reads before it writes. The upgrade is a `patients` table in Postgres as the record, with the sheet as an export for staff.
- **Postgres**: The `(phone, received_at)` index serves the per-message count and lookup, and an index on `received_at` alone serves the daily retention delete. The chat-memory cleanup still reads all of `n8n_chat_histories`, an anti-join that retention keeps small; the [database doc](database.md) lists every query and its index.

## HTTP surface

Every HTTP path the tunnel or the dev harness exposes, plus the host-only n8n paths, with who reaches each and what it returns:

| Method and path | Who reaches it | Auth | Request | Success | Errors |
|---|---|---|---|---|---|
| `GET /webhook/a0000000-aaaa-4bbb-8ccc-000000000001/webhook` | Meta, verifying the webhook | `hub.verify_token` | Meta's `hub.*` query string | 200 with `hub.challenge` | A wrong `hub.verify_token` fails Meta's subscription check |
| `POST` on the same path | Meta, through the ngrok tunnel | HMAC-SHA256 signature (`X-Hub-Signature-256`) | WhatsApp change JSON | 200 | 200 with no execution when the signature fails; 429 past 60 a minute per IP; 413 past 2 MiB |
| `POST /webhook/dev` | `scripts/dev-call.ts`, from the host only | `X-Dev-Token` | `{ "target": "<name>", "input": { ... } }` | 200 with the target's result | 403 without the token; 404 `{"error":"unknown_target"}` |
| `127.0.0.1:5678`: the editor, n8n's REST API and `/healthz` | You and Compose's health check, from the host only | n8n's own login for the editor and API; none for `/healthz` | n8n's own | n8n's own | Never reachable through the tunnel |
| Schedule `retention-cleanup` | n8n, daily at 03:00 America/Bogota | None | None | None | A failure reaches `error-handler` |

The `/webhook/dev` targets are `load-context`, `notify-team`, `raise-error`, `check-availability`, `upsert-patient`, `find-patient`, `cleanup`, `book-appointment`, `change-appointment`, `triage-message`, `process-message` and `retention`. [docs/testing.md](testing.md#the-dev-harness) says what each answers. The tunnel answers 404 for any other path and forwards only the first two rows; [Security and data handling](#security-and-data-handling) explains its policy.

## Security and data handling

From outside the host, only the trigger's path reaches n8n, and only signed requests start a run. Inside, the model never picks whose data a tool touches. Postgres keeps personal data for `retention_days`; the Sheet and Calendar keep theirs until staff delete them. The diagram shows where it goes, and the list below covers each control:

![Personal data flow: what each service receives and how long it keeps it](diagrams/personal-data.svg)

Personal data flow: [interactive page](diagrams/personal-data.html) · [source](diagrams/personal-data.json)

- **Webhook signature**: In n8n's `WhatsAppTrigger.node.js` (checked against n8n `2.45.7` on 2026-11-11), the trigger verifies every request except a GET with `hub.challenge`. It computes HMAC-SHA256 of the raw body with the app secret (`META_APP_SECRET`) and compares it with `X-Hub-Signature-256`. A mismatch starts no execution, and n8n still answers 200 `{"message":"Webhook call received"}`.
- **Signature caveats**: Both come from upstream. The comparison isn't constant-time, and Meta signs no timestamp, so someone who captures a request can replay it. The `message_id` dedupe answers a replay with `duplicate` only within `retention_days`; after that, retention has deleted the original row.
- **Verify token**: Meta's subscription check uses the trigger node's `id` as the verify token, and the committed workflow JSON makes that ID public. Someone who knows it can only make n8n echo `hub.challenge`, because creating a subscription needs the app's credentials.
- **Tunnel**: The ngrok traffic policy first returns 404 for any path containing `%`, `\`, `//`, `/./`, or `/../`. It then forwards only `^/webhook/a0000000-aaaa-4bbb-8ccc-000000000001/webhook$`, the trigger's path, matched on `req.url.raw_path`. That variable excludes the query string ([ngrok request variables](https://ngrok.com/docs/traffic-policy/variables/req/)), so Meta's verification GET, with its `hub.*` query parameters, still matches.
- **Unsigned floods**: The trigger computes the HMAC over the whole body before it can reject a bad signature, so the policy also rate-limits what reaches that path to 60 requests a minute per client IP, a sliding window well above a small clinic's deliveries, and Meta retries any delivery the limit refuses ([Meta webhook retries](https://developers.facebook.com/docs/whatsapp/cloud-api/guides/set-up-webhooks)). Meta's own deliveries share that per-IP bucket, so above 60 a minute in total they get 429 too, and wait for Meta's retry. n8n caps every request body at 2 MiB (`N8N_PAYLOAD_SIZE_MAX`); a WhatsApp webhook is far smaller, since a media message carries only the media's ID. ngrok runs with `--inspect=false`, so its agent captures no requests for inspection, which would hold patient messages and signed headers outside n8n's own execution pruning.
- **Dev harness**: `POST /webhook/dev` needs the `X-Dev-Token` header and answers 403 without it. Its path never matches the tunnel allowlist, so only the host can reach it. Unpublish it in production.
- **The model never picks the phone**: Every tool maps `phone` from the workflow's own trigger, and each tool node maps or removes the inputs the model shouldn't fill; `tests/workflows/process-message.test.ts` pins the phone mapping. Messages that Jev scores as manipulation get the fixed `blocked` reply and never reach the agent.
- **Bounded actions**: `notify-team` bounds alerts per phone by the rules in [what happens when something fails](#what-happens-when-something-fails), and a `tool_failure` alert always sends.
  - The agent's `notify_team` tool can only send `unknown_treatment`, `out_of_scope`, or `other`, so the model can't claim a `tool_failure` or an `emergency` to get past the cooldown.
  - `book-appointment` refuses a time off the slot grid, a start past `max_booking_days_ahead`, and a phone that already has `max_upcoming_bookings` upcoming events.
  - `tests/workflows/process-message.test.ts` pins every field each tool lets the model fill.
- **Reply check**: `Check reply` replaces a dose, a named medicine, or an unlisted peso amount with a fixed reply before it reaches WhatsApp. The [red-team doc](red-team.md) maps every adversarial input to the guard that handles it.
- **Taps reach the prompt only as fixed notes**: a forged interactive reply can carry any title and id. The title is treated like typed text (triage, the length cut, the reply check), and the id reaches the system prompt only when it matches one of the ids the replies send, as a fixed note with a date and time read as digits.
- **Plain-text email and parameterized SQL**: Team emails are plain text, so patient text can't inject markup into a staff inbox. Gmail nodes set no sender name, because a sender name makes n8n's Gmail node read the account profile, which the send-only scope doesn't allow, and every Sheets write stores values raw (`cellFormat: RAW`) so patient text can't inject a formula (`tests/workflows/injection-guards.test.ts`). Every query passes values as `$n` Query Parameters, and `pnpm run check` rejects a query built from an expression.
- **Database roles**: Every Postgres node connects as `app_runtime`, and only the Postgres Chat Memory node connects as the owner `app`. The [database doc](database.md#roles) owns the role topology and the reason, and `node scripts/check-db.ts` proves the denials in CI.
- **Least-privilege Google and containers**: The Gmail credential asks Google only for `gmail.send`, because `notify-team` and `error-handler` only send. Every long-running container sets `no-new-privileges`, and `n8n` (with `n8n-worker`, which extends it) drops every Linux capability, since it runs as the unprivileged `node` user.
- **Secrets**: Secrets live only in `.env`, which git ignores, and in n8n credentials, which `N8N_ENCRYPTION_KEY` encrypts. Git ignores `config/config.json` too, and continuous integration (CI) runs gitleaks over the full history.
- **Personal data retention**: `retention-cleanup` runs daily at 03:00 Bogota time.
  - It deletes chat memory whose phone has no message inside `retention_days`, then older messages, and it refuses any `retention_days` that isn't an integer of 1 or more. n8n prunes its own executions after 168 hours, and every workflow sets `saveManualExecutions: false`, so a run started from the editor isn't kept at all.
  - That covers even `load-context`, which a passthrough trigger hands its caller's whole item.
  - The trigger takes no status callbacks, so no execution stores a phone only for a delivery receipt.
- **Data outside Postgres**: Retention covers Postgres only. The Patients sheet and Calendar events keep names and phones until staff delete them.
- **File access**: Workflow file nodes can read only `/files` (`N8N_RESTRICT_FILE_ACCESS_TO`), where Compose mounts the business, prompt, and config directories read-only.
- **Credentials never cross the host**: `scripts/setup-credentials.ts` streams the decrypted import JSON into the `n8n` container over stdin, and reads the existing-credentials export back over stdout.
  - That export stays encrypted, and only its IDs are used.
  - Each direction goes through a temp file in the container's own `/tmp`, never the host or the `.n8n-import/` bind mount, because on Linux a file one side writes there is owned by its uid (the runner's 1001 or n8n's 1000), which the other side can't read or `chmod`.
- **The `.n8n-import/` bind mount**: `node scripts/init-env.ts` creates it at mode 0700, and only `pnpm run export` writes to it; `export-workflows.ts` recreates `.n8n-import/export` with `mkdirSync`'s default 0755, looser than the 0700 parent.
  - On Linux it works only when the host uid matches n8n's container uid (1000), since n8n writes into a directory the host created at 0700.
  - It's a live bind mount, so never `rm -rf` it; if it breaks, `docker compose up -d --force-recreate n8n` recovers it without touching the named volumes.

## Design decisions and their trade-offs

Each decision names the option it chose, the one it passed over, and why:

- **Claude Haiku 5.5 at `effort: low`, over a larger model or more thinking**: The assistant answers from a short prompt with seven tools, so the default is the smallest model at the lowest effort.
  - The node runs `claude-haiku-5-5` with adaptive thinking, `effort: low`, and `maxTokensToSample: 1024`.
  - When a scenario fails, step up in this order: fix the prompt, then `effort: medium`, then Claude Sonnet 5.5 (`claude-sonnet-5-5`).
  - The conversation scenarios (`pnpm run scenarios`) decide each step.
- **Adaptive thinking with no sampling parameters, over setting a temperature**: In n8n (checked against n8n `2.45.7` on 2026-11-11), the Anthropic Chat Model node (typeVersion 1.6) sends `thinking: {type: "adaptive"}`, `output_config.effort`, and `max_tokens` in adaptive mode. For `claude-haiku-5-5` it sends no temperature, top-k, or top-p at all: its `modelSupportsSamplingParams` check returns false for that model. The workflow sets none, since they would have no effect.
- **Jev triage that fails open, over letting the agent judge every message**: A separate model answers five yes/no questions before the agent runs, so alerts and the `blocked` reply don't depend on the agent's own judgment. When Jev fails or answers incompletely, the scores are `null` and the message reaches the agent with `triage_failed: true`. A TypeSafe outage can't silence the assistant, and the prompt still tells the agent to alert the team itself.
- **No retry on the AI Agent, over Retry On Fail**: A retry re-runs the whole agent, including tools that already booked an appointment or sent an alert.
  - The model call already retries transient API errors within one run.
  - With `onError: continueErrorOutput`, a failure inside a run takes the error output.
  - A sub-node that can't load, such as a model without its credential, sends the input out of the success output instead, so `Did the agent reply` follows the agent to catch both.
- **Two retry exceptions, over 3 tries 1000 ms apart everywhere**: Jev gets 2 tries, because triage runs before every reply, and 2 tries with a 3000 ms timeout plus the 1000 ms wait between them already add up to about 7 s. The WhatsApp send gets 3 tries, 2000 ms apart, a node-level exception to the 1000 ms default; a send that still fails loses the reply and fails into `error-handler`.
- **Each sub-workflow loads its own context, over receiving it from the caller**: Every tool runs on its own, whether the agent or the dev harness calls it, so each one reads the mounted files through `load-context`. The cost is one `load-context` sub-execution, with four small file reads, per call.
- **Postgres node typeVersion 2.8 wherever a parameter takes free text, over 2.5 to 2.7**: From 2.8, each `{{ }}` expression in Query Parameters binds exactly one value. Versions 2.5 to 2.7 split a string result on commas, so "Hi, I'd like a cleaning, please" turns into three values, and a test with 2.7 broke the insert. The n8n-aware validator flags 2.8 as unknown; that's its older node database, not a workflow error.
- **Alerts claimed only after they send, over a fixed "team notified" reply**: `team_notified: true` appears only when `notify-team` returned `ok: true`.
  - After an agent failure, the patient sees `technical_issue` ("Our team has been notified…") only if that alert sent, and `technical_issue_retry` otherwise.
  - Triage notes give guidance only: the TEAM ALERTED note joins them only when the emergency or handoff alert sent, not when the cooldown held it back, and otherwise the agent calls `notify_team` itself, which reports `suppressed: true` inside the cooldown.
  - The side calls around the agent (`Mark patient handed off`, `Alert the team`, `Re-alert the team`, `Alert urgent message`, `Check urgent message`, `Alert non-text message` and `Report agent failure`) continue on error, so an alert that throws never costs the patient a reply; the failed sub-run still reaches `error-handler`.
- **A word count for the patient's language, over a model or a language-detection library**: `src/nodes/shared/detect-language.ts` scores Spanish signals (`¿`, `¡`, common Spanish words, and accented words or `ñ`) against common English words, and names a language only when one side holds at least 60% of the signals.
  - An accented word it doesn't list, such as a name, only adds to Spanish that a listed word or an opening mark already shows, so "José Pérez" alone stays undetected.
  - It runs in the Code-node sandbox with no dependency, costs nothing, and is unit-tested against every scenario fixture.
  - When it can't tell, as for "ok", an emoji, a name, or an even mix, it says so, and the fixed replies use `config.locale.default` while the prompt hint names that default without claiming the patient wrote in it, so the agent keeps the conversation's language.
  - A wrong guess can only pick the other language for a fixed reply; it never changes a route, a tool call, or a guard.
- **A pattern check on the reply, over a second model call**: `Check reply` is a few regular expressions and the price list, so it adds no latency, no cost, and no new failure mode, and its behavior is unit-tested. A model judging each reply would catch a dose written in words, at the price of another paid call on every reply. The prompt still forbids medical advice and invented prices; the check is the backstop when the prompt loses.
- **Slot rows from `check_availability`'s output, over parsing the reply or asking the model for structured output**: the times in a list are the times the slot computation returned, so a model slip can't put an unoffered or invented time under a tap. The cost is that a turn which checked availability without meaning to offer it still gets a list, of real bookable slots.
- **A text tag for confirmation buttons, over a no-op tool or a structured output parser**: the button labels and ids are fixed tables, so the model decides only whether the question is a confirmation. A tag costs no extra model round trip, and a missed tag degrades to today's plain text; a structured output parser would put every reply's delivery behind a JSON parse.
- **An HTTP Request for the interactive send, over the WhatsApp node**: n8n's WhatsApp node has no interactive message type. The request uses the node's own `whatsAppApi` credential and Graph API version (v13.0), and its error output falls back to the WhatsApp node with the same text.
- **The alert cooldown inside `notify-team`, over a limit in each caller**: Every alert, from triage or from the agent, passes through `notify-team`, so one check covers both. It records a sent alert, with its reason, on the inbound message's own `triage` JSON, so it needs no new table or grant. The reason lets an emergency through after an earlier alert of another kind, while one phone still can't repeat an emergency to flood the inbox.
- **An `inquiry` update keeps the stored status, over last write wins**: The agent's `upsert_patient` tool always sends `inquiry`, including for patients who are already `booked`, `handed_off`, or `cancelled`.
  - So `inquiry` keeps a stored status, while `booked`, `handed_off` and `cancelled` overwrite it.
  - The same merge clears `last_appointment` for a `cancelled` update, and treats a blank or whitespace-only `name`, `service_of_interest`, or `last_appointment` as missing, since no other update needs to clear a field and a blank from the model would otherwise erase it.
- **An invalid alert cooldown sends without it, over stopping the alert**: An emergency must reach the team even when the config predates `alert_cooldown_minutes` or holds it as a string, so `notify-team` drops only the same-reason window (the dedupe and the cap still apply) and names the bad setting in the email, the way an invalid `team_locale` still sends in English.
- **One booking horizon for availability and booking, over checking it only at booking time**: `compute-free-slots` refuses a day past `max_booking_days_ahead` as `too_far` and keeps only slots starting by the horizon, the bound `validate-booking` uses, so the agent never offers a slot it can't book.
- **One `process-message` run per WhatsApp change, over one per webhook call**: Meta can batch more than one change into one call, and the trigger emits one item per change. `process-message` handles one item by design, and Execute Workflow's default `once` mode would merge a batch into one run, so `whatsapp-entry` runs it with `mode: each`.
- **Postgres chat memory, over n8n's in-process Simple Memory**: History in Postgres survives n8n restarts, and every queue-mode worker reads the same history. It also sits next to `inbound_messages`, so one retention rule prunes both.
- **Business content in mounted files, over a Config node**: The business facts, knowledge base, and prompt are plain files in git, checked by `tests/content.test.ts`, so changing a price or a prompt rule changes no workflow JSON. `config/config.json` is per-instance and gitignored, which keeps instance IDs out of the committed workflows.
- **Fixed IDs, over IDs that n8n assigns on import**: `scripts/manifest.ts` fixes every workflow and credential ID, so Execute Workflow references, credential references, and `errorWorkflow` stay valid across exports and fresh installs. `pnpm run check` rejects an unknown credential ID.
- **Idempotency enforced by the database, over checking first**: `message_id` is the primary key, and one statement inserts with `ON CONFLICT DO NOTHING` and counts the rows it added. Two concurrent deliveries of one message can't both pass, which a `SELECT` before an `INSERT` would allow.
- **Code nodes generated from TypeScript, over hand-written JavaScript**: Each Code node's logic is a pure `run()` in `src/nodes/*.ts`, typed, linted, and unit-tested, and `pnpm run build:workflows` bundles it into the node with esbuild. CI's `--check` run proves the committed JSON matches the source, and `pnpm run check` rejects any Code node missing from `CODE_NODES`. The cost is a build step and a workaround for the sandbox's disabled `Object.defineProperty`.
- **Publishing held back only by missing trigger credentials, over waiting for every credential**: `pnpm run setup` publishes every workflow except one whose trigger needs a credential that isn't set. A trigger can't activate without it: the WhatsApp Trigger, for example, registers its subscription with Meta on activation. Without third-party credentials, every external call fails as it would in an outage, so offline dev-harness calls exercise the real failure paths.
- **A static dev-harness path, over `dev/:target`**: n8n serves a path with a route parameter under the node's webhook ID, as `/webhook/40000000-aaaa-4bbb-8ccc-000000000001/dev/:target`, so a tunnel rule naming `/webhook/dev` would miss it. A static `/webhook/dev`, with the target in the body, keeps the harness at one predictable URL that a rule can block.
- **A frozen-`defineProperty` workaround, over dropping esbuild's output**: n8n's Code-node Task Runner disables `Object.defineProperty`, which esbuild's output relies on. `scripts/build-workflows.ts`'s `hardenAgainstFrozenDefineProperty` works around it, and a Vitest test that simulates the frozen sandbox covers it. Don't remove either when touching the build.
- **No error workflow on `load-context`, over one for every workflow**: `error-handler` calls `load-context` for `config.team_email`, and n8n guards only against a workflow naming itself as its own error workflow. A missing or unparseable mounted file would otherwise loop the two forever, so `load-context` names none and its callers keep theirs.
- **Wait 15 s after an n8n restart, over calling at once**: `/healthz` turns healthy before the publication reconciler (every 10 s by default) registers the new webhook routes. `pnpm run setup` waits those 15 s itself, then polls `dev-harness`'s webhook until it stops answering 404, and fails after 60 s (`waitForWebhookLive` in `scripts/lib/runtime.ts`).
- **n8n's own CLI, over the REST API, to import and export**: `import:workflow`, `export:workflow`, `import:credentials`, `export:credentials` and `publish:workflow` need no owner account, `--userId` or `--projectId` (checked against n8n `2.45.7` on 2026-11-11). `publish:workflow` takes effect only after an n8n restart, which `pnpm run setup` does only when it published something.

## Regenerating the diagrams

Each diagram's source is a JSON file in `docs/diagrams/`; archify renders the `*.html` page from it, and the `*.svg` image is that page's own export. Edit only the JSON, then regenerate the other two.

The diagram tool is [archify](https://github.com/tt-a1i/archify), a Node.js command-line tool that needs no install. Keep it outside this repo, so `pnpm run lint` doesn't scan its files, and set `ARCHIFY` to its `bin/archify.mjs`. These sources were validated, delivered and exported with archify v3.2.0.

Run the commands from the repo root, because each source's `meta.output` path is relative to it. The five sources and their types:

| Source | Type |
|---|---|
| `architecture.json` | `architecture` |
| `message-intake.json`, `message-reply.json` | `sequence` |
| `message-lifecycle.json` | `lifecycle` |
| `personal-data.json` | `dataflow` |

For one diagram, with its `<type>` and `<name>`:

1. `node "$ARCHIFY" validate <type> docs/diagrams/<name>.json --quality showcase --json`, after every edit, until it reports all 9 artifact checks passing with 0 composition errors and 0 warnings.
2. `node "$ARCHIFY" deliver <type> docs/diagrams/<name>.json docs/diagrams/<name>.html --quality showcase --json` writes the page.
3. Open the page in a browser, choose **Export**, then **SVG**, and save the download over `docs/diagrams/<name>.svg`, which the docs embed.
4. `node "$ARCHIFY" visual-check <copy>.html --json` checks a copy of the page in a real browser at four desktop sizes. It writes PNG screenshots next to the page, so run it on a copy in an empty directory outside the repo. The two sequence diagrams are taller than one 1440 by 900 screen, so it reports a page scroll for them.
