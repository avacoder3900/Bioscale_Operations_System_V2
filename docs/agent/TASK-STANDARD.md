# Task standard

What a good item on the daily list looks like. It applies to everyone who writes
one: a person typing, a voice note, a meeting, a Claude session, an MCP call.

The rules live in code at `src/lib/server/list/task-standard.ts`
(`TASK_STANDARD_TEXT`). Every prompt and tool description imports that text.
The block below is the same text; a unit test fails if the two drift apart, so
change both together.

<!-- standard:start -->
A good task has five parts.

1. Short line (the title): 3 to 9 words. It starts with a verb, or names the thing and the action. It names the specific object: the part, device number, document or experiment. A teammate who was not in the room must understand it on its own.
   - Never use "look into", "work on", "follow up", "stuff", "things", "etc", "various", or "improve" with no object.
   - No meeting-speak, no filler, no full stop at the end, no ticket-style prefix.
   - Good: "Cut aluminum shim on the Cricut", "Measure 3 structure bottoms at the rail seat", "Label finished-goods area for boxed SPUs".
   - Bad: "Shim improvements", "Look into linear rail stuff", "Follow up on ROG".
2. Description: one to three sentences in plain words. Why this exists, and anything a teammate needs to start. Not a restatement of the short line.
3. Done when: one sentence that a second person could check.
4. Size: it fits in a day or less. If it does not, it has steps.
5. Owner: a named person, or a deliberate place in Holding.

Never invent facts, numbers, names or dates that are not in the source. If the source does not say, leave that part empty: the list flags what is missing and a person fills it in.
<!-- standard:end -->

## Where each part is stored

| Part | Field on `kanban_tasks` |
|---|---|
| Short line | `title` |
| Description | `description` |
| Done when | `dor.deliverable` (shown as "Done When" on the item page; older code calls it final output) |
| Steps | `deliverables[]` |
| Owner | `assignee`, or none for Holding |

No field was added for the standard.

## The needs-detail flag

`checkTask(task)` returns `{ ok, missing }`. `missing` holds any of:

| Kind | Fires when |
|---|---|
| `clear_title` | The short line is under 3 or over 9 words, uses a banned word, reads like speech, ends with a full stop, or starts with a ticket-style prefix. |
| `description` | There is no description, or it only repeats the short line. Lines the voice pipeline adds for the record ("Voice note …, recorded …", "Suggested owner: …") do not count. |
| `done_when` | `dor.deliverable` is empty. |
| `steps` | The estimate is over one day (or the item type is milestone) and there are no steps. |

It is worked out every time an item is read and never stored, so old and
hand-typed items are covered with no migration. Routine items, review items and
system items are exempt. Closed items are not flagged.

What the flag does:

- Every list row and the item page show a quiet chip, for example "Needs: Done Criteria". It opens the item page on the first missing part.
- Holding and Team have a "Needs Detail" filter with a count.
- A flagged item may sit on any list. It may not be handed to an agent: Spawn refuses and names what is missing. The check runs on the server.
- A voice note that clearly supplies a missing part fills it. It never overwrites a part that is already there.
