# Capstone Manager Telegram Bot

Manage a capstone team from its existing Telegram group. Create and assign tasks, collect weekly progress, and keep a pinned dashboard current. Target recurring operating cost is **S$0** within the free service quotas below.

## Set up the bot

1. Create a blank private Google Sheet in your personal Gmail account. Copy the ID between `/d/` and `/edit` in its URL. The script creates its own tabs.
2. Open [@BotFather](https://t.me/BotFather), send `/newbot`, and choose a name and username ending in `bot`. Save the token privately. Use `/setjoingroups` to allow group membership and keep privacy mode enabled with `/setprivacy`. Leave paid broadcasts disabled.
3. Add the bot to your existing group. Promote it with **Delete Messages** and **Pin Messages**. Leave unnecessary admin permissions disabled. Use a private test group and a separate bot while setting up a trial deployment.
4. Create a blank standalone project at [Apps Script](https://script.google.com/home) using the same Gmail account that owns the Sheet. Copy its Script ID from Project Settings. Keep the automatically managed default Cloud project.
5. Upload the files in `src/` using clasp below, or copy each JavaScript module into its own Apps Script editor file. For manual upload, enable **Show appsscript.json manifest file in editor** under Project Settings and copy the repository manifest.
6. In **Project Settings → Script properties**, enter the values below. Use your Gmail address as `OWNER_EMAIL`. Generate the secret locally, for example with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`. Keep the Sheet and Script project private. Script editors can access the token and the data.
7. Get the group and administrator IDs without forwarding messages to a third party. As the future admin, send `/identify@YourBotUsername` in the group from your personal Telegram profile. In the Script editor run `inspectGroupSetup` and approve the requested permissions. The execution log lists the group and user IDs for matching setup commands. Enter your group's negative ID and your positive user ID in the properties below. This lookup must be done before registering a webhook.
8. Run `initialize` in the editor. It creates the Sheet tabs, authorizes the configured administrator by Telegram ID, and installs one five-minute trigger. In Telegram, the administrator and teammates can use `/join` after webhook registration.
9. Use **Deploy → New deployment → Web app**. Select **Execute as me** and **Who has access: Anyone**. Copy the `/exec` URL into `WEB_APP_URL`, then run `registerWebhook`. With clasp, use the CLI deployment option below. The public endpoint authenticates incoming updates with your secret parameter.
10. Send `/join@YourBotUsername`, then `/help` and `/dashboard`. Run `webhookHealth` in Apps Script to check for a growing pending queue or recent delivery errors. Confirm that the bot pins the dashboard. Run the [live acceptance checks](docs/TESTING.md) before using it for real tasks.

| Script property | Value |
| --- | --- |
| `OWNER_EMAIL` | Gmail address of the Apps Script owner |
| `BOT_TOKEN` | Private BotFather token |
| `BOT_USERNAME` | Bot's Telegram username without `@` |
| `SHEET_ID` | ID of the private Sheet |
| `GROUP_ID` | Negative Telegram group or supergroup ID |
| `ADMIN_ID` | Positive Telegram user ID of the initial project administrator |
| `WEBHOOK_SECRET` | Random URL-safe secret, at least 40 characters |
| `WEB_APP_URL` | Versioned Apps Script web app URL ending in `/exec` |

Set the final group type before deployment. If Telegram migrates a group to a supergroup, its ID changes. Back up the Sheet and plan a data migration with the owner before changing the configured group ID on an existing installation.

To move the bot to a different group, run `beginGroupSwitch` in the editor, add the bot to the new group, and send a fresh `/identify@YourBotUsername` there. Run `inspectGroupSetup`, verify the new IDs, then update `GROUP_ID` and `ADMIN_ID`. Run `initialize` and `registerWebhook` to resume delivery. The bot retains the old group's records under its old group ID.

### Local development and clasp

```sh
git clone https://github.com/JaimieSE/Telegram-Capstone-Manager.git
cd Telegram-Capstone-Manager
npm test
```

Use a supported Node.js LTS and clasp 3.x. Enable the Apps Script API in the Gmail account's [Apps Script settings](https://script.google.com/home/usersettings). Install with `npm install -g @google/clasp@3`. Copy `.clasp.example.json` to `.clasp.json`, replace the placeholder with your Script ID, then run `clasp login`, `clasp status`, and `clasp push`. Check that status lists only the runtime sources and manifest. See [clasp setup and OAuth documentation](https://github.com/google/clasp). If clasp's shared OAuth client is unavailable, the editor upload path above remains available. For continued CLI usage, follow clasp's own-client setup using an unbilled Google Cloud project and store the downloaded client JSON outside the repository.

Deploy through the editor as described above, or add `"webapp": {"executeAs":"USER_DEPLOYING","access":"ANYONE_ANONYMOUS"}` to your local Apps Script manifest, push it, and run `clasp create-deployment --description "Initial web app"`. The webhook URL is `https://script.google.com/macros/s/DEPLOYMENT_ID/exec`. To release changes, push code, then update the existing deployment to a new version in the editor or run `clasp update-deployment DEPLOYMENT_ID --description "Release"` so the webhook URL remains stable. Run setup and maintenance functions from the Apps Script editor.

## Use it in Telegram

Members and admins use the same group. Use the bot's username suffix, such as `/task@YourBotUsername`, if several bots share the group.

| Who | Action | How |
| --- | --- | --- |
| Anyone in the group | Register | `/join` |
| Member | List assigned open tasks | `/mine` |
| Member | Submit progress early | `/update T123`, then reply directly to the bot prompt |
| Assignee | Answer weekly check-in | **Done** completes the task. **Not done** opens a required progress reply |
| Member | Include a blocker or estimate | Use pipe separators, as in `Prototype printed \| Awaiting bolts \| 2026-12-16`. For an ETA without a blocker, leave the middle field empty. A remark by itself also works. |
| Admin | Create a task in one message | `/task making dashboard` saves the description, records who added it, and assigns it to you. The weekly check-in applies automatically. Add a deadline later with `/edit` if needed |
| Admin | Create a task using the form | `/task`, then follow prompts. Reply to an existing text or caption with `/task@YourBotUsername` to prefill the description |
| Admin | Find Telegram IDs | `/members` |
| Admin | Assign or reassign | `/assign T123 USER_ID` |
| Admin | Edit task details | `/edit T123 Build CAD model \| Mechanical \| high \| 2026-12-16` |
| Admin | Cancel or reopen | `/cancel T123` or `/reopen T123` |
| Admin | View or change schedule | `/schedule`, `/schedule check fri@18:00`, `/schedule deadlines 3,1` |
| Admin | Refresh dashboard | `/dashboard`. If the message was deleted, use `/dashboard reset` |
| Admin | Check estimated quotas and queue | `/quota` |
| Anyone | Get help or exit a conversation | `/help` (or `/start`) explains each available command. `/stop` exits the current conversation |

Directly reply to the specific bot prompt so it can bind the response to your conversation. Register each assignee with `/join` before assigning tasks. Telegram may queue replies behind the group rate limit. Allow up to one scheduler interval under light load.

Default times are Monday 09:00 briefing, Friday 18:00 check-in, Saturday 18:00 follow-up, and Sunday 20:00 report, all Asia/Singapore. Deadline reminders use calendar days, three days and one day ahead by default. The scheduler runs approximately every five minutes. A missed weekly slot can catch up later on the same day. The follow-up must be later in the same Monday–Sunday week than the check-in.

In forum groups, an administrator can send `/identify@YourBotUsername` in a topic to make it the command and reminder topic. Commands and prompt replies elsewhere are ignored. Use `/dashboard reset` to create a dashboard in the new topic, and unpin the old dashboard if needed.

The bot removes recognized commands and direct replies to your active bot prompt after processing them, using its Delete Messages permission. It leaves ordinary conversation and any original message you replied to in place. Its confirmations use Telegram's silent delivery. Telegram may still deliver a notification for a user's message before it can be removed. Inline check-in buttons create no user chat message.

Check-in cards show **Done** and **Not done**. Done completes the task and updates the card. Not done opens a progress prompt. The bot records the reply in the restricted Sheet and removes the original input message. Weekly reports show progress status and whether a blocker was reported.

## Costs and service limits

| Dependency | Account or requirement | Recurring cost and limits |
| --- | --- | --- |
| Google Sheets and Apps Script | Free personal Google account and space for one private Sheet | **S$0**. Apps Script publishes 20,000 URL Fetch calls per day, 90 minutes of trigger runtime per day and 6 minutes per execution for consumer accounts. Account quotas are shared and may change. The runtime uses built-in Apps Script services with the default Cloud project. No billing account or card is required for this setup. |
| Telegram Bot API | Free Telegram account, existing group, BotFather token and permission for the bot to pin | **S$0**. The bot sends at most one queued operation every 3.5 seconds per group. Telegram publishes a group cap of 20 messages per minute. Incoming update retention is up to 24 hours. Paid broadcasting and Premium are unnecessary. |
| GitHub | Public source repository. A GitHub account is needed only for repository changes | **S$0**. No GitHub Actions jobs or running server. |
| Node.js and clasp | Optional local tooling for development and release | **S$0**. Node.js runs the tests. The bot runs solely on Google after release. |
| ChatGPT and Codex | Used to develop this repository | **S$0** runtime cost. No account or subscription is used by the bot. |

The bot tracks its own calls and trigger time. It defers background work at 3,000 tracked calls or 55 tracked trigger minutes in a Singapore calendar day, caps tracked calls at 4,000, and pauses scheduler work at 60 tracked minutes. This is an internal budget, since provider reset windows and usage from other scripts can differ. The queue honors Telegram `retry_after` and surfaces failed or uncertain sends in `/quota`. Keep this deployment scoped to a capstone-sized team and archive historical data as the Sheet grows.

If Telegram repeatedly reports a non-2xx webhook response even though the bot acts on messages, use `usePolling` in the Apps Script editor. It removes the webhook without dropping queued updates and switches the same trigger to fetch up to ten updates per run while preserving its offset. Polling is a free compatibility fallback and increases interaction latency. Run `registerWebhook` to return to webhook mode. Neither mode needs additional services. If a credential leaks, use BotFather to revoke and replace the token, generate a new webhook secret, and register the webhook again.

[Apps Script quotas](https://developers.google.com/apps-script/guides/services/quotas) · [Default Cloud projects](https://developers.google.com/apps-script/guides/cloud-platform-projects) · [Telegram bot limits](https://core.telegram.org/bots/faq) · [Telegram Bot API](https://core.telegram.org/bots/api)

## Project files

- `src/` contains the Apps Script manifest and runtime modules.
- `test/` contains local tests with mocked Google and Telegram services.
- `docs/` explains [architecture](docs/ARCHITECTURE.md) and [testing](docs/TESTING.md).
