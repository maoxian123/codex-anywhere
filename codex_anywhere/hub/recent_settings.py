"""Explicit browser choices for suggesting new conversation settings."""

from sqlalchemy.orm import aliased

from .models import HubSetting, Project, db

MODEL_KEYS = ("model", "effort")
PERMISSION_KEYS = ("sandbox_mode", "approval_policy", "network_access", "approvals_reviewer")
PRESETS = {
    ("read-only", "on-request"),
    ("workspace-write", "on-request"),
    ("danger-full-access", "never"),
}


def _key(host_id, project_id=None):
    # Accept both persisted IDs and query expressions so reads and writes agree.
    prefix = "recent:" + host_id + ":"
    return prefix + "model" if project_id is None else prefix + "permissions:" + project_id


def _pick(settings, keys):
    return {key: settings[key] for key in keys if key in settings}


def with_recent_settings(query):
    """Two primary-key joins keep the inventory to a single non-correlated query."""
    model, permissions = aliased(HubSetting), aliased(HubSetting)
    return (
        query.add_columns(model.value, permissions.value)
        .outerjoin(model, model.key == _key(Project.host_id))
        .outerjoin(permissions, permissions.key == _key(Project.host_id, Project.id))
        .group_by(model.key, permissions.key)
    )


def recent_settings(model, permissions):
    return _pick(model or {}, MODEL_KEYS) | _pick(permissions or {}, PERMISSION_KEYS)


def _save(key, value):
    record = db.session.get(HubSetting, key)
    if value:
        if record is None:
            db.session.add(HubSetting(key=key, value=value))
        else:
            record.value = value
    elif record is not None:
        db.session.delete(record)


def remember_settings(host_id, project_id, settings, remember):
    """Stage selected groups alongside the accepted write, never native readbacks."""
    if not isinstance(remember, dict) or set(remember) - {"model", "permissions"}:
        raise ValueError("remember 只支持 model 和 permissions")
    if not remember:
        return
    if any(value not in ("selected", "default") for value in remember.values()):
        raise ValueError("记忆选项必须为 selected 或 default")
    if remember.get("model") == "selected" and "model" not in settings:
        raise ValueError("请明确选择要记住的模型")
    if "permissions" in remember and not project_id:
        raise ValueError("未关联项目的会话无法记忆项目权限")
    if remember.get("permissions") == "selected":
        mode = settings.get("sandbox_mode")
        network = settings.get("network_access")
        if (mode, settings.get("approval_policy")) not in PRESETS:
            raise ValueError("请明确选择完整的权限预设")
        if (mode == "read-only" and network) or (mode == "danger-full-access" and network is False):
            raise ValueError("联网选择与权限预设不符")
        if settings.get("approvals_reviewer", "user") not in ("user", "auto_review"):
            raise ValueError("不支持记忆此审批执行者")

    if "model" in remember:
        model = _pick(settings, MODEL_KEYS) if remember["model"] == "selected" else None
        _save(_key(host_id), model)
    if "permissions" in remember:
        permissions = (
            _pick(settings, PERMISSION_KEYS) if remember["permissions"] == "selected" else None
        )
        _save(_key(host_id, project_id), permissions)


def forget_host_settings(host_id):
    HubSetting.query.filter(
        HubSetting.key.startswith(f"recent:{host_id}:", autoescape=True)
    ).delete(synchronize_session=False)
