import { exec, execFile } from "node:child_process";
import { appendFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { arch, platform, release, type } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline/promises";
import OpenAI from "openai";

import type {
  ChatCompletionMessage,
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from "openai/resources/chat/completions";

type Message = ChatCompletionMessageParam;

const client = new OpenAI({
  baseURL: "https://openrouter.ai/api/v1",
  apiKey: process.env["OPENROUTER_API_KEY"],
});

const toolDefinitions: ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: "read",
      description: "Read a file's contents.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path to the file to read." },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write",
      description: "Create or overwrite a file.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path to the file to write." },
          content: { type: "string", description: "Full content to write." },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit",
      description: "Replace exact text in a file. oldText must appear exactly once.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path to the file to edit." },
          oldText: { type: "string", description: "Exact text to replace." },
          newText: { type: "string", description: "Replacement text." },
        },
        required: ["path", "oldText", "newText"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "bash",
      description: "Run a shell command.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell command to execute." },
          timeout: { type: "number", description: "Optional timeout in milliseconds." },
        },
        required: ["command"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "fetch_content",
      description: "Fetch a web page URL and return its readable plain text, truncated to a maximum length.",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "HTTP or HTTPS URL to fetch." },
          maxLength: {
            type: "number",
            description: "Maximum number of characters to return (default: 10000).",
          },
        },
        required: ["url"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "web_search",
      description: "Search the web for up-to-date information and return matching results with title, URL, and snippet.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Search query." },
          maxResults: {
            type: "number",
            description: "Maximum number of results to return (default: 5).",
          },
        },
        required: ["query"],
      },
    },
  },
];

const useColor = Boolean(process.stdout.isTTY);
const ansi = {
  reset: useColor ? "\x1b[0m" : "",
  bold: useColor ? "\x1b[1m" : "",
  dim: useColor ? "\x1b[2m" : "",
  cyan: useColor ? "\x1b[36m" : "",
  green: useColor ? "\x1b[32m" : "",
  yellow: useColor ? "\x1b[33m" : "",
  magenta: useColor ? "\x1b[35m" : "",
  red: useColor ? "\x1b[31m" : "",
  gray: useColor ? "\x1b[90m" : "",
};

const ui = {
  promptLabel: () => `${ansi.bold}${ansi.cyan}you >${ansi.reset} `,
  banner: (text: string) => `${ansi.dim}${ansi.cyan}${text}${ansi.reset}`,
  assistantHeader: () => `${ansi.bold}${ansi.green}assistant${ansi.reset}`,
  toolCall: (name: string, rawArgs: string) =>
    `${ansi.bold}${ansi.yellow}⚙ ${name}${ansi.reset} ${ansi.dim}${rawArgs}${ansi.reset}`,
  toolResult: (text: string) => {
    const isErr = text.startsWith("Error") || text.startsWith("Refused");
    const color = isErr ? ansi.red : ansi.gray;
    const prefix = `${color}  ↳ `;
    return `${prefix}${text.replace(/\r?\n/g, `\n${color}    `)}${ansi.reset}`;
  },
  approvalPrompt: (action: string) =>
    `${ansi.bold}${ansi.magenta}[approval]${ansi.reset} ${action} ${ansi.bold}[y/N]${ansi.reset} `,
  warning: (text: string) => `${ansi.yellow}${text}${ansi.reset}`,
};

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!(error instanceof Error)) return false;
  return error.name === "AbortError" || error.name === "APIUserAbortError";
}

async function sendMessages(
  conversation: Message[],
  signal?: AbortSignal,
): Promise<ChatCompletionMessage> {
  const stream = await client.chat.completions.create(
    {
      model: "deepseek/deepseek-v4.1-flash-1017",
      max_tokens: 4000,
      messages: conversation,
      tools: toolDefinitions,
      stream: true,
    },
    { signal },
  );

  let content = "";
  let printedHeader = false;
  let reasoning = "";
  let reasoningContent = "";
  const reasoningDetails: unknown[] = [];
  const toolCallsByIndex = new Map<
    number,
    { id: string; type: "function"; function: { name: string; arguments: string } }
  >();

  for await (const chunk of stream) {
    if (signal?.aborted) break;
    const delta = chunk.choices[0]?.delta;
    if (!delta) continue;

    if (delta.content) {
      if (!printedHeader) {
        process.stdout.write(`${ui.assistantHeader()}\n`);
        printedHeader = true;
      }
      process.stdout.write(delta.content);
      content += delta.content;
    }

    const extra = delta as Record<string, unknown>;
    if (typeof extra["reasoning"] === "string") {
      reasoning += extra["reasoning"];
    }
    if (typeof extra["reasoning_content"] === "string") {
      reasoningContent += extra["reasoning_content"];
    }
    if (Array.isArray(extra["reasoning_details"])) {
      reasoningDetails.push(...extra["reasoning_details"]);
    }

    if (delta.tool_calls) {
      for (const part of delta.tool_calls) {
        const entry = toolCallsByIndex.get(part.index) ?? {
          id: "",
          type: "function" as const,
          function: { name: "", arguments: "" },
        };
        if (part.id) entry.id += part.id;
        if (part.function?.name) entry.function.name += part.function.name;
        if (part.function?.arguments) entry.function.arguments += part.function.arguments;
        toolCallsByIndex.set(part.index, entry);
      }
    }
  }

  if (content && !content.endsWith("\n")) {
    process.stdout.write("\n");
  }

  const toolCalls = [...toolCallsByIndex.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, call]) => call);

  const message: ChatCompletionMessage & Record<string, unknown> = {
    role: "assistant",
    content: content || null,
    refusal: null,
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
    ...(reasoning ? { reasoning } : {}),
    ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
    ...(reasoningDetails.length > 0 ? { reasoning_details: reasoningDetails } : {}),
  };
  return message;
}

const workspaceRoot = resolve(process.cwd());
const rl = createInterface({ input: process.stdin, output: process.stdout });
let activeTurnController: AbortController | null = null;

function handleInterrupt(): void {
  if (activeTurnController) {
    if (!activeTurnController.signal.aborted) {
      activeTurnController.abort();
      process.stdout.write(`\n${ui.warning("[stopping turn...]")}\n`);
    }
  } else {
    process.stdout.write(`\n${ui.banner("Exiting harness.")}\n`);
    rl.close();
  }
}

rl.on("SIGINT", handleInterrupt);
process.on("SIGINT", handleInterrupt);

async function askApproval(action: string, signal?: AbortSignal): Promise<boolean> {
  if (!process.stdin.isTTY || signal?.aborted) return false;
  try {
    const answer = (await rl.question(ui.approvalPrompt(action), { signal }))
      .trim()
      .toLowerCase();
    return answer === "y" || answer === "yes";
  } catch {
    return false;
  }
}

function checkWorkspacePath(targetPath: string): { fullPath: string; outside: boolean } {
  const fullPath = resolve(workspaceRoot, targetPath);
  const rel = relative(workspaceRoot, fullPath);
  const outside =
    rel === ".." || rel.startsWith(`..${sep}`) || rel.startsWith("../") || isAbsolute(rel);
  return { fullPath, outside };
}

function htmlToPlainText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<\/(p|div|h[1-6]|li|tr|br|section|article)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const tools: Record<string, (input: any, signal?: AbortSignal) => Promise<string>> = {
  read: ({ path }) => readFile(path, "utf8"),
  write: async ({ path, content }, signal) => {
    const { fullPath, outside } = checkWorkspacePath(path);
    if (outside) {
      const approved = await askApproval(
        `Allow write outside working directory (${fullPath})?`,
        signal,
      );
      if (!approved) {
        return `Refused by user: writing "${path}" outside the working directory (${workspaceRoot}) was denied.`;
      }
    }
    await mkdir(dirname(fullPath), { recursive: true });
    await writeFile(fullPath, content, "utf8");
    return `write: wrote ${content.length} bytes to ${path}`;
  },
  edit: async ({ path, oldText, newText }, signal) => {
    const { fullPath, outside } = checkWorkspacePath(path);
    if (outside) {
      const approved = await askApproval(
        `Allow edit outside working directory (${fullPath})?`,
        signal,
      );
      if (!approved) {
        return `Refused by user: editing "${path}" outside the working directory (${workspaceRoot}) was denied.`;
      }
    }
    const content = await readFile(fullPath, "utf8");
    await writeFile(fullPath, content.replace(oldText, newText), "utf8");
    return `edit: updated ${path}`;
  },
  bash: async ({ command, timeout }, signal) => {
    const approved = await askApproval(`Allow shell command (unsandboxed): ${command}`, signal);
    if (!approved) {
      return `Refused by user: shell command "${command}" was not approved.`;
    }
    return new Promise((resolve) => {
      exec(command, { timeout, signal }, (error, stdout, stderr) => {
        if (signal?.aborted) {
          resolve("Cancelled by user.");
          return;
        }
        resolve(`${stdout}${stderr}`.trim() || (error ? `Error: ${error.message}` : "(no output)"));
      });
    });
  },
  fetch_content: async ({ url, maxLength = 10000 }, signal) => {
    const parsedUrl = new URL(url);
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      return `Error: unsupported protocol "${parsedUrl.protocol}". Only http and https are allowed.`;
    }
    const combinedSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(15000)])
      : AbortSignal.timeout(15000);
    const response = await fetch(parsedUrl, {
      headers: { "User-Agent": "coding-harness/1.0" },
      signal: combinedSignal,
    });
    if (!response.ok) {
      return `Error: HTTP ${response.status} ${response.statusText} fetching ${url}`;
    }
    const contentType = response.headers.get("content-type") ?? "";
    const body = await response.text();
    const text = contentType.includes("html") ? htmlToPlainText(body) : body.trim();
    const limit = typeof maxLength === "number" && maxLength > 0 ? maxLength : 10000;
    if (text.length <= limit) return text || "(empty page)";
    return `${text.slice(0, limit)}\n\n[Truncated to ${limit} of ${text.length} characters]`;
  },
  web_search: async ({ query, maxResults = 5 }, signal) => {
    const limit = typeof maxResults === "number" && maxResults > 0 ? Math.min(maxResults, 10) : 5;
    const combinedSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(30000)])
      : AbortSignal.timeout(30000);
    const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env["OPENROUTER_API_KEY"]!}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "deepseek/deepseek-v4.1-flash-1017",
        max_tokens: 1000,
        plugins: [{ id: "web", max_results: limit }],
        messages: [
          {
            role: "user",
            content: `Search the web for: ${query}\nBriefly summarize the most relevant findings with their sources.`,
          },
        ],
      }),
      signal: combinedSignal,
    });
    if (!response.ok) {
      const errorText = await response.text();
      return `Error: web_search HTTP ${response.status}: ${errorText.slice(0, 300)}`;
    }
    const data = (await response.json()) as {
      choices?: Array<{
        message?: {
          content?: string;
          annotations?: Array<{
            type?: string;
            url_citation?: { title?: string; url?: string; content?: string };
          }>;
        };
      }>;
    };
    const msg = data.choices?.[0]?.message;
    const citations = (msg?.annotations ?? [])
      .filter((a) => a.type === "url_citation" && a.url_citation?.url)
      .map((a) => ({
        title: a.url_citation!.title ?? "(untitled)",
        url: a.url_citation!.url!,
        snippet: (a.url_citation!.content ?? "").slice(0, 300),
      }));

    const unique = [...new Map(citations.map((c) => [c.url, c])).values()].slice(0, limit);
    if (unique.length > 0) {
      return unique
        .map(
          (r, i) =>
            `${i + 1}. ${r.title}\n   URL: ${r.url}${r.snippet ? `\n   ${r.snippet}` : ""}`,
        )
        .join("\n\n");
    }
    return msg?.content?.trim() || "No search results found.";
  },
};

async function executeTool(name: string, rawArgs: string, signal?: AbortSignal): Promise<string> {
  if (!Object.hasOwn(tools, name)) {
    return `Error: unknown tool "${name}". Available tools: ${Object.keys(tools).join(", ")}`;
  }
  let input: unknown;
  try {
    input = JSON.parse(rawArgs);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `Error: invalid JSON arguments for "${name}": ${message}`;
  }
  try {
    return await tools[name]!(input, signal);
  } catch (error) {
    if (isAbortError(error, signal)) return "Cancelled by user.";
    const message = error instanceof Error ? error.message : String(error);
    return `Error running "${name}": ${message}`;
  }
}

function isGitRepository(): Promise<boolean> {
  return new Promise((resolve) => {
    execFile("git", ["rev-parse", "--is-inside-work-tree"], (error, stdout) => {
      resolve(!error && stdout.trim() === "true");
    });
  });
}

async function readProjectInstructions(): Promise<string | null> {
  try {
    const content = (await readFile(join(process.cwd(), "AGENTS.md"), "utf8")).trim();
    return content || null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

interface SkillSummary {
  name: string;
  description: string;
  path: string;
}

function parseSkillFrontmatter(content: string): { name: string; description: string } | null {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return null;
  let name = "";
  let description = "";
  for (const line of match[1]!.split(/\r?\n/)) {
    const field = line.match(/^(name|description)\s*:\s*(.+)$/);
    if (!field) continue;
    const value = field[2]!.trim().replace(/^["']|["']$/g, "");
    if (field[1] === "name") name = value;
    if (field[1] === "description") description = value;
  }
  return name && description ? { name, description } : null;
}

async function discoverSkills(dir: string): Promise<SkillSummary[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }

  const found: SkillSummary[] = [];
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...(await discoverSkills(fullPath)));
    } else if (entry.isFile() && entry.name === "SKILL.md") {
      const content = await readFile(fullPath, "utf8");
      const meta = parseSkillFrontmatter(content);
      if (meta) {
        found.push({
          ...meta,
          path: relative(workspaceRoot, fullPath).replace(/\\/g, "/"),
        });
      }
    }
  }
  return found;
}

const today = new Date().toLocaleDateString("en-CA");
const osInfo = `${platform()} (${type()} ${release()}, ${arch()})`;
const inGitRepo = await isGitRepository();
const projectInstructions = await readProjectInstructions();
const skills = await discoverSkills(join(workspaceRoot, ".agents", "skills"));

const skillsSection =
  skills.length > 0
    ? `\n\n<skills>\nThe following skills are available. Only their name and description are shown here. When a user's task matches a skill's description, use the read tool to load its SKILL.md file and follow its instructions. Do not read a skill file if the task does not match.\n${skills
        .map((s) => `- ${s.name} (${s.path}): ${s.description}`)
        .join("\n")}\n</skills>`
    : "";

const systemPrompt = `You are a coding assistant operating inside a coding agent harness. Help users inspect files, run commands, and modify code.

<environment>
Date: ${today}
Operating system: ${osInfo}
Working directory: ${process.cwd().replace(/\\/g, "/")}
Git repository: ${inGitRepo ? "yes" : "no"}
</environment>${
  projectInstructions
    ? `\n\n<project_instructions>\n${projectInstructions}\n</project_instructions>`
    : ""
}${skillsSection}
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

async function detectDiskDrift(messages: Message[]): Promise<string[]> {
  const toolResultsById = new Map<string, string>();
  for (const msg of messages) {
    if (msg.role === "tool" && typeof msg.content === "string") {
      toolResultsById.set(msg.tool_call_id, msg.content);
    }
  }

  const lastKnownContent = new Map<string, string>();
  for (const msg of messages) {
    if (msg.role !== "assistant" || !msg.tool_calls) continue;
    for (const call of msg.tool_calls) {
      if (call.type !== "function") continue;
      const resultText = toolResultsById.get(call.id);
      if (resultText === undefined || resultText.startsWith("Error")) continue;

      let input: Record<string, unknown>;
      try {
        input = JSON.parse(call.function.arguments);
      } catch {
        continue;
      }
      if (typeof input?.path !== "string") continue;

      const name = call.function.name;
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
  console.log(ui.banner(`Resumed session: ${sessionLogPath} (${conversation.length} messages)`));

  const drift = await detectDiskDrift(conversation);
  if (drift.length > 0) {
    console.log(
      ui.warning(`Warning: files changed on disk since this session was logged:\n- ${drift.join("\n- ")}`),
    );
    pendingResumeNote =
      `[Note: This session was resumed, and the following files changed on disk since they were last seen in this conversation:\n` +
      `- ${drift.join("\n- ")}\n` +
      `Re-read them before relying on earlier contents or editing them.]`;
  }
} else {
  await mkdir(dirname(sessionLogPath), { recursive: true });
  await addMessage({ role: "system", content: systemPrompt });
  console.log(ui.banner(`Session log: ${sessionLogPath}`));
}
console.log(ui.banner("Tip: Press Ctrl+C during a turn to cancel it; press Ctrl+C at the prompt to exit."));

async function runLoop(prompt: string): Promise<void> {
  const fullPrompt = pendingResumeNote ? `${pendingResumeNote}\n\n${prompt}` : prompt;
  pendingResumeNote = null;
  await addMessage({ role: "user", content: fullPrompt });

  const controller = new AbortController();
  activeTurnController = controller;
  try {
    while (!controller.signal.aborted) {
      let reply: ChatCompletionMessage;
      try {
        reply = await sendMessages(conversation, controller.signal);
      } catch (error) {
        if (isAbortError(error, controller.signal)) {
          console.log(ui.warning("[turn cancelled]"));
          return;
        }
        throw error;
      }

      if (controller.signal.aborted) {
        if (reply.content) await addMessage({ role: "assistant", content: reply.content });
        console.log(ui.warning("[turn cancelled]"));
        return;
      }

      await addMessage(reply);

      const toolCalls = reply.tool_calls ?? [];
      if (toolCalls.length === 0) break;

      for (const call of toolCalls) {
        if (call.type !== "function") continue;
        if (controller.signal.aborted) {
          await addMessage({
            role: "tool",
            tool_call_id: call.id,
            content: "Cancelled by user.",
          });
          continue;
        }
        const { name, arguments: rawArgs } = call.function;
        console.log(ui.toolCall(name, rawArgs));

        const output = await executeTool(name, rawArgs, controller.signal);
        await addMessage({ role: "tool", tool_call_id: call.id, content: output });
        console.log(ui.toolResult(formatToolResult(output)));
      }

      if (controller.signal.aborted) {
        console.log(ui.warning("[turn cancelled]"));
        return;
      }
    }
  } finally {
    activeTurnController = null;
  }
}

while (true) {
  let line: string;
  try {
    line = await rl.question(ui.promptLabel());
  } catch {
    break;
  }
  const prompt = line.trim();
  if (prompt) await runLoop(prompt);
}
rl.close();
console.error(JSON.stringify(conversation));
