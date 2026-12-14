import { Eye, Link2Off, MessagesSquare } from "lucide-react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { SharedTranscript, type SharedMessage } from "./SharedTranscript";
import "./share.css";

type Snapshot = {
  title: string;
  messages: SharedMessage[];
  created_at: number;
  expires_at: number | null;
};

const dateFormat = new Intl.DateTimeFormat("zh-CN", {
  dateStyle: "long",
  timeStyle: "short",
});

function Reader({ snapshot }: { snapshot: Snapshot }) {
  const created = new Date(snapshot.created_at * 1000);
  return (
    <main className="shared-reader">
      <header>
        <div className="shared-masthead">
          <MessagesSquare size={20} aria-hidden="true" />
          对话分享
          <span>
            <Eye size={14} aria-hidden="true" />
            只读快照
          </span>
        </div>
        <h1>{snapshot.title}</h1>
        <div className="shared-meta">
          <time dateTime={created.toISOString()}>
            {dateFormat.format(created)}
          </time>
          <span>共 {snapshot.messages.length} 条消息</span>
        </div>
      </header>
      <SharedTranscript messages={snapshot.messages} />
      <footer>仅展示分享时选中的消息</footer>
    </main>
  );
}

function Status({ state }: { state: "loading" | "gone" | "offline" }) {
  return (
    <main className="shared-status" role="status">
      {state === "loading" ? (
        <p>正在读取对话…</p>
      ) : (
        <>
          <Link2Off size={28} aria-hidden="true" />
          <h1>{state === "gone" ? "分享链接已失效" : "暂时无法读取对话"}</h1>
          <p>
            {state === "gone"
              ? "链接可能不完整、已过期或已被撤销。"
              : "请检查网络连接，稍后刷新页面。"}
          </p>
        </>
      )}
    </main>
  );
}

const root = createRoot(document.getElementById("root")!);
let pending: AbortController | undefined;
let expiry: number | undefined;

function clearSnapshot() {
  pending?.abort();
  window.clearTimeout(expiry);
  // Don't restore a previously rendered snapshot from the back-forward cache.
  flushSync(() => root.render(<Status state="loading" />));
}

function expireAt(deadline: number) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) root.render(<Status state="gone" />);
  else
    expiry = window.setTimeout(
      () => expireAt(deadline),
      Math.min(remaining, 2_147_483_647),
    );
}

async function loadSnapshot() {
  clearSnapshot();
  const token = window.location.hash.slice(1);
  if (!/^[0-9a-f]{32}\.[0-9a-f]{64}$/.test(token)) {
    root.render(<Status state="gone" />);
    return;
  }

  pending = new AbortController();
  const { signal } = pending;
  try {
    const response = await fetch("/api/public/share", {
      headers: { "X-Share-Token": token },
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      signal,
    });
    if (signal.aborted) return;
    if (!response.ok) {
      root.render(
        <Status state={response.status >= 500 ? "offline" : "gone"} />,
      );
      return;
    }
    const snapshot: Snapshot = await response.json();
    if (signal.aborted) return;
    root.render(<Reader snapshot={snapshot} />);
    if (snapshot.expires_at != null) {
      const now = Date.parse(response.headers.get("Date") || "") || Date.now();
      expireAt(Date.now() + (snapshot.expires_at * 1000 - now));
    }
  } catch {
    if (!signal.aborted) root.render(<Status state="offline" />);
  }
}

window.addEventListener("pagehide", clearSnapshot);
window.addEventListener("pageshow", (event) => {
  if (event.persisted) void loadSnapshot();
});
window.addEventListener("hashchange", loadSnapshot);
void loadSnapshot();
