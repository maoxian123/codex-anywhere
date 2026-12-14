import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, GitBranch } from "lucide-react";
import { ApiError, errorText } from "./api";
import { remoteCommand, RemoteCommandError } from "./commands";
import { readComposerDraft, writeComposerDraft } from "./composer-drafts";
import { ErrorMessage, Modal, Spinner } from "./components";
import type { Host, Item, Thread, ThreadDetail } from "./types";
import { busyStatus, list, object, string } from "./utils";

export type ForkContext = {
  thread: Thread;
  host?: Host;
  draftScope: string;
  onCreated: (thread: Thread) => void;
};

function isQuestion(item: Item) {
  return ["userMessage", "user_message"].includes(
    item.type || string(item.data.type),
  );
}

function formReply(item: Item) {
  const { text, _displayText, content, input } = item.data;
  return [
    text,
    _displayText,
    ...list(content ?? input).map((part) => object(part).text),
  ].some((value) =>
    string(value).includes("<send_user_message_question_reply>"),
  );
}

// Native forks operate on whole turns. Only offer the first visible question
// and the last final answer. The hub checks against the complete stored turn.
export function forkTargets(items: Item[], textOf: (item: Item) => string) {
  const questions = new Map<string, Item>();
  const answers = new Map<string, Item>();
  for (const item of items) {
    const turn = item.turn_id;
    if (
      !turn ||
      item.data._pending ||
      ["inProgress", "in_progress", "running", "started", "failed"].includes(
        string(item.data.status),
      )
    )
      continue;
    if (isQuestion(item)) {
      if (questions.has(turn) || formReply(item)) continue;
      const text = textOf(item).trimStart();
      if (
        text &&
        !text.startsWith("<environment_context>") &&
        !text.startsWith("# AGENTS.md instructions for ")
      )
        questions.set(turn, item);
    } else {
      const phase = item.data.phase;
      if (
        ["agentMessage", "agent_message"].includes(
          item.type || string(item.data.type),
        ) &&
        (phase == null ||
          phase === "final_answer" ||
          phase === "finalAnswer") &&
        textOf(item).trim()
      )
        answers.set(turn, item);
    }
  }
  return new Set(
    [...questions.values(), ...answers.values()].map((item) => item.id),
  );
}

export function ForkButton({
  item,
  onFork,
}: {
  item: Item;
  onFork: (item: Item) => void;
}) {
  const label = isQuestion(item) ? "从这条消息分支" : "从这条回复分支";
  return (
    <button
      className="message-fork"
      type="button"
      aria-haspopup="dialog"
      title={label}
      aria-label={label}
      onClick={() => onFork(item)}
    >
      <GitBranch size={16} aria-hidden="true" />
    </button>
  );
}

function unavailable(
  { thread, host }: ForkContext,
  item: Item,
  importing: boolean,
) {
  if (!host?.online) return "设备已离线，重新连接后即可创建分支。";
  if (!host.capabilities?.includes("threadFork"))
    return "当前设备不支持会话分支。请升级设备上的 Codex Anywhere 节点和 Codex CLI，然后重新连接。";
  if (
    importing ||
    thread.history_loaded === false ||
    thread.history_stale ||
    !thread.native_id
  )
    return "会话历史尚未同步完成，请稍后再试。";
  if (item.thread_id !== thread.id || !item.turn_id)
    return "找不到这条消息，请刷新会话。";
  if (
    thread.active_turn_id === item.turn_id ||
    (!thread.active_turn_id && busyStatus(thread.status))
  )
    return "这轮对话仍在进行，请在结束后创建分支。";
  return "";
}

export function ForkDialog({
  context,
  item,
  preview,
  importing,
  onClose,
}: {
  context: ForkContext;
  item: Item;
  preview: string;
  importing: boolean;
  onClose: () => void;
}) {
  const { thread, draftScope, onCreated } = context;
  const before = isQuestion(item);
  const reason = unavailable(context, item, importing);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState("");
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  function dismiss() {
    request.current?.abort();
    onClose();
  }

  async function create() {
    if (reason || failure || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    try {
      const result = await remoteCommand<{ thread: Thread; draft?: string }>(
        `/threads/${encodeURIComponent(thread.id)}/fork`,
        { item_id: item.id, client_id: crypto.randomUUID() },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      const child = result?.thread;
      if (
        !child?.id ||
        child.id === thread.id ||
        child.host_id !== thread.host_id
      )
        throw new Error("未收到新分支的信息。");
      if (before && result.draft) {
        const draft = readComposerDraft(child.id, draftScope);
        if (
          !draft.text &&
          !draft.assets.length &&
          !draft.references.length &&
          !draft.retryRequestId
        )
          writeComposerDraft(
            child.id,
            { ...draft, text: result.draft },
            draftScope,
          );
      }
      onCreated(child);
      onClose();
    } catch (error) {
      if (controller.signal.aborted) return;
      const failed =
        error instanceof RemoteCommandError
          ? error.command.status === "failed"
          : error instanceof ApiError &&
            error.status >= 400 &&
            error.status < 500;
      setFailure(
        errorText(error) +
          (failed ? "" : " 请先检查会话列表，避免重复创建分支。"),
      );
      setPending(false);
    }
  }

  return (
    <Modal title="从这里创建分支" onClose={dismiss} preventClose={pending}>
      <div className="fork-dialog">
        <div className="fork-quote">
          <strong>
            <GitBranch size={15} aria-hidden="true" />
            {before ? "你的消息" : "Codex 回复"}
          </strong>
          <p>
            {preview.slice(0, 200) || "无文字内容"}
            {preview.length > 200 && "…"}
          </p>
        </div>
        <p>
          {before
            ? "新分支保留这轮之前的对话。只把此消息的文字放进草稿，不会自动发送或重新附上图片和引用。"
            : "新分支保留截至这条回复的对话，包含这一轮，不带入后续消息。"}
        </p>
        <p className="fork-hint">
          原会话保持不变。分支共用同一项目目录，文件不会回退。
        </p>
        {pending ? (
          <p className="fork-hint" role="status">
            停止等待不会取消已提交的分支，可稍后在会话列表查看。
            {before && "停止后不会自动填入草稿。"}
          </p>
        ) : (
          (failure || reason) && (
            <ErrorMessage>{failure || reason}</ErrorMessage>
          )
        )}
        <div className="modal-actions">
          <button
            type="button"
            className="button button-quiet"
            onClick={dismiss}
          >
            {pending ? "停止等待" : failure || reason ? "关闭" : "取消"}
          </button>
          {!(failure || reason) || pending ? (
            <button
              type="button"
              className="button button-primary"
              disabled={pending}
              onClick={() => void create()}
            >
              {pending ? (
                <Spinner label="正在创建" />
              ) : (
                <>
                  <GitBranch size={16} aria-hidden="true" />
                  创建分支
                </>
              )}
            </button>
          ) : null}
        </div>
      </div>
    </Modal>
  );
}

export function ForkSource({
  source,
  onNavigate,
}: {
  source: NonNullable<ThreadDetail["forked_from"]>;
  onNavigate: (id: string, item?: string) => void;
}) {
  return (
    <button
      type="button"
      className="fork-source"
      title={source.title}
      onClick={() => onNavigate(source.thread_id, source.item_id)}
    >
      <GitBranch size={15} aria-hidden="true" />
      <span>分支来源</span>
      <strong>{source.title}</strong>
      <span>
        回到原消息 <ArrowUpRight size={14} aria-hidden="true" />
      </span>
    </button>
  );
}
