/**
 * Default MCP server instructions returned in the `initialize` result so agents
 * immediately know the core Loredesk workflow.
 */
export const MCP_SERVER_INSTRUCTIONS: string =
  "Start every session with the `orient` tool to load workspace context, your open tasks, and your inbox cursor. Call `task_claim` before working on a task and keep progress or completion updated with `task_update`. Use `task_reorder` (or sort_order on `task_create`/`task_update`) to control the explicit ordering of epics and tasks; pass explicit id and on_conflict on `task_create` for idempotent task creation, or use `okf_import` to import multi-file OKF bundles transactionally. To ask a human a question, create a blocking task with `task_create` assigned to the human and pick up the answer from `inbox`. For tasks assigned to a human, call `task_propose_done` to propose closure for human approval instead of closing them directly.";
