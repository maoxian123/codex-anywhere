import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from codex_anywhere.hub.execution import execution_settings, project_effective_settings
from codex_anywhere.hub.models import Host, HubSetting, Thread, db


@pytest.mark.parametrize("tier", ["default", "fast"])
def test_speed_selection_is_an_execution_override(tier):
    assert execution_settings({"service_tier": tier}) == {"service_tier": tier}


def test_null_speed_selection_removes_the_override():
    assert execution_settings({"service_tier": None, "effort": "high"}) == {"effort": "high"}


@pytest.mark.parametrize(
    "tier", ["priority", "future-tier", "normal", " fast", "fast ", True, {}, []]
)
def test_only_public_normal_and_fast_are_writable(tier):
    with pytest.raises(ValueError):
        execution_settings({"service_tier": tier})


@pytest.mark.parametrize("tier", [None, "priority", "future-native-tier"])
def test_native_readback_remains_lossless_and_separate_from_write_choices(tier):
    thread = SimpleNamespace(effective_settings_revision=0, effective_settings={})
    project_effective_settings(thread, {"service_tier": tier}, 1)
    assert thread.effective_settings == {"service_tier": tier}


def test_invalid_native_speed_structure_cannot_escape_readback_sanitization():
    thread = SimpleNamespace(effective_settings_revision=0, effective_settings={})
    project_effective_settings(thread, {"service_tier": {"secret": "private"}, "effort": "high"}, 1)
    assert thread.effective_settings == {"effort": "high"}


def test_unrelated_readback_preserves_confirmed_native_speed():
    thread = SimpleNamespace(
        effective_settings_revision=0, effective_settings={"service_tier": "priority"}
    )
    project_effective_settings(thread, {"effort": "high"}, 1)
    assert thread.effective_settings == {"effort": "high", "service_tier": "priority"}


@pytest.fixture
def runtime_host(app, paired_host):
    host = paired_host()
    with app.app_context():
        db.session.get(Host, host["host"]["id"]).capabilities = [
            "runtimeSettings",
            "serviceTierWrite",
        ]
        db.session.commit()
    return host


def _recent(api):
    projects = api("GET", "/api/projects").get_json()["projects"]
    return {project["id"]: project["recent_settings"] for project in projects}


def test_remembered_model_follows_host_but_permissions_stay_in_project(
    app, api, runtime_host, paired_host, create_thread
):
    other = create_thread(paired_host("laptop"))
    sibling = create_thread({**runtime_host, "root": str(Path(runtime_host["root"]) / "other")})
    model = {"model": "chosen", "effort": "high"}
    permissions = {
        "sandbox_mode": "workspace-write",
        "approval_policy": "on-request",
        "network_access": True,
        "approvals_reviewer": "auto_review",
    }
    request = {
        "host_id": runtime_host["host"]["id"],
        "cwd": runtime_host["root"],
        "client_request_id": "remember-first",
        "execution_settings": {**model, **permissions, "service_tier": "fast"},
        "remember": {"model": "selected", "permissions": "selected"},
    }
    response = api("POST", "/api/threads", json=request)
    assert response.status_code == 202
    thread = response.get_json()["thread"]
    project_id = thread["project_id"]
    wire = json.loads(runtime_host["socket"].messages[-1])["command"]["payload"]
    assert "remember" not in wire
    assert wire["execution_settings"] == request["execution_settings"]
    assert _recent(api) == {
        other["project_id"]: {},
        sibling["project_id"]: model,
        project_id: model | permissions,
    }
    # Older clients still start with their explicit project defaults only.
    ordinary = api("POST", "/api/threads", json={"project_id": project_id})
    assert ordinary.get_json()["thread"]["execution_settings"] == {}
    assert _recent(api)[project_id] == model | permissions

    url = f"/api/threads/{thread['id']}/settings"
    change = {"execution_settings": {"model": "next"}, "remember": {"model": "selected"}}
    assert api("PATCH", url, json=change).status_code == 200
    assert api("POST", "/api/threads", json=request).get_json()["thread"]["id"] == thread["id"]
    conflict = {**request, "remember": {"model": "default"}}
    assert api("POST", "/api/threads", json=conflict).status_code == 409
    stale = {
        "execution_settings": {},
        "settings_revision": 0,
        "remember": {"permissions": "default"},
    }
    assert api("PATCH", url, json=stale).status_code == 409
    assert _recent(api)[project_id] == {"model": "next", **permissions}
    assert _recent(api)[sibling["project_id"]] == {"model": "next"}
    with app.app_context():
        db.session.add(HubSetting(key="unrelated", value={"secret": "private"}))
        db.session.commit()
    assert "private" not in api("GET", "/api/projects").get_data(as_text=True)
    deleted = api(
        "DELETE", f"/api/hosts/{request['host_id']}", json={"confirm_name": "workstation"}
    )
    assert deleted.status_code == 200
    with app.app_context():
        assert [row.key for row in HubSetting.query.all()] == ["unrelated"]


def test_remember_and_reset_unchanged_settings_do_not_increment_revision(
    api, runtime_host, create_thread
):
    thread = create_thread(runtime_host)
    url = f"/api/threads/{thread['id']}/settings"
    body = {
        "execution_settings": {
            "model": "model",
            "sandbox_mode": "read-only",
            "approval_policy": "on-request",
        }
    }
    assert api("PATCH", url, json=body).get_json()["thread"]["settings_revision"] == 1
    assert _recent(api)[thread["project_id"]] == {}
    for group, value, expected in [
        ("model", "selected", {"model": "model"}),
        ("permissions", "selected", body["execution_settings"]),
        ("model", "default", {"sandbox_mode": "read-only", "approval_policy": "on-request"}),
        ("permissions", "default", {}),
    ]:
        body["remember"] = {group: value}
        assert api("PATCH", url, json=body).get_json()["thread"]["settings_revision"] == 1
        assert _recent(api)[thread["project_id"]] == expected


def test_remember_requires_explicit_choices_even_with_defaults_or_readback(
    app, api, runtime_host, create_thread
):
    thread = create_thread(runtime_host)
    url = f"/api/threads/{thread['id']}/settings"
    defaults = {
        "model": "fallback",
        "sandbox_mode": "danger-full-access",
        "approval_policy": "never",
    }
    assert (
        api(
            "PATCH",
            f"/api/projects/{thread['project_id']}/settings",
            json={"execution_settings": defaults},
        ).status_code
        == 200
    )
    with app.app_context():
        db.session.get(Thread, thread["id"]).effective_settings = defaults
        db.session.commit()
    selected = {"permissions": "selected"}
    for remember, settings in [
        (None, {}),
        ([], {}),
        ({"bad": "selected"}, {}),
        ({"model": []}, {}),
        ({"model": "selected"}, {"effort": "high"}),
        (selected, {}),
        (selected, {"sandbox_mode": "danger-full-access"}),
        (selected, {"sandbox_mode": "read-only", "approval_policy": "never"}),
        (selected, {**defaults, "network_access": False}),
        (selected, {**defaults, "approvals_reviewer": "guardian_subagent"}),
    ]:
        body = {"execution_settings": settings, "remember": remember}
        assert api("PATCH", url, json=body).status_code == 400
        body["project_id"] = thread["project_id"]
        assert api("POST", "/api/threads", json=body).status_code == 400
    with app.app_context():
        entry = db.session.get(Thread, thread["id"])
        assert entry.execution_settings == {}
        assert Thread.query.count() == 1
        entry.project_id = None
        db.session.commit()
    assert (
        api("PATCH", url, json={"execution_settings": defaults, "remember": selected}).status_code
        == 400
    )
    assert _recent(api)[thread["project_id"]] == {}
