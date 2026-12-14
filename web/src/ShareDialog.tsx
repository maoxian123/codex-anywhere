import { useEffect, useRef, useState } from "react";
import { Check, Copy, ExternalLink, Link2Off, Share2 } from "lucide-react";
import { api, errorText, post } from "./api";
import { ErrorMessage, Modal, Spinner } from "./components";
import { SharedTranscript, type SharedMessage } from "./SharedTranscript";

type LinkInfo = {
  token: string;
  title: string;
  count: number;
  expires_at: number;
};
type Preview = {
  share: LinkInfo | null;
  messages: SharedMessage[];
  revision: string;
  partial: boolean;
};

function latestTurn(messages: SharedMessage[]) {
  const end = messages.length;
  let start = end - 1;
  while (start >= 0 && messages[start].role !== "user") start--;
  if (start < 0) start = Math.max(0, end - 1);
  return new Set(Array.from({ length: end - start }, (_, i) => start + i));
}

function Published({
  share,
  busy,
  replace,
  revoke,
}: {
  share: LinkInfo;
  busy: boolean;
  replace: () => void;
  revoke: () => void;
}) {
  const [confirm, setConfirm] = useState(false);
  const [copy, setCopy] = useState<"idle" | "done" | "manual">("idle");
  const field = useRef<HTMLInputElement>(null);
  const url = window.location.origin + "/share#" + share.token;

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(url);
      setCopy("done");
    } catch {
      field.current?.focus();
      field.current?.select();
      setCopy("manual");
    }
  }

  return (
    <div className="published-share">
      <h3>{share.title}</h3>
      <p>
        {share.count} 条消息 ·{" "}
        {new Date(share.expires_at * 1000).toLocaleString("zh-CN")} 到期
      </p>
      <div className="share-link">
        <input
          ref={field}
          aria-label="只读链接"
          readOnly
          value={url}
          onFocus={(e) => e.currentTarget.select()}
        />
        <button
          className="button button-primary"
          disabled={busy}
          onClick={copyLink}
        >
          {copy === "done" ? <Check size={16} /> : <Copy size={16} />}
          {copy === "done" ? "已复制" : "复制链接"}
        </button>
      </div>
      {copy === "manual" && <p role="status">链接已选中，请手动复制。</p>}
      <p>任何拿到链接的人都能查看这份快照。后续消息不会同步。</p>
      {confirm ? (
        <div className="share-actions">
          <span>撤销后，原链接将无法再次打开。</span>
          <button
            className="text-button"
            disabled={busy}
            onClick={() => setConfirm(false)}
          >
            取消
          </button>
          <button
            className="button button-small share-danger"
            disabled={busy}
            onClick={revoke}
          >
            确认撤销
          </button>
        </div>
      ) : (
        <div className="share-actions">
          <a
            className="text-button"
            href={url}
            target="_blank"
            rel="noopener noreferrer"
          >
            <ExternalLink size={15} />
            查看分享页
          </a>
          <button className="text-button" disabled={busy} onClick={replace}>
            重新分享
          </button>
          <button
            className="text-button share-danger"
            disabled={busy}
            onClick={() => setConfirm(true)}
          >
            <Link2Off size={15} />
            撤销链接
          </button>
        </div>
      )}
    </div>
  );
}

function ShareManager({
  threadId,
  close,
}: {
  threadId: string;
  close: () => void;
}) {
  const path = "/threads/" + encodeURIComponent(threadId) + "/share";
  const [preview, setPreview] = useState<Preview>();
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [title, setTitle] = useState("分享的对话");
  const [days, setDays] = useState(7);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [reload, setReload] = useState(0);
  const transcript = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    setError("");
    setPreview(undefined);
    setNotice("");
    void api<Preview>(path, { signal: controller.signal })
      .then((data) => {
        if (controller.signal.aborted) return;
        setPreview(data);
        setTitle(data.share?.title || "分享的对话");
        setSelected(latestTurn(data.messages));
        setEditing(!data.share);
      })
      .catch((reason) => {
        if (!controller.signal.aborted) setError(errorText(reason));
      });
    return () => controller.abort();
  }, [path, reload]);

  useEffect(() => {
    if (editing)
      transcript.current
        ?.querySelector('[data-selected="true"]')
        ?.scrollIntoView({ block: "start" });
  }, [editing, preview]);

  function toggle(index: number) {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  }

  async function changeLink(remove: boolean) {
    if (!preview || busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      if (remove) {
        await api(path, {
          method: "DELETE",
          body: JSON.stringify({ token: preview.share?.token }),
        });
        setPreview({ ...preview, share: null });
        setEditing(true);
        setNotice("已撤销分享，原链接已失效。");
      } else {
        const { share } = await post<{ share: LinkInfo }>(path, {
          title: title.trim(),
          days,
          previous: preview.share?.token ?? null,
          selected: [...selected].sort((a, b) => a - b),
          revision: preview.revision,
        });
        setPreview({ ...preview, share });
        setEditing(false);
      }
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title="分享对话" onClose={close} preventClose={busy}>
      <div className="share-manager">
        {error && (
          <div className="share-failure">
            <ErrorMessage>{error}</ErrorMessage>
            <button
              className="text-button"
              disabled={busy}
              onClick={() => setReload((n) => n + 1)}
            >
              刷新预览
            </button>
          </div>
        )}
        {notice && <p role="status">{notice}</p>}
        {!preview ? (
          !error && <Spinner label="正在准备预览" />
        ) : !editing && preview.share ? (
          <Published
            share={preview.share}
            busy={busy}
            replace={() => setEditing(true)}
            revoke={() => void changeLink(true)}
          />
        ) : (
          <>
            <div className="share-fields">
              <label>
                分享标题
                <input
                  value={title}
                  maxLength={120}
                  disabled={busy}
                  onChange={(event) => setTitle(event.target.value)}
                />
              </label>
              <label>
                链接有效期
                <select
                  value={days}
                  disabled={busy}
                  onChange={(event) => setDays(Number(event.target.value))}
                >
                  {[1, 7, 30].map((day) => (
                    <option key={day} value={day}>
                      {day} 天
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <p className="share-hint">
              持链接者可查看勾选的消息原文，包括链接地址。请检查密码等隐私信息。附件、工具记录和后续消息不会分享。
            </p>
            {preview.partial && (
              <p className="share-warning">
                部分历史尚未同步或超出大小限制，仅可分享下方列出的消息。
              </p>
            )}
            {preview.messages.length ? (
              <>
                <div className="share-toolbar">
                  <strong>
                    已选 {selected.size} / {preview.messages.length} 条
                  </strong>
                  <button
                    className="text-button"
                    disabled={busy}
                    onClick={() => {
                      setSelected(latestTurn(preview.messages));
                      requestAnimationFrame(() =>
                        transcript.current
                          ?.querySelector('[data-selected="true"]')
                          ?.scrollIntoView({ block: "start" }),
                      );
                    }}
                  >
                    最近一轮
                  </button>
                  <button
                    className="text-button"
                    disabled={busy}
                    onClick={() =>
                      setSelected(
                        selected.size === preview.messages.length
                          ? new Set()
                          : new Set(preview.messages.keys()),
                      )
                    }
                  >
                    {selected.size === preview.messages.length
                      ? "取消全选"
                      : "全选"}
                  </button>
                </div>
                <div ref={transcript} className="share-preview" inert={busy}>
                  <SharedTranscript
                    messages={preview.messages}
                    selected={selected}
                    onToggle={toggle}
                  />
                </div>
              </>
            ) : (
              <p className="share-empty">当前没有可分享的文本消息。</p>
            )}
            {preview.share && (
              <p className="share-warning">生成新链接后，原链接将立即失效。</p>
            )}
            <div className="share-actions">
              <button
                className="text-button"
                disabled={busy}
                onClick={() => (preview.share ? setEditing(false) : close())}
              >
                {preview.share ? "返回原链接" : "取消"}
              </button>
              <button
                className="button button-primary"
                disabled={busy || !title.trim() || !selected.size || !!error}
                onClick={() => void changeLink(false)}
              >
                <Share2 size={16} />
                {preview.share ? "生成新链接" : "生成只读链接"}
              </button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}

export default function ShareDialog({ threadId }: { threadId: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        className="share-trigger"
        title="分享对话"
        aria-label="分享对话"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <Share2 size={17} />
        <span>分享</span>
      </button>
      {open && (
        <ShareManager threadId={threadId} close={() => setOpen(false)} />
      )}
    </>
  );
}
