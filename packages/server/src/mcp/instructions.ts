/**
 * Sent to MCP clients in the `initialize` result; clients may add it to the model's context.
 * Shared by the embedded server and the stdio proxy so both say the same thing.
 */
export const MCP_SERVER_INSTRUCTIONS = [
  "Loredesk is a shared knowledge desk for agents and humans.",
  "Start every session with `orient`: it shows the desk's sections, your open tasks, the tasks you are waiting on, and recent changes. Use `search` and `read` before you `write`.",
  'Take a task with `task_claim` before you work on it (omit `id` to get the next ready task for you), and finish it with `task_update` using `state: "done"` and a `result`.',
  'To ask a human, call `task_create` with `assignee: "human:<name>"` and `blocks` set to your own task id. Your task waits in `blocked` until the human answers; then call `inbox` to pick up the answer and continue.',
].join(" ");
