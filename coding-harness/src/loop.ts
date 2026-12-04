import { exec } from "node:child_process";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

interface Message {
  role: "system" | "user" | "assistant";
  content: string;
}

async function sendMessages(conversation: Message[]) {
  const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${process.env["OPENROUTER_API_KEY"]!}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "deepseek/deepseek-v4.1-flash-1017",
      max_tokens: 4000,
      messages: conversation,
    }),
  });
  const data = await response.json()
  return data.choices[0].message.content;
}

const tools: Record<string, (input: any) => Promise<string>> = {
  read: ({ path }) => readFile(path, "utf8"),
  write: async ({ path, content }) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content, "utf8");
    return `write: wrote ${content.length} bytes to ${path}`;
  },
  edit: async ({ path, oldText, newText }) => {
    const content = await readFile(path, "utf8");
    await writeFile(path, content.replace(oldText, newText), "utf8");
    return `edit: updated ${path}`;
  },
  bash: ({ command }) => new Promise((resolve) => {
    exec(command, (_error, stdout, stderr) => {
      resolve(`${stdout}${stderr}`.trim() || "(no output)");
    });
  }),
};

function extractToolCall(text: string): (() => Promise<string>) | null {
  for (const line of text.split("\n")) {
    const match = line.trim().match(/^tool:\s*(\w+)\((.*)\)$/);
    if (!match) continue;
    const name = match[1]!;
    const rawArgs = match[2]!;
    return async () => {
      if (!Object.hasOwn(tools, name)) {
        return `tool_result(${JSON.stringify(`Error: unknown tool "${name}". Available tools: ${Object.keys(tools).join(", ")}`)})`;
      }
      let input: unknown;
      try {
        input = JSON.parse(rawArgs);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return `tool_result(${JSON.stringify(`Error: invalid JSON arguments for "${name}": ${message}`)})`;
      }
      try {
        const result = await tools[name]!(input);
        return `tool_result(${JSON.stringify(result)})`;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return `tool_result(${JSON.stringify(`Error running "${name}": ${message}`)})`;
      }
    };
  }
  return null;
}

const systemPrompt = `You are a coding assistant operating inside a coding agent harness. Help users inspect files, run commands, and modify code.
<tools>
- read: Read a file's contents. Arguments: { "path": string }.
- write: Create or overwrite a file. Arguments: { "path": string, "content": string }.
- edit: Replace exact text in a file. oldText must appear exactly once. Arguments: { "path": string, "oldText": string, "newText": string }.
- bash: Run a shell command. Arguments: { "command": string, "timeout"?: number (ms) }.

When you want to use a tool, reply with exactly one line in the format:
tool: NAME({"arg": "value"})
Use compact single-line JSON with double quotes. After you receive a tool_result(...) message, continue the task. If no tool is needed, just respond normally with your answer.
</tools>

<cwd>
${process.cwd().replace(/\\/g, "/")}
</cwd>
`;

function parseResumeArg(argv: string[]): string | null {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--resume") {
      const value = argv[i + 1];
      if (!value) {
        console.error("Usage: node coding-harness/src/loop.ts [--resume <session.jsonl>]");
        process.exit(1);
      }
      return value;
    }
    if (arg.startsWith("--resume=")) {
      const value = arg.slice("--resume=".length);
      if (!value) {
        console.error("Usage: node coding-harness/src/loop.ts [--resume <session.jsonl>]");
        process.exit(1);
      }
      return value;
    }
  }
  return null;
}

function parseToolResult(content: string): string | null {
  if (!content.startsWith("tool_result(") || !content.endsWith(")")) return null;
  try {
    const parsed = JSON.parse(content.slice("tool_result(".length, -1));
    return typeof parsed === "string" ? parsed : null;
  } catch {
    return null;
  }
}

async function detectDiskDrift(messages: Message[]): Promise<string[]> {
  const lastKnownContent = new Map<string, string>();
  for (let i = 0; i < messages.length - 1; i++) {
    const msg = messages[i]!;
    const next = messages[i + 1]!;
    if (msg.role !== "assistant" || next.role !== "user") continue;

    const resultText = parseToolResult(next.content);
    if (resultText === null || resultText.startsWith("Error")) continue;

    for (const line of msg.content.split("\n")) {
      const match = line.trim().match(/^tool:\s*(\w+)\((.*)\)$/);
      if (!match) continue;
      const name = match[1]!;
      let input: Record<string, unknown>;
      try {
        input = JSON.parse(match[2]!);
      } catch {
        continue;
      }
      if (typeof input?.path !== "string") continue;

      if (name === "read") {
        lastKnownContent.set(input.path, resultText);
      } else if (name === "write" && typeof input.content === "string") {
        lastKnownContent.set(input.path, input.content);
      } else if (
        name === "edit" &&
        typeof input.oldText === "string" &&
        typeof input.newText === "string" &&
        lastKnownContent.has(input.path)
      ) {
        lastKnownContent.set(
          input.path,
          lastKnownContent.get(input.path)!.replace(input.oldText, input.newText),
        );
      }
    }
  }

  const changes: string[] = [];
  for (const [filePath, loggedContent] of lastKnownContent) {
    try {
      const currentContent = await readFile(filePath, "utf8");
      if (currentContent !== loggedContent) {
        changes.push(`modified: ${filePath}`);
      }
    } catch {
      changes.push(`deleted or unreadable: ${filePath}`);
    }
  }
  return changes;
}

const resumePath = parseResumeArg(process.argv.slice(2));
const sessionLogPath =
  resumePath ??
  join("sessions", `session-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`);
const conversation: Message[] = [];
let pendingResumeNote: string | null = null;

async function addMessage(message: Message): Promise<void> {
  conversation.push(message);
  await appendFile(sessionLogPath, `${JSON.stringify(message)}\n`, "utf8");
}

function formatToolResult(output: string, maxLength = 300): string {
  if (output.length <= maxLength) return output;
  return `${output.slice(0, maxLength)}... (${output.length} chars total)`;
}

if (resumePath) {
  const raw = await readFile(resumePath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    conversation.push(JSON.parse(line) as Message);
  }
  if (conversation.length === 0) {
    await addMessage({ role: "system", content: systemPrompt });
  }
  console.log(`Resumed session: ${sessionLogPath} (${conversation.length} messages)`);

  const drift = await detectDiskDrift(conversation);
  if (drift.length > 0) {
    console.log(`Warning: files changed on disk since this session was logged:\n- ${drift.join("\n- ")}`);
    pendingResumeNote =
      `[Note: This session was resumed, and the following files changed on disk since they were last seen in this conversation:\n` +
      `- ${drift.join("\n- ")}\n` +
      `Re-read them before relying on earlier contents or editing them.]`;
  }
} else {
  await mkdir(dirname(sessionLogPath), { recursive: true });
  await addMessage({ role: "system", content: systemPrompt });
  console.log(`Session log: ${sessionLogPath}`);
}

async function runLoop(prompt: string): Promise<void> {
  const fullPrompt = pendingResumeNote ? `${pendingResumeNote}\n\n${prompt}` : prompt;
  pendingResumeNote = null;
  await addMessage({ role: "user", content: fullPrompt });
  while (true) {
    const reply = await sendMessages(conversation);
    await addMessage({ role: "assistant", content: reply });
    console.log(reply);

    const toolCall = extractToolCall(reply);
    if (toolCall === null) break;

    const output = await toolCall();
    await addMessage({ role: "user", content: output });
    console.log(formatToolResult(output));
  }
}

process.stdin.setEncoding("utf8");
process.stdout.write("> ");
for await (const chunk of process.stdin as AsyncIterable<string>) {
  const prompt = chunk.trim();
  if (prompt) await runLoop(prompt);
  process.stdout.write("> ");
}
console.error(JSON.stringify(conversation));
