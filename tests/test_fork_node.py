"""Bounded native forks never mutate or resume the source conversation."""

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from codex_anywhere.node import service
from codex_anywhere.node.runtime import RpcError, RuntimeGone
from codex_anywhere.node.service import NodeService


@pytest.fixture
def node(tmp_path):
    node = NodeService(
        {"server": "https://hub.invalid", "host_id": "host", "token": "test"}, tmp_path
    )
    node.runtime = SimpleNamespace(
        version={"userAgent": "codex_anywhere/0.177.3 (Windows 10)"},
        runtime_id="epoch",
        process=SimpleNamespace(returncode=None),
        loaded_threads=set(),
        request=AsyncMock(),
    )
    node.execution_epoch = "epoch"
    node.store.save_thread("parent", str(tmp_path))
    node.thread_execution["parent"] = {"settings": {"model": "original"}}
    try:
        yield node
    finally:
        node.store.close()


@pytest.fixture
def command(tmp_path):
    return {
        "id": "branch-command",
        "kind": "thread.fork",
        "payload": {
            "native_thread_id": "parent",
            "turn_id": "turn-2",
            "boundary": "after",
            "cwd": str(tmp_path),
            "title": "新方向",
            "execution_settings": {},
            "settings_revision": 0,
        },
    }


def _fork_result():
    return {
        "thread": {
            "id": "child",
            "forkedFromId": "parent",
            "turns": [{"id": "large-history"}],
            "futureField": True,
        },
        "approvalPolicy": "on-request",
        "sandbox": {"type": "readOnly"},
        "model": "inherited",
    }


@pytest.mark.parametrize("boundary,cutoff", [("before", "beforeTurnId"), ("after", "lastTurnId")])
def test_fork_uses_only_selected_boundary_and_replays_journal(node, command, boundary, cutoff):
    command["payload"]["boundary"] = boundary
    node.runtime.request.side_effect = [_fork_result(), {}]
    cwd = command["payload"]["cwd"]
    first = asyncio.run(node.handle_command(command))
    assert asyncio.run(node.handle_command(command)) == first
    assert node.runtime.request.await_count == 2
    assert node.runtime.request.await_args_list[0].args == (
        "thread/fork",
        {
            "threadId": "parent",
            cutoff: "turn-2",
            "cwd": cwd,
            "excludeTurns": True,
            "deferGoalContinuation": True,
        },
    )
    assert node.runtime.request.await_args_list[1].args == (
        "thread/name/set",
        {"threadId": "child", "name": "新方向"},
    )
    assert first["result"]["thread"] == {
        "id": "child",
        "forkedFromId": "parent",
        "futureField": True,
    }
    assert first["result"]["effective_settings"]["sandbox_mode"] == "read-only"
    assert first["result"]["settings_revision"] == 0
    assert node.runtime.loaded_threads == {"child"}
    assert node.thread_execution["parent"] == {"settings": {"model": "original"}}
    assert node.thread_execution["child"]["settings"]["model"] == "inherited"
    assert node.store.thread_cwd("child") == cwd
    assert node.store.thread_cwd("parent") == cwd
    assert not node.active_turns


def test_fork_uses_explicit_settings_and_retains_success_when_naming_fails(node, command):
    node.capabilities.validate = AsyncMock()
    settings = {
        "approval_policy": "on-request",
        "sandbox_mode": "workspace-write",
        "network_access": False,
        "model": "chosen",
        "effort": "high",
    }
    command["payload"]["execution_settings"] = settings
    node.runtime.request.side_effect = [_fork_result(), RpcError("name unavailable")]
    result = asyncio.run(node.handle_command(command))
    assert result["result"]["thread"]["id"] == "child"
    node.capabilities.validate.assert_awaited_once_with(
        node.runtime, command["payload"]["cwd"], settings
    )
    params = node.runtime.request.await_args_list[0].args[1]
    assert params["approvalPolicy"] == "on-request"
    assert params["sandbox"] == "workspace-write"
    assert params["model"] == "chosen"
    assert params["config"] == {
        "model_reasoning_effort": "high",
        "sandbox_workspace_write.network_access": False,
    }


@pytest.mark.parametrize(
    "native",
    [
        RuntimeGone("disconnected"),
        {},
        {"thread": {"id": ""}},
        {"thread": {"id": "parent"}},
        {"thread": {"id": "child", "forkedFromId": "different"}},
        {"thread": {"id": "already-loaded"}},
        {"thread": {"id": "already-saved"}},
    ],
)
def test_uncertain_fork_cannot_rename_or_retry(node, command, native):
    node.runtime.loaded_threads.add("already-loaded")
    node.store.save_thread("already-saved", "old-cwd")
    node.runtime.request.side_effect = [native]
    first = asyncio.run(node.handle_command(command))
    assert first["unknown"] is True
    assert asyncio.run(node.handle_command(command)) == first
    assert node.runtime.request.await_count == 1
    assert node.store.thread_cwd("child") is None
    assert node.store.thread_cwd("already-saved") == "old-cwd"
    assert node.runtime.loaded_threads == {"already-loaded"}


def test_native_rejection_does_not_fall_back_to_copying_everything(node, command):
    node.runtime.request.side_effect = RpcError("turn is in progress")
    response = asyncio.run(node.handle_command(command))
    assert response["error"] == "turn is in progress"
    assert not response.get("unknown")
    assert node.runtime.request.await_count == 1


@pytest.mark.parametrize(
    "bad", [{"turn_id": ""}, {"native_thread_id": None}, {"boundary": "whole"}]
)
def test_invalid_cutoff_never_reaches_native(node, command, bad):
    command["payload"].update(bad)
    assert "error" in asyncio.run(node.handle_command(command))
    node.runtime.request.assert_not_awaited()


@pytest.mark.parametrize(
    "agent,expected",
    [
        (None, False),
        ("codex_anywhere/0.177.2 (Linux)", False),
        ("codex_anywhere/0.177.3 (Windows)", True),
        ("codex_anywhere/0.177.4 (OpenCloudOS 9.6.0; x86_64)", True),
        ("codex_anywhere/0.180.0", True),
    ],
)
def test_fork_negotiation_and_runtime_guard(node, command, monkeypatch, agent, expected):
    node.runtime.version = {"userAgent": agent}
    hello = {}

    class Socket:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_):
            pass

        async def send(self, value):
            hello.update(json.loads(value))

        async def recv(self):
            raise RuntimeError("stop after hello")

    monkeypatch.setattr(service, "connect", lambda *args, **kwargs: Socket())
    with pytest.raises(RuntimeError, match="stop after hello"):
        asyncio.run(node._connect_once())
    assert ("threadFork" in hello["capabilities"]) is expected
    # A CLI downgrade may race a previously accepted command.
    node.runtime.version = {"userAgent": "codex_anywhere/0.165.0"}
    assert "0.177.3" in asyncio.run(node.handle_command(command))["error"]
    node.runtime.request.assert_not_awaited()
