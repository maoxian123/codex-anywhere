import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, Folder, FolderPlus, Monitor } from "lucide-react";
import Composer from "./Composer";
import {
  clearComposerDraft,
  readComposerDraft,
  writeComposerDraft,
} from "./composer-drafts";
import { newSettings } from "./new-settings";
import {
  abandonPendingConversation,
  pendingConversation,
  startConversation,
} from "./conversation-start";
import { useRuntimeCapabilities } from "./useRuntimeCapabilities";
import { Modal, Spinner } from "./components";
import type {
  Command,
  ExecutionSettings,
  Host,
  MessagePayload,
  Project,
  RememberSettings,
  Thread,
} from "./types";

function ProjectPicker({
  projects,
  hosts,
  selected,
  onPick,
  onClose,
}: {
  projects: Project[];
  hosts: Host[];
  selected: string;
  onPick: (id: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const normalized = query.trim().toLocaleLowerCase();
  const devices = new Map(hosts.map((host) => [host.id, host]));
  const matches = projects.filter((project) => {
    const host = devices.get(project.host_id);
    return (
      host &&
      [project.name, project.cwd, host.name].some((value) =>
        value.toLocaleLowerCase().includes(normalized),
      )
    );
  });
  return (
    <Modal title="选择工作项目" onClose={onClose}>
      <input
        type="search"
        aria-label="搜索项目"
        placeholder="搜索项目、路径或设备"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (
            !event.nativeEvent.isComposing &&
            event.key === "Enter" &&
            matches.length === 1
          )
            onPick(matches[0].id);
        }}
      />
      <div className="project-picker-list" key={normalized}>
        {matches.map((project) => {
          const host = devices.get(project.host_id)!;
          return (
            <button
              type="button"
              aria-pressed={project.id === selected}
              key={project.id}
              onClick={() => onPick(project.id)}
            >
              <Folder size={17} />
              <span>
                <strong>{project.name}</strong>
                <small>
                  {host.name}
                  {host.online ? "" : " · 离线"} · {project.cwd}
                </small>
              </span>
              {project.id === selected && <Check size={18} />}
            </button>
          );
        })}
        {!matches.length && <p role="status">没有匹配的项目</p>}
      </div>
    </Modal>
  );
}

export default function NewConversation({
  hosts,
  projects,
  initialProjectId,
  loading,
  draftScope,
  onNewProject,
  onProjectSettings,
  onPair,
  onNavigate,
  onCreated,
}: {
  hosts: Host[];
  projects: Project[];
  initialProjectId?: string;
  loading: boolean;
  draftScope: string;
  onNewProject: () => void;
  onProjectSettings?: (project: Project) => void;
  onPair: () => void;
  onNavigate: (id: string) => void;
  onCreated: (
    thread: Thread,
    command: Command,
    settings: ExecutionSettings,
    remember?: RememberSettings,
  ) => void;
}) {
  const [picking, setPicking] = useState(false);
  const [projectId, setProjectId] = useState(initialProjectId || "");
  const project = projects.find((entry) => entry.id === projectId);
  const host = hosts.find((entry) => entry.id === project?.host_id);
  const [edits, setEdits] = useState<{
    projectId: string;
    settings: ExecutionSettings;
    remember: RememberSettings;
  }>();
  const edit = edits?.projectId === projectId ? edits : undefined;
  // A background refresh from a second browser must not grant a draft
  // broader permissions after the user has already started composing.
  const [snapshot, setSnapshot] = useState<{
    projectId: string;
    recent: Project["recent_settings"];
  }>();
  const [starting, setStarting] = useState(false);
  const [pendingThread, setPendingThread] = useState<Thread>();
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    if (!projects.some((entry) => entry.id === projectId)) {
      let remembered = "";
      try {
        remembered =
          sessionStorage.getItem(`anywhere:last-project:${draftScope}`) || "";
      } catch {
        /* Optional preference. */
      }
      setProjectId(
        projects.find((entry) => entry.id === initialProjectId)?.id ||
          projects.find((entry) => entry.id === remembered)?.id ||
          projects.find((entry) =>
            hosts.some((node) => node.id === entry.host_id && node.online),
          )?.id ||
          projects[0]?.id ||
          "",
      );
    }
  }, [initialProjectId, projects, hosts, projectId, draftScope]);
  useEffect(() => {
    if (!project) return;
    setEdits(undefined);
    setSnapshot({ projectId: project.id, recent: project.recent_settings });
    setPendingThread(pendingConversation(project.id, draftScope)?.thread);
    try {
      sessionStorage.setItem(`anywhere:last-project:${draftScope}`, project.id);
    } catch {
      /* Optional preference. */
    }
  }, [project?.id, draftScope]);
  const runtime = useRuntimeCapabilities(host, project?.cwd || "");
  const pending = project && pendingConversation(project.id, draftScope);
  const initial =
    project &&
    newSettings(
      snapshot?.projectId === project.id
        ? { ...project, recent_settings: snapshot.recent }
        : project,
      runtime.value,
    );
  const settings =
    pending?.request.execution_settings ||
    edit?.settings ||
    initial?.settings ||
    {};
  const remember = pending?.request.remember || edit?.remember;
  const settingsHint = pending
    ? "沿用原请求"
    : [
        remember?.model === "selected"
          ? "手动选择"
          : remember?.model
            ? "Codex 推荐"
            : initial?.modelSource,
        remember?.permissions ? "" : initial?.permissionSource,
      ]
        .filter(Boolean)
        .join(" · ");
  const send = async (payload: MessagePayload) => {
    if (!project || !host?.online)
      throw new Error("请先选择在线设备上的项目。");
    setStarting(true);
    try {
      const result = await startConversation(
        project,
        settings,
        payload,
        draftScope,
        (thread) => {
          if (alive.current) setPendingThread(thread);
        },
        remember,
      );
      if (
        readComposerDraft(`new:${project.id}`, draftScope).retryRequestId ===
        payload.client_request_id
      )
        clearComposerDraft(`new:${project.id}`, draftScope);
      if (alive.current)
        onCreated(
          result.thread,
          result.command,
          settings,
          pending ? undefined : remember,
        );
    } finally {
      if (alive.current) setStarting(false);
    }
  };
  const virtualThread: Thread | null = project
    ? {
        id: `new:${project.id}`,
        host_id: project.host_id,
        project_id: project.id,
        title: "新对话",
        cwd: project.cwd,
        status: "idle",
        created_at: "",
        updated_at: "",
        history_loaded: true,
        execution_settings: settings,
        effective_settings: {
          model: runtime.value?.defaults.model,
          effort: runtime.value?.defaults.effort,
          sandbox_mode: "workspace-write",
          approval_policy: "on-request",
          ...settings,
          service_tier: runtime.value?.defaults.service_tier,
        },
      }
    : null;
  return (
    <section className="new-conversation-page" aria-label="新对话">
      <div className="new-conversation-heading">
        <img src="/icons/codex-anywhere.svg" alt="" width="44" height="44" />
        <h2>今天想完成什么？</h2>
      </div>
      {loading && !projects.length ? (
        <Spinner label="加载项目" />
      ) : projects.length ? (
        <>
          <div className="new-conversation-context">
            {projects.length > 8 ? (
              <button
                type="button"
                className="project-picker-trigger"
                aria-haspopup="dialog"
                aria-label={`工作项目 ${project?.name || "选择项目"}`}
                onClick={() => setPicking(true)}
                disabled={starting}
              >
                <Folder size={17} />
                <span>{project?.name || "选择项目"}</span>
                <ChevronDown size={16} />
              </button>
            ) : (
              <label>
                工作项目
                <select
                  aria-label="工作项目"
                  value={projectId}
                  disabled={starting}
                  onChange={(event) => setProjectId(event.target.value)}
                >
                  {hosts.map((node) => (
                    <optgroup
                      key={node.id}
                      label={`${node.name}${node.online ? "" : " · 离线"}`}
                    >
                      {projects
                        .filter((entry) => entry.host_id === node.id)
                        .map((entry) => (
                          <option key={entry.id} value={entry.id}>
                            {entry.name}
                          </option>
                        ))}
                    </optgroup>
                  ))}
                </select>
              </label>
            )}
            {picking && (
              <ProjectPicker
                hosts={hosts}
                projects={projects}
                selected={projectId}
                onPick={(id) => {
                  setProjectId(id);
                  setPicking(false);
                }}
                onClose={() => setPicking(false)}
              />
            )}
            <button
              className="text-button"
              onClick={onNewProject}
              disabled={starting}
            >
              <FolderPlus size={16} />
              新建项目
            </button>
          </div>
          {project && (
            <p className="new-conversation-location">
              <Monitor size={14} />
              {host?.name}
              {!host?.online && " · 离线"}
              <span title={project.cwd}>{project.cwd}</span>
            </p>
          )}
          {virtualThread && (
            <>
              <Composer
                key={virtualThread.id}
                autoFocus
                thread={virtualThread}
                draftScope={draftScope}
                host={host}
                hostOnline={Boolean(host?.online)}
                project={project}
                runtime={runtime}
                settingsLocked={starting || Boolean(pending)}
                settingsHint={settingsHint}
                onProjectSettings={onProjectSettings}
                onSettingsChange={async (value, changes) => {
                  if (!starting && !pending)
                    setEdits({
                      projectId,
                      settings: value,
                      remember: { ...remember, ...changes },
                    });
                }}
                onSend={send}
                onInterrupt={async () => {}}
                onNavigate={onNavigate}
              />
              {!pending &&
                !edit &&
                initial?.notices.map((message) => (
                  <p role="status" key={message} className="preference-notice">
                    {message}
                  </p>
                ))}
              {runtime.error && (
                <p className="preference-notice" role="status">
                  读取推荐模型失败，将使用项目或节点默认设置。
                  <button
                    type="button"
                    className="text-button"
                    onClick={runtime.refresh}
                  >
                    重试
                  </button>
                </p>
              )}
            </>
          )}
          {pendingThread && (
            <button
              className="text-button pending-conversation-link"
              onClick={() => onNavigate(pendingThread.id)}
            >
              查看已创建的会话；草稿仍保留在此页
            </button>
          )}
          {pending && !starting && (
            <div className="new-conversation-recovery">
              <p>
                上次创建的会话会保留。你可以继续检查它的状态，也可以开始另一条对话。
              </p>
              <button
                className="text-button"
                onClick={() => {
                  if (!project) return;
                  abandonPendingConversation(project.id, draftScope);
                  const draft = readComposerDraft(
                    `new:${project.id}`,
                    draftScope,
                  );
                  writeComposerDraft(
                    `new:${project.id}`,
                    { ...draft, retryRequestId: null },
                    draftScope,
                  );
                  setPendingThread(undefined);
                  setEdits(undefined);
                }}
              >
                开始另一条新对话
              </button>
            </div>
          )}
        </>
      ) : (
        <div className="new-conversation-setup">
          <p>
            {hosts.length
              ? "选择设备上的目录，添加第一个项目。"
              : "连接运行 Codex 的电脑后，就可以从这里开始。"}
          </p>
          <button
            className="button button-primary"
            onClick={hosts.length ? onNewProject : onPair}
          >
            {hosts.length ? "添加项目" : "连接设备"}
          </button>
        </div>
      )}
    </section>
  );
}
