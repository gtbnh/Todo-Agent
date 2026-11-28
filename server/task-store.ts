import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";

// 只校验核心字段，其余扩展字段原样保留，便于手工修改清单文件。
const storedTask = z.looseObject({ id: z.string(), title: z.string(), done: z.boolean() });
const taskList = z.array(storedTask);

export const priorities = ["low", "medium", "high"] as const;
export type Priority = (typeof priorities)[number];

export const efforts = ["small", "medium", "large"] as const;
export type Effort = (typeof efforts)[number];

export interface Subtask {
  id: string;
  title: string;
  done: boolean;
}

export interface Task {
  id: string;
  title: string;
  done: boolean;
  dueDate?: string | null;
  priority?: Priority | null;
  effort?: Effort | null;
  subtasks?: Subtask[];
  [extra: string]: unknown;
}

export type TaskChanges = Partial<
  Pick<Task, "title" | "done" | "dueDate" | "priority" | "effort" | "subtasks">
>;
export type NewTask = Pick<Task, "title"> &
  Partial<Pick<Task, "dueDate" | "priority" | "effort" | "subtasks">>;

export interface TaskStore {
  list(): Task[];
  create(input: NewTask): Task;
  update(id: string, changes: TaskChanges): Task | undefined;
  remove(id: string): boolean;
}

export function createJsonTaskStore(filename: string): TaskStore {
  function list(): Task[] {
    if (!existsSync(filename)) return [];
    return taskList.parse(JSON.parse(readFileSync(filename, "utf8"))) as Task[];
  }

  // 同一服务进程内同步完成读写；替换文件前，原清单始终完整可读。
  function save(tasks: Task[]) {
    mkdirSync(dirname(filename), { recursive: true });
    const temporary = filename + ".tmp";
    writeFileSync(temporary, JSON.stringify(tasks, null, 2) + "\n");
    renameSync(temporary, filename);
  }

  return {
    list,

    create(input) {
      const task: Task = { id: randomUUID(), done: false, ...input };
      save([...list(), task]);
      return task;
    },

    update(id, changes) {
      const tasks = list();
      const task = tasks.find((item) => item.id === id);
      if (!task) return undefined;

      Object.assign(task, changes);
      save(tasks);
      return task;
    },

    remove(id) {
      const tasks = list();
      const remaining = tasks.filter((task) => task.id !== id);
      if (remaining.length === tasks.length) return false;

      save(remaining);
      return true;
    },
  };
}
