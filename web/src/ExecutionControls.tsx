import { useRef, useState } from "react";
import {
  ChevronDown,
  Cpu,
  Gauge,
  RefreshCw,
  Settings2,
  ShieldCheck,
  ShieldAlert,
  Zap,
} from "lucide-react";
import { api, errorText } from "./api";
import { ErrorMessage, Modal, Spinner } from "./components";
import { RemoteCommandError, remoteCommand } from "./commands";
import { desktopRegistrationMessage } from "./Projects";
import {
  availablePresets,
  availableServiceTiers,
  changeModel,
  changedOverrides,
  modelId,
  permissionLabel,
  selectedModel,
  serviceTierLabel,
  serviceTierMode,
  serviceTierSummary,
  settingsLabel,
} from "./execution-settings";
import { permissionPreset, recommendedModel } from "./new-settings";
import { useRuntimeCapabilities } from "./useRuntimeCapabilities";
import type {
  ExecutionSettings,
  DesktopRegistration,
  NativeExecutionSettings,
  Host,
  Project,
  RuntimeCapabilities,
  RememberSettings,
  Thread,
} from "./types";

function ServiceTierField({
  host,
  capabilities,
  settings,
  actual,
  disabled,
  loading,
  unavailable,
  existing = false,
  compact = false,
  onChange,
}: {
  host?: Host;
  capabilities?: RuntimeCapabilities | null;
  settings: ExecutionSettings;
  actual?: NativeExecutionSettings;
  disabled?: boolean;
  loading?: boolean;
  unavailable?: boolean;
  existing?: boolean;
  compact?: boolean;
  onChange: (settings: ExecutionSettings) => void;
}) {
  const mode = serviceTierSummary(
    settings,
    actual,
    capabilities?.defaults,
    !existing,
  );
  const tiers = capabilities
    ? availableServiceTiers(capabilities, { ...actual, ...settings })
    : [];
  const canWrite = host?.capabilities?.includes("serviceTierWrite");
  const reason = !host?.online
    ? "设备离线，连接后可切换模式"
    : !canWrite
      ? "更新节点后可切换模式"
      : loading
        ? "正在读取可用模式"
        : unavailable || !capabilities
          ? "模式设置暂不可用，请刷新后重试"
          : capabilities.supported?.service_tier_write !== true
            ? "此 Codex 版本不支持切换模式"
            : "";
  const selected = serviceTierMode(mode.next) || "";
  const blocked = disabled || Boolean(reason) || !tiers.length;
  const title = [
    existing && !mode.currentKnown
      ? "尚未读取此会话的实际模式；下次模式与历史实际模式分别显示。"
      : "来自会话最近同步的实际设置。",
    actual?.service_tier === null
      ? "Codex 未选择加速档位，使用默认正常模式。"
      : "",
    "切换只保存此会话设置，从下一轮消息生效。",
    reason,
    !host?.online && mode.currentKnown ? "离线缓存" : "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <div
      className={
        compact ? "composer-service-tier-control" : "execution-service-tier"
      }
    >
      <span
        className={`composer-service-tier ${mode.currentKnown || !existing ? "is-known" : "is-unknown"}${selected === "fast" ? " is-accelerated" : ""}`}
        role="status"
        aria-label={
          compact
            ? existing
              ? "当前 Codex 模式"
              : "新对话 Codex 模式"
            : "运行模式"
        }
        title={title}
      >
        {compact && <Zap size={14} aria-hidden="true" />}
        <span className={compact ? "sr-only" : undefined}>{mode.text}</span>
        {compact && (
          <span aria-hidden="true">
            {mode.pending && existing ? "→" : ""}
            {selected === "fast"
              ? "快速"
              : selected === "default"
                ? "正常"
                : selected === "ultrafast"
                  ? "超快"
                  : mode.nextKnown
                    ? "其他"
                    : "模式"}
          </span>
        )}
        {!host?.online && mode.currentKnown && <small> · 离线缓存</small>}
      </span>
      <label
        className={
          compact ? "composer-service-tier-select" : "service-tier-select"
        }
        title={reason || mode.text + " · 点击切换下次模式"}
      >
        <span>{compact ? "切换模式" : "下次运行模式"}</span>
        <select
          aria-label={compact ? "切换 Codex 模式" : "下次运行模式"}
          value={selected}
          disabled={blocked}
          onChange={(event) => {
            if (
              !blocked &&
              (event.target.value === "default" ||
                event.target.value === "fast")
            )
              onChange({ ...settings, service_tier: event.target.value });
          }}
        >
          {!tiers.includes(selected as "default" | "fast") && (
            <option value={selected} disabled>
              {mode.nextKnown
                ? serviceTierLabel(mode.next)
                : existing
                  ? "沿用会话模式"
                  : "模式待读取"}
            </option>
          )}
          {tiers.map((tier) => (
            <option key={tier} value={tier}>
              {serviceTierLabel(tier)}
            </option>
          ))}
        </select>
      </label>
      {!compact && reason && <small>{reason}</small>}
    </div>
  );
}

export function ThreadServiceTierControl({
  thread,
  host,
  disabled,
  onSave,
  onBusyChange,
  providedRuntime,
}: {
  providedRuntime?: ReturnType<typeof useRuntimeCapabilities>;
  thread: Thread;
  host?: Host;
  disabled?: boolean;
  onSave?: (
    settings: ExecutionSettings,
    remember?: RememberSettings,
  ) => Promise<void>;
  onBusyChange?: (busy: boolean) => void;
}) {
  const localRuntime = useRuntimeCapabilities(
    providedRuntime ? undefined : host,
    thread.cwd,
  );
  const runtime = providedRuntime || localRuntime;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  return (
    <div className="thread-service-tier-control">
      <ServiceTierField
        host={host}
        capabilities={runtime.value}
        settings={thread.execution_settings || {}}
        actual={thread.effective_settings}
        existing={!thread.id.startsWith("new:")}
        compact
        disabled={disabled || saving || !onSave}
        loading={runtime.loading}
        unavailable={Boolean(runtime.reason || runtime.error)}
        onChange={(settings) => {
          if (!onSave || saving) return;
          setSaving(true);
          onBusyChange?.(true);
          setError("");
          void onSave(settings)
            .catch((reason) => setError(errorText(reason)))
            .finally(() => {
              setSaving(false);
              onBusyChange?.(false);
            });
        }}
      />
      {error && <ErrorMessage>{error}</ErrorMessage>}
    </div>
  );
}

export function ExecutionFields({
  capabilities,
  settings,
  disabled,
  onChange,
  inheritedPermissionLabel,
  inheritedModelLabel,
  allowReadonlyNetwork = true,
  onFollow,
  compact = false,
  pending = false,
}: {
  capabilities: RuntimeCapabilities;
  settings: NativeExecutionSettings;
  disabled?: boolean;
  onChange: (
    settings: NativeExecutionSettings,
    edited?: (keyof ExecutionSettings)[],
  ) => void;
  inheritedPermissionLabel?: string;
  inheritedModelLabel?: string;
  allowReadonlyNetwork?: boolean;
  onFollow?: () => void;
  compact?: boolean;
  pending?: boolean;
}) {
  const effective = { ...capabilities.defaults, ...settings };
  const model =
    !effective.model && inheritedModelLabel
      ? undefined
      : selectedModel(capabilities, settings);
  const currentId = model ? modelId(model) : effective.model || "";
  const models = capabilities.models.filter(
    (entry) => !entry.hidden || modelId(entry) === currentId,
  );
  const unknownModel = Boolean(
    currentId &&
    !models.some(
      (entry) => modelId(entry) === currentId || entry.id === currentId,
    ),
  );
  const efforts = model?.supportedReasoningEfforts || [];
  const currentEffort =
    effective.effort ||
    (inheritedModelLabel ? "" : model?.defaultReasoningEffort) ||
    "";
  const presets = availablePresets(capabilities);
  const preset = presets.find(
    (entry) =>
      entry.sandbox_mode === effective.sandbox_mode &&
      entry.approval_policy === effective.approval_policy,
  );
  const supported = capabilities.supported;
  const allowedReviewers = capabilities.constraints?.approvals_reviewers || [];
  const autoReviewer = allowedReviewers.find(
    (value) => value === "auto_review",
  );
  const humanReviewer = allowedReviewers.find((value) => value === "user");
  const fullAccess = effective.sandbox_mode === "danger-full-access";
  const readonlyNetworkBlocked =
    effective.sandbox_mode === "read-only" && !allowReadonlyNetwork;
  return (
    <div className={compact ? "quick-fields" : "execution-fields"}>
      <label title={model?.description || "切换模型"}>
        {compact ? (
          <>
            <Cpu size={15} />
            <span>
              {pending ? "下次：" : ""}
              {model?.displayName || currentId || "默认模型"}
            </span>
            <ChevronDown size={13} />
          </>
        ) : (
          <span>模型</span>
        )}
        <select
          aria-label="模型"
          value={currentId}
          disabled={disabled || supported?.model === false || !models.length}
          onChange={(event) => {
            if (event.target.value === "" && currentId && onFollow) {
              onFollow();
              return;
            }
            const chosen = models.find(
              (entry) => modelId(entry) === event.target.value,
            );
            if (chosen)
              onChange(
                changeModel(
                  {
                    ...settings,
                    ...(effective.effort ? { effort: effective.effort } : {}),
                  },
                  chosen,
                ),
                ["model", "effort"],
              );
          }}
        >
          {currentId && onFollow && <option value="">跟随 Codex 推荐</option>}
          {!currentId && (
            <option value="">{inheritedModelLabel || "节点默认模型"}</option>
          )}
          {unknownModel && (
            <option value={currentId}>{currentId}（当前会话）</option>
          )}
          {models.map((entry) => (
            <option key={entry.id} value={modelId(entry)}>
              {entry.displayName || modelId(entry)}
              {entry.isDefault ? " · 默认" : ""}
            </option>
          ))}
          {!models.length && !currentId && (
            <option value="" disabled>
              节点未返回可用模型
            </option>
          )}
        </select>
      </label>
      <label title="推理强度">
        {compact ? (
          <>
            <Gauge size={15} />
            <span className="composer-effort">{currentEffort || "强度"}</span>
            <ChevronDown size={13} />
          </>
        ) : (
          <span>推理强度</span>
        )}
        <select
          aria-label="推理强度"
          value={currentEffort}
          disabled={disabled || supported?.effort === false || !efforts.length}
          onChange={(event) =>
            onChange({ ...settings, effort: event.target.value }, ["effort"])
          }
        >
          {(!currentEffort || !efforts.length) && (
            <option value={currentEffort}>
              {currentEffort ||
                (unknownModel
                  ? "当前模型未报告强度"
                  : inheritedModelLabel || "节点默认")}
            </option>
          )}
          {currentEffort &&
            efforts.length > 0 &&
            !efforts.some(
              (entry) => entry.reasoningEffort === currentEffort,
            ) && (
              <option value={currentEffort}>{currentEffort}（当前设置）</option>
            )}
          {efforts.map((entry) => (
            <option
              key={entry.reasoningEffort}
              value={entry.reasoningEffort}
              title={entry.description}
            >
              {entry.reasoningEffort}
            </option>
          ))}
        </select>
      </label>
      <label
        className={fullAccess ? "is-full-access" : ""}
        title={permissionLabel(effective)}
      >
        {compact ? (
          <>
            {fullAccess ? <ShieldAlert size={15} /> : <ShieldCheck size={15} />}
            <span>
              {preset?.label.split(" · ")[0] ||
                (effective.sandbox_mode || effective.approval_policy
                  ? "自定义权限"
                  : "原权限")}
            </span>
            <ChevronDown size={13} />
          </>
        ) : (
          <span>权限</span>
        )}
        <select
          aria-label="权限"
          value={preset?.id || "custom"}
          disabled={
            disabled ||
            supported?.sandbox_mode === false ||
            supported?.approval_policy === false ||
            !presets.length
          }
          onChange={(event) => {
            const chosen = presets.find(
              (entry) => entry.id === event.target.value,
            );
            if (chosen)
              onChange(
                {
                  ...settings,
                  sandbox_mode: chosen.sandbox_mode,
                  approval_policy: chosen.approval_policy,
                  network_access: chosen.id === "danger-full-access",
                },
                ["sandbox_mode", "approval_policy", "network_access"],
              );
          }}
        >
          {!preset && (
            <option value="custom">
              {!effective.sandbox_mode &&
              !effective.approval_policy &&
              inheritedPermissionLabel
                ? inheritedPermissionLabel
                : permissionLabel(effective)}
            </option>
          )}
          {presets.map((entry) => (
            <option key={entry.id} value={entry.id}>
              {entry.label}
            </option>
          ))}
        </select>
      </label>
      {!compact &&
        (supported?.network_access === true ||
          (supported?.auto_review === true &&
            supported?.approvals_reviewer === true &&
            autoReviewer &&
            humanReviewer)) && (
          <details className="execution-advanced">
            <summary aria-label="更多权限设置">
              <Settings2 size={14} /> 网络与审阅
            </summary>
            <div>
              {supported?.network_access === true && (
                <div>
                  <label className="checkbox-label">
                    <input
                      type="checkbox"
                      checked={
                        fullAccess ||
                        (!readonlyNetworkBlocked &&
                          effective.network_access === true)
                      }
                      disabled={
                        disabled || fullAccess || readonlyNetworkBlocked
                      }
                      onChange={(event) =>
                        onChange(
                          { ...settings, network_access: event.target.checked },
                          ["network_access"],
                        )
                      }
                    />
                    允许沙箱联网
                  </label>
                  {fullAccess && (
                    <p className="field-hint">
                      完全访问始终允许联网。限制联网请选择工作区写入。
                    </p>
                  )}
                  {readonlyNetworkBlocked && (
                    <p className="field-hint">
                      新会话的只读沙箱不支持联网。需要联网请选择工作区写入。
                    </p>
                  )}
                </div>
              )}
              {supported?.auto_review === true &&
                supported?.approvals_reviewer === true &&
                autoReviewer &&
                humanReviewer && (
                  <label className="checkbox-label">
                    <input
                      type="checkbox"
                      checked={effective.approvals_reviewer === autoReviewer}
                      disabled={disabled}
                      onChange={(event) =>
                        onChange(
                          {
                            ...settings,
                            approvals_reviewer: event.target.checked
                              ? autoReviewer
                              : humanReviewer,
                          },
                          ["approvals_reviewer"],
                        )
                      }
                    />
                    使用原生自动审阅
                  </label>
                )}
            </div>
          </details>
        )}
    </div>
  );
}

export function RuntimeSettingsEditor({
  host,
  cwd,
  settings,
  displaySettings,
  disabled,
  onChange,
  permissionsMode = "new",
  showServiceTier = true,
  providedRuntime,
}: {
  host?: Host;
  cwd: string;
  settings: ExecutionSettings;
  disabled?: boolean;
  onChange: (
    settings: ExecutionSettings,
    edited?: (keyof ExecutionSettings)[],
  ) => void;
  providedRuntime?: ReturnType<typeof useRuntimeCapabilities>;
  permissionsMode?: "new" | "existing";
  displaySettings?: NativeExecutionSettings;
  showServiceTier?: boolean;
}) {
  const localRuntime = useRuntimeCapabilities(
    providedRuntime ? undefined : host,
    cwd,
  );
  const runtime = providedRuntime || localRuntime;
  // Capability defaults describe this Codex installation, which may itself run
  // unrestricted. New tasks use our safe defaults; imported tasks keep native
  // settings unless the user explicitly selects an override.
  const capabilities = runtime.value
    ? {
        ...runtime.value,
        defaults: {
          ...(permissionsMode === "new"
            ? {
                model:
                  recommendedModel(runtime.value)?.model ||
                  runtime.value.defaults.model,
                effort: runtime.value.defaults.effort,
                sandbox_mode: "workspace-write",
                approval_policy: "on-request",
              }
            : {}),
        },
      }
    : null;
  const displayed = { ...displaySettings, ...settings };
  return (
    <div className="runtime-settings-editor">
      {showServiceTier && (
        <ServiceTierField
          host={host}
          capabilities={runtime.value}
          settings={settings}
          actual={displaySettings}
          existing={permissionsMode === "existing"}
          disabled={disabled}
          loading={runtime.loading}
          unavailable={Boolean(runtime.reason || runtime.error)}
          onChange={onChange}
        />
      )}
      {capabilities ? (
        <ExecutionFields
          capabilities={capabilities}
          settings={displayed}
          disabled={disabled || !host?.online || !!runtime.reason}
          onChange={(next, edited) =>
            onChange(
              changedOverrides(settings, displayed, next, edited),
              edited,
            )
          }
          inheritedPermissionLabel={
            permissionsMode === "existing" ? "保留原会话设置" : undefined
          }
          inheritedModelLabel={
            permissionsMode === "existing" ? "保留原会话设置" : undefined
          }
          allowReadonlyNetwork={permissionsMode === "existing"}
        />
      ) : (
        <div className="execution-unavailable">
          <span>
            {runtime.loading ? (
              <Spinner label="读取模型与运行设置" />
            ) : (
              runtime.reason || "模型与运行设置暂不可用"
            )}
          </span>
          <div className="execution-fields" aria-label="运行设置不可用">
            {["模型", "推理强度", "权限"].map((label) => (
              <label key={label}>
                <span>{label}</span>
                <select disabled aria-label={label}>
                  <option>
                    {label === "模型"
                      ? settings.model ||
                        (permissionsMode === "existing"
                          ? "保留原会话设置"
                          : "节点默认")
                      : label === "推理强度"
                        ? settings.effort ||
                          (permissionsMode === "existing"
                            ? "保留原会话设置"
                            : "节点默认")
                        : permissionsMode === "existing" &&
                            !settings.sandbox_mode &&
                            !settings.approval_policy
                          ? "保留原会话设置"
                          : permissionLabel(settings)}
                  </option>
                </select>
              </label>
            ))}
          </div>
        </div>
      )}
      {!runtime.reason && (
        <button
          type="button"
          className="icon-button runtime-refresh"
          aria-label="刷新模型与运行设置"
          disabled={runtime.loading || disabled}
          onClick={runtime.refresh}
        >
          <RefreshCw size={13} />
        </button>
      )}
      {runtime.error && <ErrorMessage>{runtime.error}</ErrorMessage>}
    </div>
  );
}

export function ThreadExecutionControls({
  thread,
  host,
  project,
  onSave,
  onProjectSettings,
  onBusyChange,
  hideServiceTier = false,
  inline = false,
  providedRuntime,
  disabled,
}: {
  thread: Thread;
  host?: Host;
  project?: Project;
  onSave?: (
    settings: ExecutionSettings,
    remember?: RememberSettings,
  ) => Promise<void>;
  onProjectSettings?: (project: Project) => void;
  onBusyChange?: (busy: boolean) => void;
  hideServiceTier?: boolean;
  inline?: boolean;
  providedRuntime?: ReturnType<typeof useRuntimeCapabilities>;
  disabled?: boolean;
}) {
  const localRuntime = useRuntimeCapabilities(
    providedRuntime ? undefined : host,
    thread.cwd,
  );
  const runtime = providedRuntime || localRuntime;
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const isNew = thread.id.startsWith("new:");
  const pending =
    (thread.settings_revision ?? 0) > (thread.effective_settings_revision ?? 0);
  const desired = thread.execution_settings || {};
  const displayed = { ...thread.effective_settings, ...desired };
  const locked = disabled || saving || !onSave;
  const save = async (
    settings: ExecutionSettings,
    edited: (keyof ExecutionSettings)[] = [],
    reset?: RememberSettings,
  ) => {
    if (!onSave || locked) return;
    if (
      isNew &&
      (edited.includes("network_access") ||
        edited.includes("approvals_reviewer"))
    ) {
      // Only a new draft has a known, safe base preset. Imported threads must
      // retain their native sandbox and approval policy unless explicitly set.
      settings = {
        sandbox_mode: "workspace-write",
        approval_policy: "on-request",
        ...settings,
      };
    }
    const remember: RememberSettings = { ...reset };
    if (edited.includes("model") && settings.model) remember.model = "selected";

    if (
      thread.project_id &&
      edited.some((key) =>
        [
          "sandbox_mode",
          "approval_policy",
          "network_access",
          "approvals_reviewer",
        ].includes(key),
      ) &&
      permissionPreset(settings) &&
      (!settings.approvals_reviewer ||
        ["user", "auto_review"].includes(settings.approvals_reviewer)) &&
      !(settings.sandbox_mode === "read-only" && settings.network_access)
    )
      remember.permissions = "selected";
    setSaving(true);
    onBusyChange?.(true);
    setError("");
    try {
      await onSave(
        settings,
        Object.keys(remember).length ? remember : undefined,
      );
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setSaving(false);
      onBusyChange?.(false);
    }
  };
  const recommended = runtime.value && recommendedModel(runtime.value);
  const followRecommended = recommended
    ? () =>
        void save(
          changedOverrides(
            desired,
            displayed,
            changeModel(displayed, recommended),
            ["model", "effort"],
          ),
          [],
          { model: "default" },
        )
    : undefined;
  const canResetPermissions =
    runtime.value &&
    runtime.value.supported?.sandbox_mode !== false &&
    runtime.value.supported?.approval_policy !== false &&
    availablePresets(runtime.value).some((p) => p.id === "workspace-write");
  const editor = (
    <div className="thread-execution-controls">
      <RuntimeSettingsEditor
        host={host}
        cwd={thread.cwd}
        providedRuntime={runtime}
        settings={desired}
        displaySettings={thread.effective_settings}
        permissionsMode={isNew ? "new" : "existing"}
        disabled={locked}
        showServiceTier={!hideServiceTier}
        onChange={(settings, edited) => void save(settings, edited)}
      />
      {inline && runtime.value && (
        <div className="recent-controls">
          <p>
            新对话沿用本节点上次选择的模型和本项目上次选择的权限。项目默认值优先。
          </p>
          <div>
            {recommended && (
              <button
                className="button button-quiet"
                type="button"
                disabled={locked || !host?.online}
                onClick={followRecommended}
              >
                跟随推荐 · {recommended.displayName || modelId(recommended)}
              </button>
            )}
            {canResetPermissions && thread.project_id && (
              <button
                type="button"
                className="button button-quiet"
                disabled={locked || !host?.online}
                onClick={() => {
                  const settings = {
                    ...desired,
                    sandbox_mode: "workspace-write",
                    approval_policy: "on-request",
                    network_access: false,
                  };
                  delete settings.approvals_reviewer;
                  void save(settings, [], { permissions: "default" });
                }}
              >
                恢复工作区写入 · 按需审批
              </button>
            )}
          </div>
        </div>
      )}
      <div className="execution-status">
        <span title={settingsLabel(thread.effective_settings)}>
          {saving
            ? "保存设置…"
            : pending
              ? "已保存，下次执行生效"
              : isNew
                ? "发送首条消息时保存"
                : "运行设置"}
        </span>
        {pending && (
          <span className="effective-settings">
            当前：{settingsLabel(thread.effective_settings)}
          </span>
        )}
        {project && onProjectSettings && (
          <button
            type="button"
            className="text-button"
            disabled={saving}
            onClick={() => {
              setOpen(false);
              onProjectSettings(project);
            }}
          >
            项目默认设置
          </button>
        )}
      </div>
      {error && <ErrorMessage>{error}</ErrorMessage>}
    </div>
  );
  if (!inline) return editor;
  return (
    <>
      <ExecutionFields
        capabilities={{
          ...runtime.value,
          defaults: {},
          models: runtime.value?.models || [],
        }}
        settings={displayed}
        inheritedModelLabel={isNew ? undefined : "保留原会话设置"}
        inheritedPermissionLabel={isNew ? undefined : "保留原会话设置"}
        compact
        onFollow={followRecommended}
        pending={pending}
        disabled={locked || !host?.online || !runtime.value || !!runtime.reason}
        onChange={(next, edited) =>
          void save(changedOverrides(desired, displayed, next, edited), edited)
        }
      />
      <button
        className="icon-button quick-settings"
        type="button"
        aria-label="运行设置"
        title="运行设置、网络与审阅"
        onClick={() => setOpen(true)}
      >
        <Settings2 size={17} />
      </button>
      {error && !open && <ErrorMessage>{error}</ErrorMessage>}
      {open && (
        <Modal
          title="运行设置"
          subtitle={isNew ? "用于即将创建的对话" : "修改会在下一轮消息生效"}
          preventClose={saving}
          onClose={() => setOpen(false)}
        >
          {editor}
          <div className="modal-actions">
            <button
              type="button"
              className="button button-primary"
              disabled={saving}
              onClick={() => setOpen(false)}
            >
              完成
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}

export function ProjectSettingsDialog({
  project,
  host,
  onClose,
  onSaved,
}: {
  project: Project;
  host?: Host;
  onClose: () => void;
  onSaved: (project: Project) => void;
}) {
  const [settings, setSettings] = useState<ExecutionSettings>(
    project.execution_settings || {},
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const desktopRequest = useRef(false);
  const [desktopBusy, setDesktopBusy] = useState(false);
  const [desktopResult, setDesktopResult] = useState("");
  const desktopSupported =
    host?.id === project.host_id &&
    host.capabilities?.includes("desktopProjects");
  const syncDesktop = async () => {
    if (!host?.online || !desktopSupported || busy || desktopRequest.current)
      return;
    desktopRequest.current = true;
    setDesktopBusy(true);
    setDesktopResult("");
    try {
      const result = await remoteCommand<{
        cwd: string;
        desktop_registration: DesktopRegistration;
      }>(`/projects/${encodeURIComponent(project.id)}/desktop`, {});
      setDesktopResult(desktopRegistrationMessage(result.desktop_registration));
    } catch (reason) {
      setDesktopResult(
        reason instanceof RemoteCommandError &&
          reason.command.status === "unknown"
          ? "登记结果尚未确认，请重新检查后手动同步。"
          : "同步暂未完成，请检查设备连接后手动重试。",
      );
    } finally {
      desktopRequest.current = false;
      setDesktopBusy(false);
    }
  };
  const save = async () => {
    if (busy || desktopRequest.current) return;
    setBusy(true);
    setError("");
    try {
      const result = await api<{ project: Project }>(
        `/projects/${encodeURIComponent(project.id)}/settings`,
        {
          method: "PATCH",
          body: JSON.stringify({ execution_settings: settings }),
        },
      );
      onSaved(result.project);
      onClose();
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      title="项目默认设置"
      subtitle={`${project.name} · ${project.cwd}`}
      preventClose={busy || desktopBusy}
      onClose={() => {
        if (!busy && !desktopRequest.current) onClose();
      }}
    >
      <div className="form-stack">
        <p className="field-hint">
          固定的项目默认值优先于最近选择，仅用于新对话。清空并保存后恢复自动选择。
        </p>
        <button
          type="button"
          className="text-button"
          disabled={busy || desktopBusy || !Object.keys(settings).length}
          onClick={() => setSettings({})}
        >
          清空项目默认值
        </button>
        <RuntimeSettingsEditor
          host={host}
          cwd={project.cwd}
          settings={settings}
          disabled={busy || desktopBusy}
          onChange={setSettings}
        />
        <section className="form-stack" aria-label="桌面版项目">
          <p className="field-hint">
            登记到{host?.name ? ` ${host.name} 的` : "此设备的"} Codex
            项目列表，请在同一设备、同一 Codex 数据目录下查看。
          </p>
          <div>
            <button
              type="button"
              className="button button-small"
              disabled={
                busy || desktopBusy || !host?.online || !desktopSupported
              }
              onClick={() => void syncDesktop()}
            >
              {desktopBusy ? (
                <Spinner label="同步桌面项目中" />
              ) : (
                "同步到桌面版"
              )}
            </button>
          </div>
          {!desktopSupported ? (
            <p className="field-hint">更新节点后支持同步到桌面版。</p>
          ) : !host?.online ? (
            <p className="field-hint">设备上线后可同步到桌面版。</p>
          ) : null}
          {desktopResult && (
            <p role="status" className="field-hint">
              {desktopResult}
            </p>
          )}
        </section>
        {error && <ErrorMessage>{error}</ErrorMessage>}
        <div className="modal-actions">
          <button
            className="button button-quiet"
            onClick={onClose}
            disabled={busy || desktopBusy}
          >
            取消
          </button>
          <button
            className="button button-primary"
            onClick={() => void save()}
            disabled={
              busy ||
              desktopBusy ||
              !host?.online ||
              !host.capabilities?.includes("runtimeSettings")
            }
          >
            {busy ? "保存中…" : "保存项目默认"}
          </button>
        </div>
      </div>
    </Modal>
  );
}
