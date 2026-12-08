# Architecture

One standalone Apps Script project runs the public webhook and a five-minute trigger. The owner configures one active Telegram group per deployment. A group ID check happens before accessing Sheets, and a second check verifies the registered group. Run separate deployments and use separate bot tokens for additional groups.

| Module | Responsibility |
| --- | --- |
| Entry.js | Setup, secret validation, filtering, webhook dispatch and optional polling |
| Store.js | Sheet repository, lazy reads, script-wide locking and event write plans |
| Handlers.js | Registration, task administration, conversational forms and progress |
| Domain.js | Scheduling and date utilities, validation and Telegram text formatting |
| Scheduler.js | Weekly runs, deadline reminders, dashboard, reporting and usage accounting |
| Telegram.js | API client, persistent outbound queue, backoff and delivery effects |

## Data and recovery

Google Sheets stores two columns per table, a text key and a JSON record. The nine tabs separate tasks, members, progress history, check-ins, settings, conversation state, processed updates, scheduled jobs and audit records. Task IDs stay fixed after creation. Telegram user, group and message IDs are stored as strings. The check-in key includes the task version and Monday's date. Reassigning, cancelling and reopening invalidate old callbacks. Overdue labels use the local date and task status.

Each recognized event first computes a write plan. Under the script lock, the bot saves that plan, applies idempotent keyed writes, flushes the spreadsheet, and marks the event complete. A later request or the next trigger applies an interrupted plan before processing new events. The polling fallback acknowledges offsets only after processing. The webhook filters ordinary chatter and accepts only bot commands, callbacks, and direct replies to this bot. When the bot is a group admin, Telegram can still deliver ordinary messages to the endpoint. The filter discards those before writing them. Conversation replies require the exact bot prompt ID and the initiating user's group identity. Anonymous admin messages are ignored because they lack a usable member identity.

Scheduled slots and notifications use stable keys. The outbound queue prioritizes interactive work. It probes Telegram once per delivery attempt, stops at its pace limit, applies `retry_after` to the whole bot, and backs off for retryable edits and pins. Telegram's send API has no idempotency key. If a new send times out or fails with a server error, delivery is marked uncertain to avoid sending the same notification twice. A single notification can therefore be missed. Inspect `/quota` and the private ScheduledJobs tab. Users can reopen a prompt with `/update ID` or `/task`. Use `/dashboard reset` when recovering a deleted or uncertain dashboard and unpin the previous dashboard manually if it still exists.

The dashboard displays up to twelve open tasks plus totals. Reports split across Telegram messages if needed. The Sheet retains task and progress history. Daily cleanup removes a bounded number of eligible processed updates and terminal jobs. At this scale, lazy full-table reads avoid repeated per-record reads. Archive older history in a private backup Sheet if the data outgrows that model.

## Deployment constraints

Apps Script exposes query parameters to `doPost` and does not expose arbitrary request headers. Use a long secret query parameter, keep the webhook URL private, and register one Telegram connection to reduce lock contention. The handler returns a minimal HTML response to avoid the documented Content Service redirect. Verify the deployed web app's real status via Telegram webhook health. Use the trigger-based polling fallback if the deployment cannot deliver a successful webhook response.

The endpoint and scheduler use the deployment owner's Apps Script permissions. Apps Script setup functions check the script owner's configured active identity. Internal functions use Apps Script's private trailing-underscore convention. The production manifest uses SpreadsheetApp, UrlFetchApp, ScriptApp, Script Properties, and active-user email during owner setup. The application needs no Advanced Google Service and makes no calls to any paid service.
