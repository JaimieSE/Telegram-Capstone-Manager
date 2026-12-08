# Testing

Run `npm test` in the repository root. The suite runs with Node's built-in test runner and mocked Google and Telegram services. Use a spare bot, private Telegram group, private Sheet and consumer Gmail account for the live checks.

| Check | Expected result |
| --- | --- |
| Google setup with default Cloud project and no billing account | `initialize` creates all nine tabs and a single time trigger. A second run preserves data and replaces that trigger. |
| Webhook registration and health | Telegram records the endpoint. `/join` returns success and pending updates drain. Ordinary chatter and commands from a different group add no event records. A request with an incorrect secret changes no rows. |
| Bootstrap security | Only the configured Telegram ID can administer the project. A different group administrator using `/task` receives a permissions response. |
| Create and convert | Complete the guided flow once from scratch and once by replying to an existing group message. Verify both records, then edit, reassign, cancel and reopen one. |
| Check-in schedule | Move `check` and `follow` to upcoming times in the same Singapore week. Open tasks each get one tagged prompt. Another member cannot answer. The original assignee cannot answer a stale prompt after reassignment. |
| Check-in answers | **Done** completes a task, edits the card and stops its reminders. **Not done** requires a direct reply with a valid remark. A reply to a different prompt does not count. Enter an optional blocker and ETA, and verify history. |
| Group history and topic scope | With Delete Messages enabled, send a known command and reply to its matching bot prompt. Verify that both inputs disappear and bot messages remain. Verify that ordinary chat, commands in other topics, and source messages used to create tasks remain. |
| Follow-up and weekly carryover | Leave one task unanswered and select **Not done** on another without providing a remark. Verify both are followed up once. An incomplete task remains open for the next week's check-in. |
| Deadline and report | Set deadlines 3 and 1 days away, plus a past deadline. Confirm reminder messages and overdue marking. Schedule the report, confirm status and remarks, and verify that repeated ticks produce no duplicate report. |
| Dashboard | Verify that the message is pinned. Change a task and confirm that the same message ID is edited after the next scheduler tick. Delete it and verify `/dashboard reset` can recover it. |
| Duplicate update | Capture a synthetic test update for the test group, submit it twice to the test webhook with the proper secret, and confirm one set of writes and one response. Keep the secret out of shared logs. |
| Polling fallback | Run `usePolling`. Confirm that a command is handled by the trigger within a few minutes. Run `registerWebhook` and confirm delivery returns to webhook mode. |
| No billing | Complete the preceding checks with the consumer account and its default Apps Script Cloud project, without a payment profile or billing link. |

Restore the default schedules in the test group after schedule checks if the deployment will be reused. Never share the webhook registration URL with the secret attached.
