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

### Moving to another group (about one minute)

1. Add @YourBot to the new group and promote it to admin with **Delete Messages** and **Pin Messages** only.
2. As the configured admin (`ADMIN_ID`), send `/setup@YourBotUsername` in the new group. In a forum, send it in the topic you want the bot to use.
3. The bot updates `GROUP_ID` itself, replies with a ✅/❌ checklist of its permissions, and pins a new board. If anything shows ❌, fix it and send `/setup` again.

No editor steps, no `beginGroupSwitch`, and no webhook changes are needed: the webhook is not tied to a group. Only the `ADMIN_ID` user can do this. If Telegram upgrades a basic group to a supergroup (which changes its ID), the bot follows the new ID and moves its records automatically. In the Apps Script editor, `setupStatus` logs the group, the bot's permissions, the webhook queue and triggers in one line. Records from the old group stay in the Sheet under the old group ID.

### Local development and clasp

```sh
git clone https://github.com/JaimieSE/Telegram-Capstone-Manager.git
cd Telegram-Capstone-Manager
npm test
```

Use a supported Node.js LTS and clasp 3.x. Enable the Apps Script API in the Gmail account's [Apps Script settings](https://script.google.com/home/usersettings). Install with `npm install -g @google/clasp@3`. Copy `.clasp.example.json` to `.clasp.json`, replace the placeholder with your Script ID, then run `clasp login`, `clasp status`, and `clasp push`. Check that status lists only the runtime sources and manifest. See [clasp setup and OAuth documentation](https://github.com/google/clasp). If clasp's shared OAuth client is unavailable, the editor upload path above remains available. For continued CLI usage, follow clasp's own-client setup using an unbilled Google Cloud project and store the downloaded client JSON outside the repository.

Deploy through the editor as described above, or add `"webapp": {"executeAs":"USER_DEPLOYING","access":"ANYONE_ANONYMOUS"}` to your local Apps Script manifest, push it, and run `clasp create-deployment --description "Initial web app"`. The webhook URL is `https://script.google.com/macros/s/DEPLOYMENT_ID/exec`. To release changes, push code, then update the existing deployment to a new version in the editor or run `clasp update-deployment DEPLOYMENT_ID --description "Release"` so the webhook URL remains stable. Run setup and maintenance functions from the Apps Script editor.

## Use it in Telegram

The bot keeps the chat clean: your command or reply is removed once it has been recorded in the Sheet. If something is wrong (a bad date, an unknown @name), your message stays and a short note explains why; the note removes itself after two minutes. Help and lists remove themselves after ten minutes.

### The weekly rhythm (Asia/Singapore)

| When | What happens |
| --- | --- |
| Monday 9 AM | One "New week" message: last week's tally, the next school deadline, and a ping for anyone without a task. Last week's message is removed. |
| Any time | Everyone posts what they're doing: `/task making dashboard`. A task card appears. The due date is that week's Friday unless you add one: `/task making dashboard \| 18/12`. |
| Friday 6 PM | Each open task's card is re-posted with a ping to its owner (the old card is removed, so there is only ever one card per task). |
| 9 AM on a task's own due date | If a task is due on a day other than the check-in day (e.g. `/task report \| 15/12`), its card is re-posted with a ⏰ Due today header and a ping to the owner. |
| Saturday 6 PM | Cards nobody answered are re-posted once more. |
| 9 AM, 7/3/1/0 days before | 🎓 Official school deadline reminder. Each reminder replaces the previous one for that deadline. |

### Task cards

```
Task:
Creating a dashboard
Assigned:
@john
Due:
Fri 11/12
Status:
⏳ In progress
[✅ Done] [❌ Not done]
```

- Only the assignee's taps count. Anyone else gets a private pop-up.
- **Done** edits the same card to `✅ Complete` and adds a line such as `John: 2 tasks left · next: Slides (Fri 18/12)` or `all tasks done 🎉`. The finished card removes itself after 24 hours. The Sheet and the pinned board keep the record.
- **Not done** posts a short prompt. Reply to it with a progress note. The note goes on the card (`❌ Not done — "waiting on data"`), and the due date carries over to next Friday. Your reply and the prompt are then removed.

### Manual and command menu

`/setup` posts a pinned **📖 How to use this bot** message that explains the weekly routine and the commands. Each new manual replaces the old one. It also fills in Telegram's command menu (type `/`). Group admins see the admin commands as well; everyone else sees only theirs. `/manual` re-posts the manual, for example after changing the schedule.

### Choosing which topics the bot uses

In a group with Topics turned on, the bot only takes commands in topics an admin has switched on. Everywhere else it stays silent and leaves messages alone.

- `/setup` in a topic makes it the **home topic**: task cards, Friday check-ins, the Monday message and the pinned board go there. That topic is switched on.
- `/setup deadlines` in another topic sends 🎓 school deadline reminders there instead.
- `/enable` in any other topic lets people use commands there too (for example `/mine`). `/disable` switches it off again. The home topic cannot be disabled.
- Done and Not done buttons and replies to the bot's prompts always work, because they belong to the bot's own messages.

Example: a **Tasks** topic as home, a **Deadlines** topic with `/setup deadlines`, and General left off so normal chat is never touched.

### The pinned board

A single pinned message, edited in place, shows **🎓 School deadlines** separately from **👥 Team tasks**, plus how many tasks were done this week. `/board reset` posts and pins a fresh one if it was deleted.

### Commands

| Who | Command | What it does |
| --- | --- | --- |
| Everyone | `/task what you are doing` | Add a task for yourself, due on the next check-in day |
| Everyone | `/task what you are doing \| 18/12` | Same, with your own due date (`18/12`, `18/12/2026` or `2026-12-18`) |
| Everyone | `/mine`, `/tasks` | Your open tasks, or everyone's |
| Everyone | `/done T2` | Mark one of your tasks done, in any order (`/done T2 T4` for several). Same as tapping ✅ on its card |
| Everyone | `/edit T3 new wording \| 18/12` | Change your task's wording, due date or both (`/edit T3 \| 18/12` changes only the date). Admins can edit anyone's. The card updates in place |
| Everyone | `/cancel T3` | Remove one of your own tasks |
| Everyone | `/deadline 18/12 Final report submission` | Add an official school deadline |
| Everyone | `/deadlines` | List official school deadlines |
| Everyone | `/deldeadline D1` | Remove a deadline you added |
| Everyone | `/help` | Commands for your role |
| Admin | `/task @john write report` | Add a task for someone. Or reply to their message with `/task` to turn it into their task |
| Admin | `/assign T3 @mary` | Hand a task to someone else (their card is re-posted with a ping) |

| Admin | `/deldeadline D1` | Remove any official deadline |
| Admin | `/schedule`, `/schedule check fri@18:00`, `/schedule deadlines 7,3,1,0` | View or change times |
| Admin | `/board`, `/board reset` | Refresh or re-create the pinned board |
| Admin | `/setup` | Make this group (or forum topic) the bot's home and check its permissions |
| Admin | `/setup deadlines` | Post official school deadline reminders in this topic |
| Admin | `/enable`, `/disable` | Switch the bot on or off for commands in this topic |
| Admin | `/manual` | Re-post and pin the user manual |
| Admin | `/quota` | Telegram usage and queue |

People are registered automatically the first time they use the bot. Someone needs to have used it once (for example with `/join`) before an admin can assign them by `@username`.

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
- `dist/Code.gs` is all modules in one file for the Apps Script editor. Rebuild it with `npm run build` after changing `src/`.

## Publishing an update

1. Open the Apps Script project, select all of `Code.gs`, and paste in the contents of `dist/Code.gs`. Save.
2. **Deploy → Manage deployments → ✏️ Edit → Version: New version → Deploy.** Keep the existing deployment so the webhook URL stays the same.
3. Run `setupStatus` once in the editor to confirm the webhook and permissions. A new `Deadlines` tab is created automatically on first use.
