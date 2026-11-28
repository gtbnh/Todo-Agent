import { randomUUID } from "node:crypto";
import OpenAI from "openai";
import { z } from "zod";
import type { ChatMessage } from "../shared/chat.ts";
import { getModelClient, model, usingLocalApi } from "./model.ts";
import type { NewTask, Subtask, Task, TaskChanges, TaskStore } from "./task-store.ts";

export type { ChatMessage } from "../shared/chat.ts";

// 单轮对话最多调用模型与工具的轮数，避免模型反复试探导致请求失控。
const maxSteps = 8;

const filterSchema = z.enum(["all", "open", "done", "due_today", "overdue"]);
const isoDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "日期格式应为 YYYY-MM-DD");
const prioritySchema = z.enum(["low", "medium", "high"]);
const effortSchema = z.enum(["small", "medium", "large"]);
const titleSchema = z.string().trim().min(1).max(200);

const listArgs = z.object({ filter: filterSchema.default("all") });
const createArgs = z.object({
  title: titleSchema,
  dueDate: isoDateSchema.nullish(),
  priority: prioritySchema.nullish(),
  effort: effortSchema.nullish(),
  subtasks: z.array(titleSchema).max(20).optional(),
});
const updateArgs = z
  .object({
    id: z.string().min(1).optional(),
    title: titleSchema.optional(),
    done: z.boolean().optional(),
    dueDate: isoDateSchema.nullish(),
    priority: prioritySchema.nullish(),
    effort: effortSchema.nullish(),
  })
  .refine((args) => args.id !== undefined || args.title !== undefined);
const idArgs = z
  .object({ id: z.string().min(1).optional(), title: titleSchema.optional() })
  .refine((args) => args.id !== undefined || args.title !== undefined);
const addSubtaskArgs = z.object({ taskId: z.string().min(1), title: titleSchema });
const updateSubtaskArgs = z.object({
  taskId: z.string().min(1),
  subtaskId: z.string().min(1),
  done: z.boolean(),
});
const deleteSubtaskArgs = z.object({ taskId: z.string().min(1), subtaskId: z.string().min(1) });

const toolDefinitions: OpenAI.ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: "list_tasks",
      description:
        "读取任务清单。默认返回全部任务，可按待完成、已完成、今天到期或已逾期筛选。每条任务都带有 id，修改前必须先用它拿到最新 id。",
      parameters: {
        type: "object",
        properties: {
          filter: {
            type: "string",
            enum: ["all", "open", "done", "due_today", "overdue"],
            description: "all 全部；open 待完成；done 已完成；due_today 今天到期；overdue 已逾期。",
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_task",
      description: "新建一条待办任务，返回创建后的任务。",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string", description: "任务标题，1 至 200 个字符。" },
          dueDate: {
            type: "string",
            description: "截止日期，格式 YYYY-MM-DD；没有截止日期时省略。",
          },
          priority: { type: "string", enum: ["low", "medium", "high"] },
          effort: { type: "string", enum: ["small", "medium", "large"] },
          subtasks: {
            type: "array",
            items: { type: "string" },
            description: "可选，一次性创建的子任务标题列表。",
          },
        },
        required: ["title"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "update_task",
      description:
        "修改一条任务：标记完成或未完成、改标题、调整截止日期、优先级、工作量。id 和 title 至少给一个；只给 title 时按标题唯一定位，此时不会改名。传 null 可以清除截止日期、优先级或工作量。",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string", description: "任务 id，来自 list_tasks。" },
          title: {
            type: "string",
            description: "给了 id 时表示新标题；只给 title 时用于定位任务。",
          },
          done: { type: "boolean" },
          dueDate: { type: ["string", "null"], description: "YYYY-MM-DD；null 表示清除。" },
          priority: { type: ["string", "null"], enum: ["low", "medium", "high", null] },
          effort: { type: ["string", "null"], enum: ["small", "medium", "large", null] },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_task",
      description: "删除一条任务。id 和 title 至少给一个，给 title 时按标题唯一定位。",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string", description: "任务 id，来自 list_tasks。" },
          title: { type: "string", description: "任务标题，没有 id 时使用。" },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "add_subtask",
      description: "给已有任务添加一条子任务。",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string", description: "父任务 id。" },
          title: { type: "string", description: "子任务标题。" },
        },
        required: ["taskId", "title"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "update_subtask",
      description: "标记某条子任务完成或取消完成。",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          subtaskId: { type: "string" },
          done: { type: "boolean" },
        },
        required: ["taskId", "subtaskId", "done"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_subtask",
      description: "删除某条子任务。",
      parameters: {
        type: "object",
        properties: { taskId: { type: "string" }, subtaskId: { type: "string" } },
        required: ["taskId", "subtaskId"],
        additionalProperties: false,
      },
    },
  },
];

const functionTools = toolDefinitions.filter(
  (tool): tool is OpenAI.ChatCompletionFunctionTool => tool.type === "function",
);
const toolNames = new Set(functionTools.map((tool) => tool.function.name));

// 部分本地部署（例如 R1 的 llama.cpp 模板）不会生成结构化 tool_calls，
// 这时从正文里解析约定的 {"tool":"...","arguments":{...}} 文本协议。
function parseTextToolCall(content: string): { name: string; arguments: unknown } | undefined {
  const sources = [content.trim()];
  const fenced = content.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) sources.push(fenced[1].trim());
  const start = content.indexOf("{");
  const end = content.lastIndexOf("}");
  if (start !== -1 && end > start) sources.push(content.slice(start, end + 1));

  for (const source of sources) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(source);
    } catch {
      continue;
    }
    if (typeof parsed !== "object" || parsed === null) continue;
    const call = parsed as Record<string, unknown>;
    const name = call.tool ?? call.name ?? call.action;
    if (typeof name !== "string" || !toolNames.has(name)) continue;
    const args = call.arguments ?? call.args ?? call.parameters ?? {};
    return { name, arguments: args };
  }
  return undefined;
}

interface TaskView {
  id: string;
  title: string;
  done: boolean;
  dueDate: string | null;
  priority: string | null;
  effort: string | null;
  subtasks: Subtask[];
}

function taskView(task: Task): TaskView {
  return {
    id: task.id,
    title: task.title,
    done: task.done,
    dueDate: task.dueDate ?? null,
    priority: prioritySchema.safeParse(task.priority).success ? (task.priority ?? null) : null,
    effort: effortSchema.safeParse(task.effort).success ? (task.effort ?? null) : null,
    subtasks: Array.isArray(task.subtasks) ? task.subtasks : [],
  };
}

function subtasksOf(task: Task): Subtask[] {
  return Array.isArray(task.subtasks) ? [...task.subtasks] : [];
}

function localDate(now = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function weekdayName(now = new Date()): string {
  return ["周日", "周一", "周二", "周三", "周四", "周五", "周六"][now.getDay()] ?? "";
}

function systemPrompt(nativeTools: boolean): string {
  const toolSection = nativeTools
    ? `工具调用方式：
- 用工具调用完成操作，不要用文字描述操作。
- 不需要工具时直接回答，不要为了凑工具而调用工具。`
    : `工具调用方式：
- 只要用户的话涉及任务清单（新增、查看、完成、修改、删除、子任务），你必须先单独输出一行 JSON 声明操作，不要加任何解释，然后立即停止：
  {"tool":"create_task","arguments":{"title":"买牛奶"}}
  可用工具：${[...toolNames].join("、")}。
- 系统会把工具返回结果发给你，你只用自然语言总结给用户，不要复述原始结果、不要贴 JSON。
- 没有收到工具结果前，绝对不要声称操作已完成，也不要凭空描述清单内容。

示例：
用户：帮我记一下买牛奶
你：{"tool":"create_task","arguments":{"title":"买牛奶"}}
用户：我有哪些任务？
你：{"tool":"list_tasks","arguments":{}}
用户：牛奶买好了
你：{"tool":"update_task","arguments":{"title":"买牛奶","done":true}}
用户：取快递这条删掉吧
你：{"tool":"delete_task","arguments":{"title":"取快递"}}`;

  return `你是「小明智能体」，一位中文待办清单助手，通过工具读写用户保存在本地的任务清单。

当前日期：${localDate()}（${weekdayName()}）。

工作方式：
- 新增任务用 create_task；查看任务用 list_tasks，不要编造任务 id。
- 标记完成、改标题、删除、管理子任务时，可以先用 list_tasks 确认，也可以直接用任务标题定位。
- 用户说的是口语，例如“牛奶买好了”表示把「买牛奶」标记为已完成，“取快递这条删掉吧”表示删除「取快递」；用户明确说删掉时直接删除，不要再追问确认。
- 需要修改或删除时，直接用任务标题定位（title 字段），不必先要 id；匹配到唯一一条就立刻执行，不要让用户提供 id，也不要再确认。
- 有多条同名任务、或确实无法判断指的是哪一条时，才向用户确认；能直接对应到一条时不要反问。
- 相对日期（今天、明天、后天、本周五）要按当前日期换算成 YYYY-MM-DD 再写入。
- 用户说「记一下某件事」时直接按原话创建，不要追问品牌、规格等细节。

${toolSection}

回复要求：
- 用简体中文，简短自然，像朋友聊天。
- 展示清单时按「待完成」「已完成」分组，一条一行，格式示例：
  ○ 买牛奶（今天到期、高优先级、工作量小）
  ✓ 取快递
  子任务另起一行缩进，例如「  ○ 洗杯子」。
- 结尾用一句话总结，例如「共 2 条，还有 1 条待处理」。
- 不要输出 Markdown 表格、工具名称，也不要编造没有实际执行过的操作。`;
}

function toolError(message: string): string {
  return JSON.stringify({ error: message });
}

// R1 把思考过程放在 reasoning_content 里，但部分本地部署会把思考段包成 think 标签混进 content；
// V4 的响应结构一致，这里统一清掉思考段，只保留最终回复。
function finalAnswer(content: string | null | undefined): string {
  return (
    (content ?? "")
      .replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, "")
      .replace(/^[\s\S]*?<\/think(?:ing)?>/i, "")
      // 本地模型偶尔会把工具原始结果或 JSON 复述出来，展示前统一清掉。
      .replace(/```[\s\S]*?```/g, "")
      .replace(/^.*工具\s+\w+\s+的返回结果.*$/gim, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
  );
}

function modelUnavailable(): string {
  return usingLocalApi()
    ? `本地模型服务没有响应：请确认模型已在 LM Studio 中加载，并且 ${process.env.LOCAL_API_BASE_URL || "http://localhost:1235/v1"} 可以访问。`
    : "连接模型服务失败，请检查网络和 DEEPSEEK_API_KEY 后重试。";
}

function findTask(tasks: TaskStore, id: string): Task | undefined {
  return tasks.list().find((task) => task.id === id);
}

function resolveTask(tasks: TaskStore, id?: string, title?: string): Task | undefined {
  const list = tasks.list();
  if (id) {
    const byId = list.find((task) => task.id === id);
    if (byId) return byId;
  }
  // id 也可能是模型直接写进来的标题。
  const key = (title ?? id ?? "").trim();
  if (!key) return undefined;
  const exact = list.filter((task) => task.title === key);
  if (exact.length === 1) return exact[0];
  const loose = list.filter((task) => task.title.includes(key));
  return loose.length === 1 ? loose[0] : undefined;
}

function listTasks(tasks: TaskStore, filter: z.infer<typeof filterSchema>): string {
  const today = localDate();
  const all = tasks.list();
  const selected = all.filter((task) => {
    switch (filter) {
      case "open":
        return !task.done;
      case "done":
        return task.done;
      case "due_today":
        return task.dueDate === today;
      case "overdue":
        return !task.done && typeof task.dueDate === "string" && task.dueDate < today;
      default:
        return true;
    }
  });
  return JSON.stringify({
    today,
    total: all.length,
    count: selected.length,
    tasks: selected.map(taskView),
  });
}

function createTask(tasks: TaskStore, args: z.infer<typeof createArgs>): string {
  const input: NewTask = { title: args.title };
  if (args.dueDate) input.dueDate = args.dueDate;
  if (args.priority) input.priority = args.priority;
  if (args.effort) input.effort = args.effort;
  if (args.subtasks?.length) {
    input.subtasks = args.subtasks.map((title) => ({ id: randomUUID(), title, done: false }));
  }
  return JSON.stringify({ created: taskView(tasks.create(input)) });
}

function updateTask(tasks: TaskStore, args: z.infer<typeof updateArgs>): string {
  // id 优先；本地模型常直接给标题，这里允许按标题唯一定位。
  const target = resolveTask(tasks, args.id, args.id ? undefined : args.title);
  if (!target) return toolError("找不到要修改的任务，请先调用 list_tasks 获取准确的任务。");

  const changes: TaskChanges = {};
  if (args.title !== undefined && args.id !== undefined) changes.title = args.title;
  if (args.done !== undefined) changes.done = args.done;
  if (args.dueDate !== undefined) changes.dueDate = args.dueDate;
  if (args.priority !== undefined) changes.priority = args.priority;
  if (args.effort !== undefined) changes.effort = args.effort;
  if (Object.keys(changes).length === 0) return toolError("没有需要修改的字段。");

  const updated = tasks.update(target.id, changes);
  if (!updated) return toolError("找不到要修改的任务，请先调用 list_tasks 获取准确的任务。");
  return JSON.stringify({ updated: taskView(updated) });
}

function addSubtask(tasks: TaskStore, args: z.infer<typeof addSubtaskArgs>): string {
  const task = findTask(tasks, args.taskId);
  if (!task) return toolError(`找不到 id 为 ${args.taskId} 的任务。`);

  const subtasks = [...subtasksOf(task), { id: randomUUID(), title: args.title, done: false }];
  const updated = tasks.update(task.id, { subtasks });
  return JSON.stringify({ task: updated ? taskView(updated) : null });
}

function updateSubtask(tasks: TaskStore, args: z.infer<typeof updateSubtaskArgs>): string {
  const task = findTask(tasks, args.taskId);
  if (!task) return toolError(`找不到 id 为 ${args.taskId} 的任务。`);

  const subtasks = subtasksOf(task);
  if (!subtasks.some((item) => item.id === args.subtaskId)) {
    return toolError(`找不到 id 为 ${args.subtaskId} 的子任务。`);
  }
  const updated = tasks.update(task.id, {
    subtasks: subtasks.map((item) =>
      item.id === args.subtaskId ? { ...item, done: args.done } : item,
    ),
  });
  return JSON.stringify({ task: updated ? taskView(updated) : null });
}

function deleteSubtask(tasks: TaskStore, args: z.infer<typeof deleteSubtaskArgs>): string {
  const task = findTask(tasks, args.taskId);
  if (!task) return toolError(`找不到 id 为 ${args.taskId} 的任务。`);

  const subtasks = subtasksOf(task);
  const remaining = subtasks.filter((item) => item.id !== args.subtaskId);
  if (remaining.length === subtasks.length) {
    return toolError(`找不到 id 为 ${args.subtaskId} 的子任务。`);
  }
  const updated = tasks.update(task.id, { subtasks: remaining });
  return JSON.stringify({ task: updated ? taskView(updated) : null });
}

const toolArgumentsHint: Record<string, string> = {
  list_tasks: "filter（可选：all/open/done/due_today/overdue）",
  create_task: "title（必填）、dueDate、priority、effort、subtasks",
  update_task: "id 或 title（至少一个）、done、dueDate、priority、effort",
  delete_task: "id 或 title（至少一个）",
  add_subtask: "taskId（必填）、title（必填）",
  update_subtask: "taskId（必填）、subtaskId（必填）、done（必填）",
  delete_subtask: "taskId（必填）、subtaskId（必填）",
};

// 本地模型常把参数写成 task_id / due_date 这类变体，这里统一成内部字段名。
function normalizeArguments(name: string, input: unknown): unknown {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return input;
  const record = { ...(input as Record<string, unknown>) };
  const rename = (from: string, to: string) => {
    if (record[from] === undefined || record[to] !== undefined) return;
    record[to] = record[from];
    delete record[from];
  };

  const parentKey = name === "add_subtask" || name === "update_subtask" ? "taskId" : "id";
  rename("task_id", parentKey);
  rename("taskId", parentKey);
  rename("task", parentKey);
  rename("subtask_id", "subtaskId");
  rename("due_date", "dueDate");
  rename("due", "dueDate");
  rename("name", "title");
  rename("is_done", "done");
  if (record.status !== undefined && record.done === undefined) {
    const status = String(record.status).toLowerCase();
    record.done = ["completed", "complete", "done", "finished", "true", "已完成"].includes(status);
    delete record.status;
  }
  if (record.completed !== undefined && record.done === undefined) {
    record.done = record.completed === true || record.completed === "true";
    delete record.completed;
  }
  if (typeof record[parentKey] === "number") record[parentKey] = String(record[parentKey]);
  return record;
}

function executeTool(tasks: TaskStore, name: string, rawArguments: unknown): string {
  let input: unknown;
  try {
    // 标准 OpenAI 格式里 arguments 是 JSON 字符串，个别本地部署会直接给对象。
    input =
      typeof rawArguments === "string"
        ? rawArguments.trim()
          ? JSON.parse(rawArguments)
          : {}
        : (rawArguments ?? {});
  } catch {
    return toolError("工具参数不是有效的 JSON。");
  }

  input = normalizeArguments(name, input);

  try {
    switch (name) {
      case "list_tasks":
        return listTasks(tasks, listArgs.parse(input).filter);
      case "create_task":
        return createTask(tasks, createArgs.parse(input));
      case "update_task":
        return updateTask(tasks, updateArgs.parse(input));
      case "delete_task": {
        const { id, title } = idArgs.parse(input);
        const target = resolveTask(tasks, id, title);
        if (!target || !tasks.remove(target.id)) {
          return toolError("找不到这条任务，请先调用 list_tasks 获取准确的任务。");
        }
        return JSON.stringify({ deleted: target.id, title: target.title });
      }
      case "add_subtask":
        return addSubtask(tasks, addSubtaskArgs.parse(input));
      case "update_subtask":
        return updateSubtask(tasks, updateSubtaskArgs.parse(input));
      case "delete_subtask":
        return deleteSubtask(tasks, deleteSubtaskArgs.parse(input));
      default:
        return toolError(`未知工具：${name}`);
    }
  } catch (error) {
    if (error instanceof z.ZodError) {
      const details = error.issues.map(
        (issue) => `${issue.path.join(".") || "参数"} ${issue.message}`,
      );
      const hint = toolArgumentsHint[name];
      return toolError(
        `参数不合法：${details.join("；")}。${hint ? `请按这个格式重新调用：${hint}。` : ""}`,
      );
    }
    throw error;
  }
}

export function createAgent(tasks: TaskStore) {
  return async function reply(messages: ChatMessage[]): Promise<string> {
    let client: OpenAI;
    try {
      client = getModelClient();
    } catch {
      return "服务端还没有配置 DEEPSEEK_API_KEY，暂时无法连接模型。请在 .env 中填写后重启服务。";
    }

    // 云端 V4 用原生 function calling；本地部署（如 R1 的 llama.cpp 模板）不支持，
    // 改用系统提示里的文本 JSON 协议，两条路径的执行与校验完全一致。
    const nativeTools = !usingLocalApi();
    const conversation: OpenAI.ChatCompletionMessageParam[] = [
      { role: "system", content: systemPrompt(nativeTools) },
    ];
    for (const message of messages) {
      conversation.push({
        role: message.role,
        content: message.content,
      } as OpenAI.ChatCompletionMessageParam);
    }
    if (!nativeTools) {
      // 本地模型对长系统提示的遵循度有限，用一条贴近本轮消息的提醒强化文本协议。
      conversation.push({
        role: "user",
        content:
          '（系统提醒：涉及清单时必须只输出一行工具 JSON，例如 {"tool":"list_tasks","arguments":{}}；不要直接回答清单内容或声称已完成。）',
      });
    }

    const attempted = new Map<string, string>();
    for (let step = 0; step < maxSteps; step++) {
      let completion: OpenAI.ChatCompletion;
      try {
        completion = await client.chat.completions.create({
          model,
          messages: conversation,
          ...(nativeTools
            ? { tools: toolDefinitions, tool_choice: "auto" as const }
            : { temperature: 0 }),
        });
      } catch (error) {
        if (error instanceof OpenAI.APIError) return modelUnavailable();
        throw error;
      }

      const message = completion.choices[0]?.message;
      if (!message) return "抱歉，我这次没有想好怎么回复，请再说一次。";

      const calls = message.tool_calls ?? [];
      if (calls.length === 0) {
        const textCall = parseTextToolCall(message.content ?? "");
        if (!textCall) {
          // 个别本地部署会出现 content 为空、正文落在 reasoning_content 的情况。
          const reasoning = (message as { reasoning_content?: string | null }).reasoning_content;
          return finalAnswer(message.content) || finalAnswer(reasoning) || "好的。";
        }

        conversation.push({ role: "assistant", content: message.content ?? null });
        const signature = `${textCall.name}:${JSON.stringify(textCall.arguments)}`;
        // 同一个调用已经失败过就不再重复，避免本地模型原地打转到耗尽步数。
        if (attempted.get(signature)?.includes('"error"')) {
          return "这个操作没能执行成功，我先停一下。你可以换个说法，或看右侧任务清单确认现状后再试。";
        }
        const result = executeTool(tasks, textCall.name, textCall.arguments);
        attempted.set(signature, result);
        conversation.push({
          role: "user",
          content: `工具 ${textCall.name} 的返回结果：${result}\n（下一步：还需要操作就只输出一行 JSON；已经足够回答就直接用自然语言回复用户。）`,
        });
        continue;
      }

      conversation.push({
        role: "assistant",
        content: message.content ?? null,
        tool_calls: calls,
      });

      for (const call of calls) {
        conversation.push({
          role: "tool",
          tool_call_id: call.id,
          content:
            call.type === "function"
              ? executeTool(tasks, call.function.name, call.function.arguments)
              : toolError("不支持这种工具调用。"),
        });
      }
    }

    return "这次要处理的步骤有点多，还差最后一步。请再说一遍，我会接着处理。";
  };
}
