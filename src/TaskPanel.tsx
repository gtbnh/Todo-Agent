import { useEffect, useState } from "react";
import { completeTask, fetchTasks, type Task } from "./task-client.ts";

const priorityLabels = { high: "高优先级", medium: "中优先级", low: "低优先级" } as const;
const effortLabels = { small: "工作量小", medium: "工作量中", large: "工作量大" } as const;

function today(): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function byDueDate(a: Task, b: Task): number {
  return (a.dueDate ?? "9999-12-31").localeCompare(b.dueDate ?? "9999-12-31");
}

interface TaskItemProps {
  task: Task;
  confirming?: boolean;
  saving?: boolean;
  onAskComplete?: () => void;
  onCancel?: () => void;
  onConfirm?: () => void;
}

function TaskItem({ task, confirming, saving, onAskComplete, onCancel, onConfirm }: TaskItemProps) {
  const due = task.dueDate ?? "";
  const current = today();
  const overdue = !task.done && due !== "" && due < current;
  const dueToday = !task.done && due === current;
  const subtasks = task.subtasks ?? [];
  const finished = subtasks.filter((item) => item.done).length;

  return (
    <li className={`task${task.done ? " is-done" : ""}`}>
      <p className="task-title">
        <span className={`task-mark${task.done ? " is-done" : ""}`} aria-hidden="true">
          {task.done ? "✓" : "○"}
        </span>
        <span>{task.title}</span>
      </p>
      <p className="task-meta">
        {overdue && <span className="badge danger">已逾期</span>}
        {dueToday && <span className="badge warn">今天到期</span>}
        {due && !dueToday && <span>{due} 到期</span>}
        {task.priority && (
          <span className={`badge priority-${task.priority}`}>{priorityLabels[task.priority]}</span>
        )}
        {task.effort && <span className="badge">{effortLabels[task.effort]}</span>}
        {subtasks.length > 0 && (
          <span>
            子任务 {finished}/{subtasks.length}
          </span>
        )}
      </p>
      {subtasks.length > 0 && (
        <ul className="subtasks">
          {subtasks.map((item) => (
            <li key={item.id} className={item.done ? "is-done" : undefined}>
              <span aria-hidden="true">{item.done ? "✓" : "○"}</span> {item.title}
            </li>
          ))}
        </ul>
      )}
      {!task.done && (
        <div className="task-actions">
          {confirming ? (
            <>
              <span className="task-confirm-hint" role="status">
                标记为已完成？
              </span>
              <button
                type="button"
                className="task-action primary"
                onClick={onConfirm}
                disabled={saving}
                aria-label={`确认完成 ${task.title}`}
              >
                {saving ? "保存中…" : "确认"}
              </button>
              <button type="button" className="task-action" onClick={onCancel} disabled={saving}>
                取消
              </button>
            </>
          ) : (
            <button
              type="button"
              className="task-action"
              onClick={onAskComplete}
              aria-label={`完成任务 ${task.title}`}
            >
              完成
            </button>
          )}
        </div>
      )}
    </li>
  );
}

interface TaskPanelProps {
  refreshToken: number;
  onCompleted: (task: Task) => void;
}

export function TaskPanel({ refreshToken, onCompleted }: TaskPanelProps) {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [manualRefresh, setManualRefresh] = useState(0);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    fetchTasks()
      .then((list) => {
        if (!active) return;
        setTasks(list);
        setError("");
      })
      .catch((cause: unknown) => {
        if (!active) return;
        setError(cause instanceof Error ? cause.message : "读取任务清单失败。");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [refreshToken, manualRefresh]);

  async function complete(task: Task) {
    setSavingId(task.id);
    setError("");
    try {
      await completeTask(task.id);
      setConfirmingId(null);
      onCompleted(task);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "标记完成失败，请重试。");
    } finally {
      setSavingId(null);
    }
  }

  const open = tasks.filter((task) => !task.done).sort(byDueDate);
  const done = tasks.filter((task) => task.done);

  return (
    <aside className="task-panel" aria-label="任务清单">
      <div className="task-head">
        <h2>任务清单</h2>
        <button
          type="button"
          onClick={() => setManualRefresh((value) => value + 1)}
          disabled={loading}
        >
          {loading ? "刷新中…" : "刷新"}
        </button>
      </div>
      <p className="task-summary">
        还有 {open.length} 条待处理 · 已完成 {done.length} 条
      </p>
      {error && (
        <p className="task-error" role="alert">
          {error}
        </p>
      )}
      {!error && tasks.length === 0 && (
        <p className="task-empty">还没有任务。试着对小明说「帮我记一下买牛奶」。</p>
      )}
      {open.length > 0 && (
        <ul className="task-list">
          {open.map((task) => (
            <TaskItem
              key={task.id}
              task={task}
              confirming={confirmingId === task.id}
              saving={savingId === task.id}
              onAskComplete={() => setConfirmingId(task.id)}
              onCancel={() => setConfirmingId(null)}
              onConfirm={() => void complete(task)}
            />
          ))}
        </ul>
      )}
      {done.length > 0 && (
        <>
          <h3>已完成</h3>
          <ul className="task-list">
            {done.map((task) => (
              <TaskItem key={task.id} task={task} />
            ))}
          </ul>
        </>
      )}
    </aside>
  );
}
