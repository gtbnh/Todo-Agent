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
  priority?: "low" | "medium" | "high" | null;
  effort?: "small" | "medium" | "large" | null;
  subtasks?: Subtask[];
}

export async function fetchTasks(): Promise<Task[]> {
  const response = await fetch("/api/tasks");
  const body: unknown = await response.json();
  if (!response.ok) throw new Error("读取任务清单失败，请稍后重试。");
  if (!Array.isArray(body)) throw new Error("任务清单返回了意外的格式。");
  return body as Task[];
}

export async function completeTask(id: string): Promise<void> {
  const response = await fetch(`/api/tasks/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ done: true }),
  });
  if (!response.ok) throw new Error("标记完成失败，请稍后重试。");
}
