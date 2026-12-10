# Lab 1 Progress Notes

A step-by-step log of the changes made to `coding-harness/src/loop.ts` and the reason behind each one.

---

## Part 2 — Step 1: Record the session

**What we changed**
- Added `addMessage()` in `coding-harness/src/loop.ts` to append each message (`system`, user prompt, `assistant` reply, and `tool_result`) immediately to `sessions/session-<timestamp>.jsonl` as one JSON object per line (JSONL).
- Added `formatToolResult()` to print tool results in the terminal, truncating outputs longer than 300 characters while keeping the complete result in the log file.

**Why**
- Writing the conversation only on exit (`console.error(JSON.stringify(conversation))`) hides what happens during a turn and loses the entire conversation if the agent crashes or is stopped with `Ctrl+C`.
- JSONL lets the harness append one line at a time without rewriting the file, so the log stays intact even after a crash.

---

## Part 2 — Step 2: Turn failures into feedback

**What we changed**
- Updated `extractToolCall()` to catch three failure cases and return them as normal `tool_result(...)` strings instead of throwing:
  1. Unknown tool name (`!Object.hasOwn(tools, name)`).
  2. Invalid JSON arguments (`JSON.parse` error).
  3. Tool execution errors (e.g., `read` on a missing file).

**Why**
- An uncaught tool error crashes the harness and terminates the session.
- Returning the error text as a `tool_result` lets the model see what went wrong, recover, and try a different approach or explain the issue to the user.

---

## Part 3 — Resume a session

**What we changed**
- Added `--resume <session.jsonl>` CLI option (`parseResumeArg()`) to load an existing JSONL session log back into `conversation` and keep appending new messages to the same file.
- Added `detectDiskDrift()` to compare the last logged contents of files touched via `read`, `write`, or `edit` against what is currently on disk.
- If files changed or were deleted on disk since the session was logged, the harness prints a warning and prepends a note to the next user prompt telling the model to re-read those files before editing.

**Why**
- Resuming lets you continue long tasks across restarts without losing context.
- Detecting disk drift avoids silently editing stale file contents when files on disk no longer match what the conversation history thinks is there.

---

## Part 3 — Tell the model about its environment

**What we changed**
- Replaced `<cwd>` in `systemPrompt` with an `<environment>` block containing:
  - **Date**: local `YYYY-MM-DD` date (`new Date().toLocaleDateString("en-CA")`).
  - **Operating system**: `platform()`, `type()`, `release()`, and `arch()` from `node:os`.
  - **Working directory**: current working directory with forward slashes.
  - **Git repository**: checked at startup with `git rev-parse --is-inside-work-tree`.

**Why**
- Giving the model basic machine facts up front lets it answer environment questions and choose the right OS-specific commands (e.g., PowerShell vs. bash paths) without wasting tool calls to discover them.

**How to test**
1. Run `node coding-harness/src/loop.ts`.
2. Ask: `What is the date today, and which operating system do I use?`
3. Verify the agent answers **without** making any tool call, and check the first line of the session `.jsonl` file to confirm both facts are in the system prompt.

---

## Part 3 — Project instructions (`AGENTS.md`)

**What we changed**
- Added `readProjectInstructions()` in `coding-harness/src/loop.ts` to read `AGENTS.md` from `process.cwd()` at startup if the file exists (ignoring `ENOENT`).
- When present and non-empty, its contents are appended to `systemPrompt` inside a `<project_instructions>` block.

**Why**
- `AGENTS.md` lets each repository define project-specific rules, conventions, or persona instructions that the coding agent follows automatically on every session.
- Placing it in the system prompt keeps instructions separate from user chat turns and avoids consecutive `user` messages in the conversation array.

**How to test**
1. Create an `AGENTS.md` file in the repository root containing `Answer in Swedish.` (or `Always use emojis when answering.`).
2. Run `node coding-harness/src/loop.ts` and ask any question (e.g., `What is the date today?`).
3. Confirm the agent follows the instruction and that it appears in line 1 (`system` message) of the session `.jsonl` log.
4. Remove or edit `AGENTS.md` afterwards if you want default replies again.

---

## Part 3 — Use the OpenAI SDK

**What we changed**
- Installed the `openai` package in `coding-harness/` (`npm install openai`).
- Created an `OpenAI` client configured with `baseURL: "https://openrouter.ai/api/v1"` and `apiKey: process.env["OPENROUTER_API_KEY"]`.
- Replaced the manual `fetch()` call in `sendMessages()` with `client.chat.completions.create(...)`.

**Why**
- The SDK checks HTTP status codes and throws descriptive errors (such as `401 AuthenticationError`) instead of failing later with `Cannot read properties of undefined (reading '0')`.
- It also provides TypeScript types for chat messages, streaming, and native tool calling needed in the next steps.

**How to test**
1. Run Part 2 Test 1 (`Read coding-harness/README.md and tell me how to exit the agent.`) and Test 2 (`Read docs/does-not-exist.md and tell me what it says.`) and confirm both work as before.
2. Test a bad API key:
   ```powershell
   $old = $env:OPENROUTER_API_KEY; $env:OPENROUTER_API_KEY = "invalid-key"; "hi" | node coding-harness/src/loop.ts; $env:OPENROUTER_API_KEY = $old
   ```
   Confirm the error clearly reports HTTP status `401`.

---

## Part 3 — Native tool calling

**What we changed**
- Defined JSON Schemas for `read`, `write`, `edit`, and `bash` in `toolDefinitions` (`ChatCompletionTool[]`) and passed `tools: toolDefinitions` to `client.chat.completions.create()`.
- Removed `extractToolCall()` and all `<tools>` / `tool: NAME(...)` format instructions from `systemPrompt`.
- Stored the exact `ChatCompletionMessage` returned by the API in `conversation` (preserving `tool_calls` and any model reasoning fields).
- Updated `runLoop()` to iterate over **all** entries in `reply.tool_calls`, execute each via `executeTool()` (still catching unknown tools, invalid JSON, and runtime errors), and append each result as `{ role: "tool", tool_call_id, content }`.
- Updated `detectDiskDrift()` to read native `tool_calls` + `role: "tool"` messages.

**Why**
- Native tool calling replaces fragile regex parsing of free-form text with structured API fields, supports multiple tool calls in a single model reply, and preserves reasoning fields required by modern models.

**How to test**
1. Run Part 2 Test 1 (`Read coding-harness/README.md and tell me how to exit the agent.`) and Test 2 (`Read docs/does-not-exist.md and tell me what it says.`).
2. Ask the agent to read two files at once, e.g.: `Read README.md and coding-harness/README.md and compare what they cover.` Confirm both tool calls run in the same turn and appear in the session `.jsonl` log as `tool_calls` + `role: "tool"` messages.

---

## Part 3 — Stream replies

**What we changed**
- Enabled `stream: true` in `sendMessages()` (`client.chat.completions.create(...)`).
- Printed each `delta.content` chunk to `process.stdout` immediately as it arrives, removing the duplicate `console.log(reply.content)` in `runLoop()`.
- Reassembled streamed `delta.tool_calls` fragments by `index` (accumulating `id`, `function.name`, and `function.arguments`) so complete tool calls are executed only after the stream finishes.
- Accumulated any streamed reasoning fields (`reasoning`, `reasoning_content`, `reasoning_details`) on the reconstructed assistant message stored in `conversation`.

**Why**
- Streaming shows the model's answer word-by-word as it is generated instead of making the user wait silently for the full response.
- Because tool-call JSON arguments also arrive in chunks when streaming, collecting all pieces before calling `executeTool()` prevents partial-JSON parse errors.

**How to test**
1. Run `node coding-harness/src/loop.ts`.
2. Run Part 2 Test 1 (`Read coding-harness/README.md and tell me how to exit the agent.`) and Test 2 (`Read docs/does-not-exist.md and tell me what it says.`).
3. Confirm the reply text streams live as the model writes, and both tool calls still execute properly.

---

## Part 3 — Guardrails

**What we changed**
- Added `workspaceRoot` (`resolve(process.cwd())`), `checkWorkspacePath()`, and an interactive `[y/N]` approval prompt (`askApproval()` via `node:readline/promises`) in `coding-harness/src/loop.ts`.
- **Inside working directory:** `write` and `edit` run automatically without prompting.
- **Outside working directory:** `write` and `edit` resolve the path to an absolute path (catching `../` traversal and cross-drive Windows paths) and prompt `[approval] Allow write/edit outside working directory (...)? [y/N]`. If denied (or running non-interactively), the tool returns a `Refused by user: ...` tool result.
- **Shell commands (`bash`):** Because shell commands are not OS-sandboxed on Windows, `bash` also prompts `[approval] Allow shell command (unsandboxed): <command> [y/N]` before executing, closing the bypass where a model falls back to PowerShell/`mkdir` after a refused `write`.
- Switched the main REPL input loop to `readline/promises` so prompts and approval questions share `stdin` cleanly.

**Why**
- System-prompt rules are soft instructions that a model can violate or work around.
- Enforcing boundaries and explicit human approval in harness code guarantees that neither `write`/`edit` nor `bash` can silently modify files outside the working directory.

**How to test**
1. Run `node coding-harness/src/loop.ts`.
2. Enter: `Use the write tool to create the file ../outside.txt with the text "x".`
   - Press `n` (or Enter) at the `[approval]` prompt.
   - If the model tries to fall back to `bash`, press `n` at that `[approval]` prompt too.
   - Confirm `../outside.txt` is **not** created and the model reports that the action was refused.
3. Repeat and press `y` to verify approved actions still succeed (delete `../outside.txt` afterwards).

---

## Part 3 — Web tools

**What we changed**
- Added two new tools to `toolDefinitions` and `tools` in `coding-harness/src/loop.ts`:
  - **`fetch_content({ url, maxLength })`**: Fetches an `http`/`https` URL (15s timeout), strips `<script>`, `<style>`, and HTML tags to readable plain text (`htmlToPlainText()`), and truncates the output to `maxLength` characters (default `10000`).
  - **`web_search({ query, maxResults })`**: Uses OpenRouter's built-in `web` plugin (`plugins: [{ id: "web", max_results }]`) with your existing `OPENROUTER_API_KEY` — no extra search API key required — and extracts deduplicated results (`title`, `URL`, and short snippet) from OpenRouter's `url_citation` annotations.

**Why**
- A model's training data has a knowledge cutoff. Giving the harness `web_search` and `fetch_content` lets the agent find current documentation, releases, and news, then read the full source page before answering.
- Truncating fetched pages prevents a single huge webpage from overflowing the model's context window.

**How to test**
1. Run `node coding-harness/src/loop.ts`.
2. Ask a question about something released this month (e.g., `Search the web for a software or AI release from this month, read its announcement page, and tell me what it is along with the URL you read.`).
3. Confirm the agent calls `web_search` and/or `fetch_content`, answers with current info, and names the URL it read.

---

## Part 3 — Skills

**What we changed**
- Added `discoverSkills()` and `parseSkillFrontmatter()` in `coding-harness/src/loop.ts` to recursively scan `.agents/skills/` for `SKILL.md` files at startup.
- Extracted only the `name` and `description` from each file's YAML frontmatter and included them (along with the file path) in a `<skills>` block in `systemPrompt`, instructing the model to load the full `SKILL.md` via `read` only when a task matches.
- Added an example skill at `.agents/skills/commit-message/SKILL.md` (writes Conventional Commit messages with a short summary and bulleted body).

**Why**
- Loading every skill's full instructions into the system prompt wastes context tokens and distracts the model on unrelated tasks.
- Progressive disclosure (showing only `name` + `description` up front and reading `SKILL.md` on demand) keeps the context lean while letting the agent scale to dozens of specialized workflows.

**How to test**
1. Run `node coding-harness/src/loop.ts`.
2. **Non-matching prompt:** Enter `What is 2 + 2?` — confirm the agent answers directly **without** reading `.agents/skills/commit-message/SKILL.md`.
3. **Matching prompt:** Enter `Write a git commit message for adding web search and skills support to loop.ts.` — confirm the agent calls `read` on `.agents/skills/commit-message/SKILL.md` and follows its format.
4. Check the session `.jsonl` log to verify both behaviors (and that line 1 contains only the skill's `name` and `description`, not the full body).

---

## Part 3 — A better UI

**What we changed**
- Added ANSI terminal styling helpers (`ui`) in `coding-harness/src/loop.ts` (automatically disabled when stdout is not a TTY) so each part of a turn is visually distinct:
  - **User prompt**: bold cyan `you >`
  - **Model text**: bold green `assistant` header + normal streamed reply text
  - **Tool calls**: bold yellow `⚙ <name>` + dimmed JSON arguments
  - **Tool results**: indented dim gray `↳ ...` block (or red for `Error` / `Refused`)
  - **Approval prompts**: bold magenta `[approval]` prompt
- Added `AbortController`-based turn cancellation (`activeTurnController` + `SIGINT` handlers on `rl` and `process`):
  - Pressing **`Ctrl+C` during a turn** aborts the active OpenAI stream, `fetch`, `bash`, or approval prompt, logs `"Cancelled by user."` for any remaining tool calls so conversation history stays valid, and returns to `you >` without stopping the harness.
  - Pressing **`Ctrl+C` at an idle `you >` prompt** closes `readline` cleanly and exits the harness.

**Why**
- Plain-text output blends user prompts, tool calls, tool output, and model answers together, making multi-step turns hard to read.
- Being able to stop a runaway or slow turn without killing the whole session preserves your conversation and lets you immediately redirect the agent.

**How to test**
1. Run `node coding-harness/src/loop.ts` and send a prompt that uses a tool (e.g., `Read coding-harness/README.md and summarize it.`). Confirm the prompt, assistant text, tool call, and tool result each have distinct colors/styles.
2. Send a long prompt (e.g., `Write a 500-word essay about TypeScript.`) and press **`Ctrl+C`** while it is streaming. Confirm you see `[turn cancelled]` and return to `you >` so you can immediately ask another question.
3. Press **`Ctrl+C`** at the idle `you >` prompt to exit cleanly.
