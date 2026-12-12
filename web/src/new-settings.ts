import {
  availablePresets,
  changeModel,
  modelId,
  permissionPresets,
} from "./execution-settings";
import type {
  ExecutionSettings,
  Project,
  RememberSettings,
  RuntimeCapabilities,
} from "./types";

export function recommendedModel(catalog: RuntimeCapabilities) {
  if (catalog.supported?.model === false) return;
  return catalog.models.find((entry) => entry.isDefault && !entry.hidden);
}

export function permissionPreset(settings: ExecutionSettings) {
  return permissionPresets.find(
    (p) =>
      p.sandbox_mode === settings.sandbox_mode &&
      p.approval_policy === settings.approval_policy,
  );
}

function supportsPermissions(
  catalog: RuntimeCapabilities,
  recent: ExecutionSettings,
) {
  const preset = permissionPreset(recent);
  if (
    !preset ||
    !availablePresets(catalog).includes(preset) ||
    catalog.supported?.sandbox_mode === false ||
    catalog.supported?.approval_policy === false
  )
    return false;
  const reviewer = recent.approvals_reviewer;
  const allowed = catalog.constraints?.approvals_reviewers;
  if (
    reviewer &&
    (!["user", "auto_review"].includes(reviewer) ||
      (allowed && !allowed.includes(reviewer)) ||
      catalog.supported?.approvals_reviewer === false ||
      (reviewer === "auto_review" && catalog.supported?.auto_review !== true))
  )
    return false;
  switch (preset.id) {
    case "workspace-write":
      return (
        !recent.network_access || catalog.supported?.network_access === true
      );
    case "read-only":
      return !recent.network_access;
    case "danger-full-access":
      return recent.network_access !== false;
  }
}

/** Only recall explicit UI choices, never a native thread readback. */
export function newSettings(
  project: Project,
  catalog?: RuntimeCapabilities | null,
) {
  const settings = { ...project.execution_settings };
  const recent = project.recent_settings || {};
  const notices: string[] = [];
  let modelSource = settings.model ? "项目默认" : "节点默认";
  let permissionSource =
    settings.sandbox_mode || settings.approval_policy ? "项目默认" : "";
  if (catalog) {
    const visible = catalog.models.filter((m) => !m.hidden);
    const match = (id?: string) =>
      visible.find((m) => modelId(m) === id || m.id === id);
    const recommended = recommendedModel(catalog);
    const preferred = settings.model || recent.model;
    const known = match(preferred);
    if (
      catalog.supported?.model !== false &&
      (!settings.model || (!known && recommended))
    ) {
      const chosen = known || recommended;
      if (preferred && !known)
        notices.push("之前的模型在此节点不可用，已改用默认模型。");
      if (chosen) {
        modelSource = known ? "最近选择" : "Codex 推荐";
        const effort =
          settings.effort ||
          (known ? recent.effort : undefined) ||
          catalog.defaults.effort;
        settings.model = modelId(chosen);
        // Keep compatible user effort but never carry an unsupported value to another model.
        const supported = chosen.supportedReasoningEfforts;
        if (supported?.length && catalog.supported?.effort !== false) {
          const next = changeModel({ effort }, chosen);
          if (
            settings.effort ||
            (known && recent.effort) ||
            (effort && next.effort !== effort)
          )
            settings.effort = next.effort || undefined;
        }
      }
    }
    const explicit =
      permissionSource ||
      settings.network_access !== undefined ||
      settings.approvals_reviewer;
    if (!explicit && recent.sandbox_mode) {
      if (supportsPermissions(catalog, recent)) {
        settings.sandbox_mode = recent.sandbox_mode;
        settings.approval_policy = recent.approval_policy;
        settings.network_access =
          recent.network_access ?? recent.sandbox_mode === "danger-full-access";
        if (recent.approvals_reviewer)
          settings.approvals_reviewer = recent.approvals_reviewer;
        permissionSource = "上次权限";
      } else {
        notices.push("上次权限不符合当前节点限制，请重新选择。");
      }
    }
  }
  return { settings, modelSource, permissionSource, notices };
}

// Apply the same preference delta locally while the hub list is refreshing.
export function withRecentSettings(
  project: Project,
  hostId: string,
  projectId: string | undefined,
  value: ExecutionSettings,
  remember: RememberSettings,
): Project {
  if (project.host_id !== hostId) return project;
  const recent = { ...project.recent_settings };
  if (remember.model) {
    delete recent.model;
    delete recent.effort;
    if (remember.model === "selected") {
      recent.model = value.model;
      if (value.effort) recent.effort = value.effort;
    }
  }
  if (project.id === projectId && remember.permissions) {
    delete recent.sandbox_mode;
    delete recent.approval_policy;
    delete recent.network_access;
    delete recent.approvals_reviewer;
    if (remember.permissions === "selected") {
      recent.sandbox_mode = value.sandbox_mode;
      recent.approval_policy = value.approval_policy;
      if (value.network_access !== undefined)
        recent.network_access = value.network_access;
      if (value.approvals_reviewer)
        recent.approvals_reviewer = value.approvals_reviewer;
    }
  }
  return { ...project, recent_settings: recent };
}
