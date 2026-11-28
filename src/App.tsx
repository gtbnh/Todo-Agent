import { useRef, useState, type KeyboardEvent } from "react";
import type { ChatMessage } from "../shared/chat.ts";
import { requestReply, type ChatEntry } from "./chat-client.ts";
import { ChatHistory } from "./ChatHistory.tsx";
import { TaskPanel } from "./TaskPanel.tsx";
import type { Task } from "./task-client.ts";

function isSendShortcut(event: KeyboardEvent<HTMLTextAreaElement>) {
  // 中文输入法会用 Enter 确认选词，部分浏览器此时只报告键码 229。
  const composing = event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
  return event.key === "Enter" && !event.shiftKey && !composing;
}

export default function App() {
  const [messages, setMessages] = useState<ChatEntry[]>([]);
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [taskVersion, setTaskVersion] = useState(0);
  const input = useRef<HTMLTextAreaElement>(null);

  async function send(text: string) {
    const content = text.trim();
    if (!content || pending) return;
    const userMessage: ChatMessage = { role: "user", content };
    const outgoing: ChatEntry[] = [...messages, userMessage];
    setMessages(outgoing);
    setDraft("");
    setPending(true);
    setError("");
    try {
      const answer = await requestReply(outgoing);
      // 用函数式更新，保留等待期间用户手动完成待办产生的清单记录。
      setMessages((current) => [...current, { role: "assistant", content: answer }]);
      setTaskVersion((value) => value + 1);
    } catch (cause) {
      setMessages((current) => current.filter((message) => message !== userMessage));
      setDraft(text);
      setError(cause instanceof Error ? `发送失败：${cause.message}` : "发送失败，请重试。");
    } finally {
      setPending(false);
      requestAnimationFrame(() => input.current?.focus());
    }
  }

  // 用户手动完成任务后，把这次操作写进对话记录，智能体下一轮就能看到。
  function handleCompleted(task: Task) {
    setMessages((current) => [
      ...current,
      {
        role: "user",
        kind: "note",
        content: `我在右侧任务清单里把「${task.title}」标记为已完成了。`,
      },
    ]);
    setTaskVersion((value) => value + 1);
  }

  return (
    <div className="app">
      <header>
        <img src="/logo.png" alt="" />
        <strong>TokeNow</strong>
        <span>小明智能体</span>
      </header>
      <div className="body">
        <main>
          <ChatHistory messages={messages} pending={pending} onSelectPrompt={send} />
          <div className="compose">
            {error && (
              <p className="error" role="alert">
                {error}
              </p>
            )}
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void send(draft);
              }}
            >
              <textarea
                aria-label="消息"
                ref={input}
                placeholder="输入消息…"
                rows={2}
                value={draft}
                readOnly={pending}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (isSendShortcut(event)) {
                    event.preventDefault();
                    void send(draft);
                  }
                }}
              />
              <button className="send" disabled={pending || !draft.trim()} aria-label="发送消息">
                ↑
              </button>
            </form>
            <small>Enter 发送 · Shift + Enter 换行</small>
          </div>
        </main>
        <TaskPanel refreshToken={taskVersion} onCompleted={handleCompleted} />
      </div>
    </div>
  );
}
