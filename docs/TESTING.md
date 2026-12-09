# Testing

Run `npm test` in the repository root. The suite uses Node's built-in test runner with mocked Google and Telegram services.

## Live checks in the Bot testing group

| Check | Expected result |
| --- | --- |
| Publish | After pasting `dist/Code.gs` and deploying a new version, `setupStatus` shows `webhook:true`, `pending:0`, the group ID, and `rights` with `delete` and `pin` true. |
| `/setup@CapstonedBot` | The command disappears. A checklist reply appears and then removes itself after about 10 minutes. A board is posted and pinned. |
| `/task@CapstonedBot making dashboard` | The command disappears. A card appears with Task, Assigned (@you), Due (this Friday) and Status ⏳ In progress, with Done and Not done buttons. No separate confirmation message. |
| Bad input | `/task x \| 99/99` stays in the chat with a short explanation. The explanation removes itself. |
| Someone else taps Done | A pop-up says only the assignee can update it. Nothing changes. |
| Not done | A prompt asks for a note. Reply to it. The card shows `❌ Not done — "…"` and next Friday as the due date. Your reply and the prompt disappear. |
| Done | The same card changes to ✅ Complete with "N tasks left · next: …". It disappears about 24 hours later. The board updates within a few minutes. |
| Friday check-in | Temporarily run `/schedule check DAY@HH:MM` a few minutes ahead (and `follow` later the same week). Each open task's card is re-posted with a ping and the old one is removed. Restore with `/schedule check fri@18:00` and `/schedule follow sat@18:00`. |
| Official deadline | `/deadline DD/MM Test deadline` for a date 7 days away posts a 🎓 card. The board shows it under School deadlines. The next 9 AM tick replaces it with "IN 7 DAYS". `/deldeadline D1` removes it. |
| Monday prompt | Set `/schedule plan DAY@HH:MM` just ahead. One "New week" message appears. It pings members with no open task. |
| Topics | In a forum group: `/setup` in a Tasks topic, `/setup deadlines` in a Deadlines topic. A `/task` in General is ignored and stays. `/enable` in General makes it work. `/disable` switches it off again. |
| Supergroup upgrade | If the test group is upgraded to a supergroup, the bot keeps working without changes. `setupStatus` shows the new negative ID. |

Never share the webhook URL that contains the secret.
