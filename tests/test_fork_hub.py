"""Contract tests for native conversation forks and their hub projection."""

import json
from uuid import uuid4

import pytest

from codex_anywhere.hub.models import Command, Host, Item, Thread, db
from codex_anywhere.hub.transport import handle_node_message

SETTINGS = {"model": "chosen-model", "sandbox_mode": "read-only", "approval_policy": "on-request"}
QUESTION = "需要修改的问题" + "长" * 16_000 + "末尾"
USER = "1" * 32
ANSWER = "2" * 32
LATER = "3" * 32


def _item(thread_id, item_id, position, turn, kind, **data):
    return Item(
        id=item_id,
        thread_id=thread_id,
        native_id=f"native-item-{position}",
        position=position,
        turn_id=turn,
        type=kind,
        data={"type": kind, **data},
    )


@pytest.fixture
def source(app, paired_host, create_thread):
    peer = paired_host()
    thread = create_thread(peer, "原会话")
    host_id = peer["host"]["id"]
    tid = thread["id"]
    with app.app_context():
        db.session.get(Host, host_id).capabilities = [
            "threadFork",
            "lazyHistory",
            "runtimeSettings",
        ]
        row = db.session.get(Thread, tid)
        row.execution_settings = SETTINGS
        row.settings_revision = 3
        db.session.add_all(
            [
                _item(
                    tid,
                    USER,
                    1,
                    "first",
                    "userMessage",
                    content=[{"type": "text", "text": "raw context including quotes"}],
                    _displayText=QUESTION,
                ),
                _item(tid, ANSWER, 2, "first", "agentMessage", phase="final_answer", text="回答"),
                _item(tid, LATER, 3, "second", "userMessage", text="后续内容"),
            ]
        )
        db.session.commit()
        original = row.as_dict()
    peer["socket"].messages.clear()
    return peer, original


def _request(api, thread, item=ANSWER, client_id=None):
    return api(
        "POST",
        f"/api/threads/{thread['id']}/fork",
        json={"item_id": item, "client_id": client_id or uuid4().hex},
    )


def _sent(peer):
    frames = [json.loads(message) for message in peer["socket"].messages]
    return [frame["command"] for frame in frames if frame["type"] == "command"]


def _complete(app, peer, command_id, **fields):
    handle_node_message(
        app,
        peer["host"]["id"],
        {"type": "command_result", "id": command_id, **fields},
    )


def _result(api, command_id):
    return api("GET", f"/api/commands/{command_id}").get_json()["command"]


@pytest.mark.parametrize(("item", "boundary"), [(USER, "before"), (ANSWER, "after")])
def test_fork_uses_source_turn_and_creates_only_the_native_child(app, api, source, item, boundary):
    peer, original = source
    key = uuid4().hex
    response = _request(api, original, item, key)
    assert response.status_code == 202, response.get_json()
    command = response.get_json()["command"]
    assert command["kind"] == "thread.fork"
    assert _request(api, original, item, key).get_json()["command"]["id"] == command["id"]
    assert _request(api, original, LATER, key).status_code == 409
    [wire] = _sent(peer)
    assert wire["id"] == command["id"]
    payload = wire["payload"]
    assert payload["native_thread_id"] == original["native_id"]
    assert payload["turn_id"] == "first" and payload["boundary"] == boundary
    assert payload["cwd"] == original["cwd"] and payload["title"]
    assert payload["execution_settings"] == SETTINGS and payload["settings_revision"] == 0
    with app.app_context():
        assert Thread.query.count() == 1
        assert db.session.get(Command, wire["id"]).kind == "thread.fork"

    native = {"id": "branch", "cwd": original["cwd"], "forkedFromId": original["native_id"]}
    _complete(
        app,
        peer,
        command["id"],
        result={"thread": native, "effective_settings": SETTINGS, "settings_revision": 0},
    )
    done = _result(api, command["id"])
    assert done["status"] == "completed", done
    result = done["result"]
    child = result["thread"]
    assert child["id"] != original["id"] and child["native_id"] == "branch"
    assert child["imported"] and not child["history_loaded"]
    for field in ("cwd", "host_id", "project_id", "execution_settings"):
        assert child[field] == original[field]
    if item == USER:
        assert result["draft"] == QUESTION
    else:
        assert not result.get("draft")
    detail = api("GET", f"/api/threads/{child['id']}?item_limit=10").get_json()
    assert detail["items"] == []
    assert detail["forked_from"] == {
        "thread_id": original["id"],
        "item_id": item,
        "title": original["title"],
    }
    assert _request(api, original, item, key).get_json()["command"]["id"] == command["id"]
    assert len(_sent(peer)) == 1
    with app.app_context():
        assert db.session.get(Thread, original["id"]).as_dict() == original
        assert Item.query.filter_by(thread_id=original["id"]).count() == 3
        assert Thread.query.count() == 2


def test_catalog_can_discover_child_before_fork_result(app, api, source):
    peer, original = source
    cmd = _request(api, original).get_json()["command"]
    native = {"id": "discovered-child", "name": "目录标题", "cwd": original["cwd"]}
    handle_node_message(
        app,
        original["host_id"],
        {
            "type": "event",
            "event_id": uuid4().hex,
            "runtime_id": peer["runtime_id"],
            "method": "anywhere/catalog_sync",
            "params": {"threads": [native], "limit": 50, "scanned_count": 1},
        },
    )
    with app.app_context():
        child_id = Thread.query.filter_by(native_id=native["id"]).one().id
    _complete(app, peer, cmd["id"], result={"thread": native})
    result = _result(api, cmd["id"])
    assert result["status"] == "completed"
    assert result["result"]["thread"]["id"] == child_id
    with app.app_context():
        assert Thread.query.count() == 2
        assert db.session.get(Thread, child_id).execution_settings == SETTINGS


def test_fork_requires_session_csrf_and_item_owned_by_source(
    app, api, logged_in, source, paired_host, create_thread
):
    peer, original = source
    path = f"/api/threads/{original['id']}/fork"
    payload = {"item_id": ANSWER, "client_id": uuid4().hex}
    assert app.test_client().post(path, json=payload).status_code == 401
    assert logged_in.post(path, json=payload).status_code == 403
    for fields in ({"turn_id": "wrong"}, {"boundary": "before"}, {"cwd": "/elsewhere"}):
        assert api("POST", path, json={**payload, **fields}).status_code == 400
    other = paired_host("other")
    for remote in (peer, other):
        thread = create_thread(remote)
        with app.app_context():
            foreign = uuid4().hex
            db.session.add(_item(thread["id"], foreign, 2, "first", "agentMessage", text="外部"))
            db.session.commit()
        assert _request(api, original, foreign).status_code in (400, 404, 409)
    with app.app_context():
        assert Command.query.filter_by(kind="thread.fork").count() == 0


def test_fork_rejects_non_message_anchors_and_unfinished_turns(app, api, source):
    peer, original = source
    tid = original["id"]
    candidates = [
        ("commandExecution", {}),
        ("agentMessage", {"phase": "commentary", "text": "中间进展"}),
        ("agentMessage", {"_pending": True, "text": "生成中"}),
        ("steeringUserMessage", {"status": "accepted", "text": "补充要求"}),
        (
            "userMessage",
            {
                "content": [
                    {
                        "type": "text",
                        "text": "<send_user_message_question_reply>\n[]\n</send_user_message_question_reply>",
                    }
                ],
                "_displayText": "表单回复",
            },
        ),
    ]
    with app.app_context():
        thread = db.session.get(Thread, tid)
        thread.status, thread.active_turn_id = "active", "second"
        unbound = _item(tid, uuid4().hex, 0, None, "agentMessage", text="无原生轮次 ID")
        db.session.add(unbound)
        rejected = [LATER, unbound.id]
        for index, (kind, data) in enumerate(candidates, 4):
            anchor = _item(tid, uuid4().hex, index, "past", kind, **data)
            db.session.add(anchor)
            rejected.append(anchor.id)
        db.session.commit()
    for item in rejected:
        assert _request(api, original, item).status_code in (400, 404, 409)
    assert _sent(peer) == []
    assert _request(api, original, ANSWER).status_code == 202
    with app.app_context():
        assert db.session.get(Thread, tid).active_turn_id == "second"


def test_fork_rejects_unavailable_history_old_nodes_and_offline_nodes(app, api, source):
    peer, original = source
    for field, value in (("native_id", None), ("history_stale", True), ("history_loaded", False)):
        with app.app_context():
            setattr(db.session.get(Thread, original["id"]), field, value)
            db.session.commit()
        assert _request(api, original).status_code in (400, 409)
        with app.app_context():
            setattr(db.session.get(Thread, original["id"]), field, original[field])
            db.session.commit()
    with app.app_context():
        db.session.get(Host, original["host_id"]).capabilities = ["lazyHistory"]
        db.session.commit()
    assert _request(api, original).status_code in (400, 409)
    with app.app_context():
        db.session.get(Host, original["host_id"]).capabilities = ["threadFork", "lazyHistory"]
        db.session.commit()
    app.extensions["broker"].detach(original["host_id"], peer["socket"])
    assert _request(api, original).status_code == 409
    with app.app_context():
        assert Command.query.filter_by(kind="thread.fork").count() == 0


@pytest.mark.parametrize("unknown", [False, True])
def test_fork_failure_or_unknown_result_never_changes_parent_or_retries(app, api, source, unknown):
    peer, original = source
    key = uuid4().hex
    cmd = _request(api, original, client_id=key).get_json()["command"]
    _complete(app, peer, cmd["id"], error="fork unavailable", unknown=unknown)
    assert _result(api, cmd["id"])["status"] == ("unknown" if unknown else "failed")
    assert _request(api, original, client_id=key).get_json()["command"]["id"] == cmd["id"]
    assert len(_sent(peer)) == 1
    with app.app_context():
        assert Thread.query.one().as_dict() == original


def test_fork_result_cannot_relabel_source_as_its_own_child(app, api, source):
    peer, original = source
    cmd = _request(api, original).get_json()["command"]
    _complete(app, peer, cmd["id"], result={"thread": {"id": original["native_id"]}})
    assert _result(api, cmd["id"])["status"] in ("failed", "unknown")
    with app.app_context():
        assert Thread.query.one().as_dict() == original


@pytest.mark.parametrize("same_position", [False, True])
def test_fork_must_align_with_first_question_or_last_reply_in_turn(app, api, source, same_position):
    peer, original = source
    tid = original["id"]
    extra_question, final_reply = "4" * 32, "5" * 32
    with app.app_context():
        extra = _item(tid, extra_question, 4, "first", "user_message", text="补充问题")
        last = _item(tid, final_reply, 5, "first", "agent_message", text="最后的回答")
        if same_position:
            extra.position = 1
            last.position = 2
        else:
            db.session.get(Item, ANSWER).position = 5
            last.position = 6
        db.session.get(Item, LATER).position = 7
        db.session.add_all([extra, last])
        db.session.commit()
    for rejected in (extra_question, ANSWER):
        assert _request(api, original, rejected).status_code == 409
    assert _sent(peer) == []
    assert _request(api, original, USER).status_code == 202
    assert _request(api, original, final_reply).status_code == 202
    assert [cmd["payload"]["boundary"] for cmd in _sent(peer)] == ["before", "after"]


def test_late_fork_result_resolves_unknown_after_reconnect_once(app, api, source):
    peer, original = source
    key = uuid4().hex
    cmd = _request(api, original, client_id=key).get_json()["command"]
    handle_node_message(
        app,
        original["host_id"],
        {"type": "hello", "runtime_id": uuid4().hex, "capabilities": ["threadFork", "lazyHistory"]},
    )
    assert _result(api, cmd["id"])["status"] == "unknown"
    assert _request(api, original, client_id=key).get_json()["command"]["id"] == cmd["id"]
    assert len(_sent(peer)) == 1
    native = {"id": "late-branch", "cwd": original["cwd"], "forkedFromId": original["native_id"]}
    _complete(app, peer, cmd["id"], result={"thread": native})
    _complete(app, peer, cmd["id"], result={"thread": native})
    done = _result(api, cmd["id"])
    assert done["status"] == "completed"
    assert done["result"]["thread"]["native_id"] == "late-branch"
    with app.app_context():
        assert Thread.query.count() == 2
        assert db.session.get(Thread, original["id"]).as_dict() == original
