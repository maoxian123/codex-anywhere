"""A shared snapshot is a separate, read-only view, never an authenticated session."""

import time

import pytest

from codex_anywhere.hub import create_app
from codex_anywhere.hub.models import ConversationShare, Host, Item, Thread, db

THREAD = "a" * 32
API = f"/api/threads/{THREAD}/share"
PUBLIC = "/api/public/share"
MESSAGES = [
    {"role": "user", "text": "公开问题"},
    {"role": "assistant", "text": "明确的最终回答"},
    {"role": "user", "text": "下一条问题"},
    {"role": "assistant", "text": "普通回答"},
]


def _item(position, kind, **data):
    return Item(
        thread_id=THREAD,
        native_id=f"private-{position}",
        position=position,
        type=kind,
        data={"type": kind, **data},
    )


@pytest.fixture
def preview(app, api):
    with app.app_context():
        host = Host(name="private-node", platform="test", token_hash="private-token")
        db.session.add(host)
        db.session.flush()
        db.session.add(Thread(id=THREAD, host_id=host.id, cwd="/private", title="private-title"))
        db.session.flush()
        db.session.add_all(
            [
                _item(
                    1,
                    "userMessage",
                    _displayText="公开问题",
                    text="private-quoted-input",
                    _references=[{"text": "private-reference"}],
                    _assets=[{"url": "/private-asset"}],
                ),
                _item(2, "commandExecution", text="private-command"),
                _item(3, "reasoning", text="private-reasoning"),
                _item(4, "agentMessage", phase="commentary", text="private-commentary"),
                _item(5, "agentMessage", phase="final_answer", text="明确的最终回答"),
                _item(6, "agentMessage", _pending=True, text="private-draft"),
                _item(
                    7,
                    "userMessage",
                    content=[
                        {
                            "type": "text",
                            "text": "<send_user_message_question_reply>\n"
                            '[{"questionItemId":"id","question":"密码？","answer":"private"}]'
                            "\n</send_user_message_question_reply>",
                        }
                    ],
                    _displayText="private-question-reply",
                ),
                _item(8, "steeringUserMessage", status="rejected", text="private-rejected"),
                _item(
                    9,
                    "userMessage",
                    content=[
                        {"type": "text", "text": "下一条问题"},
                        {"type": "image", "url": "https://private.example/picture"},
                        {"type": "unknown", "text": "private-unknown"},
                    ],
                ),
                _item(10, "agentMessage", text="普通回答"),
            ]
        )
        db.session.commit()
    result = api("GET", API).get_json()
    assert result["share"] is None and result["partial"] is False
    assert result["messages"] == MESSAGES
    return {
        "revision": result["revision"],
        "title": "公开标题",
        "selected": [0, 3],
        "days": 7,
        "previous": None,
    }


def _publish(api, body):
    response = api("POST", API, json=body)
    assert response.status_code == 201, response.get_json()
    share = response.get_json()["share"]
    assert share["count"] == len(body["selected"])
    assert share["expires_at"] - share["created_at"] == pytest.approx(body["days"] * 86400)
    assert api("GET", API).get_json()["share"] == share
    return share


def _read(client, token):
    return client.get(PUBLIC, headers={"X-Share-Token": token})


def test_share_does_not_grant_workspace_access(app, api, logged_in, preview):
    guest = app.test_client()
    for method in ("POST", "DELETE"):
        assert logged_in.open(API, method=method, json=preview).status_code == 403
    share = _publish(api, preview)
    token = share["token"]
    headers = {"X-Share-Token": token}
    for path in (API, f"/api/threads/{THREAD}", "/api/hosts"):
        assert guest.get(path, headers=headers).status_code == 401
    assert guest.post(API, json=preview, headers=headers).status_code == 401
    assert guest.delete(API, json={"token": token}, headers=headers).status_code == 401
    assert guest.post(PUBLIC, headers=headers, json=preview).status_code in (401, 405)
    assert logged_in.get(PUBLIC).status_code == 404
    assert guest.get(PUBLIC, query_string={"token": token}).status_code == 404
    for invalid in ("", "bad", token + "a", token[:-1] + ("a" if token[-1] != "a" else "b")):
        assert _read(guest, invalid).status_code == 404

    response = _read(guest, token)
    assert response.status_code == 200 and "Set-Cookie" not in response.headers
    assert response.cache_control.no_store
    assert response.get_json() == {
        "title": "公开标题",
        "messages": [MESSAGES[0], MESSAGES[3]],
        "created_at": share["created_at"],
        "expires_at": share["expires_at"],
    }
    assert guest.get("/api/threads").status_code == 401


def test_only_valid_preview_selections_can_be_shared(api, preview):
    for selection in (None, [], [True], [0.0], ["1"], [-1], [4], [1, 0], [1, 1]):
        assert api("POST", API, json={**preview, "selected": selection}).status_code == 400
    for days in (0, True, 2, 365):
        assert api("POST", API, json={**preview, "days": days}).status_code == 400
    assert api("POST", API, json={**preview, "title": "x" * 121}).status_code == 400
    assert api("GET", API).get_json()["share"] is None


def test_preview_is_bounded_and_drops_injected_context(app, api, preview, monkeypatch):
    from codex_anywhere.hub import sharing
    from codex_anywhere.hub.references import quote_references

    text = quote_references("正文", [{"title": "private", "excerpt": "sensitive"}])
    with app.app_context():
        db.session.add(_item(11, "userMessage", content=[{"type": "text", "text": text}]))
        db.session.add(_item(12, "steeringUserMessage", status="accepted", text="更正"))
        db.session.add(_item(13, "agentMessage", text="a" * 100))
        db.session.commit()
    monkeypatch.setattr(sharing, "MAX_BYTES", 20)
    monkeypatch.setattr(sharing, "MAX_MESSAGES", 2)
    result = api("GET", API).get_json()
    assert result["partial"] is True
    assert result["messages"] == [
        {"role": "user", "text": "正文"},
        {"role": "user", "text": "更正"},
    ]


def test_snapshot_is_immutable_and_stale_preview_cannot_publish_new_messages(app, api, preview):
    share = _publish(api, preview)
    with app.app_context():
        Item.query.filter_by(position=1).one().data = {"text": "private-edit"}
        db.session.add(_item(11, "userMessage", text="private-follow-up"))
        db.session.commit()
    stale = {**preview, "previous": share["token"]}
    assert api("POST", API, json=stale).status_code == 409
    result = _read(app.test_client(), share["token"]).get_json()
    assert result["messages"] == [MESSAGES[0], MESSAGES[3]]


def test_rotation_and_revocation_reject_stale_tabs(app, api, preview):
    guest = app.test_client()
    old = _publish(api, {**preview, "days": 1})["token"]
    assert api("POST", API, json=preview).status_code == 409
    replacement = {**preview, "previous": old, "days": 30, "selected": [1]}
    new = _publish(api, replacement)["token"]
    assert new != old and _read(guest, old).status_code == 404
    assert api("POST", API, json=replacement).status_code == 409
    assert api("DELETE", API, json={"token": old}).status_code == 409
    assert _read(guest, new).get_json()["messages"] == [MESSAGES[1]]
    assert api("DELETE", API, json={"token": new}).status_code == 204
    assert _read(guest, new).status_code == 404
    assert api("GET", API).get_json()["share"] is None


def test_expiry_and_thread_deletion_invalidate_links(app, api, preview):
    guest = app.test_client()
    token = _publish(api, preview)["token"]
    with app.app_context():
        ConversationShare.query.one().expires_at = time.time() - 10
        db.session.commit()
    assert _read(guest, token).status_code == 404
    assert api("GET", API).get_json()["share"] is None
    new = _publish(api, preview)["token"]
    with app.app_context():
        Item.query.filter_by(thread_id=THREAD).delete()
        Thread.query.filter_by(id=THREAD).delete()
        db.session.commit()
        assert ConversationShare.query.count() == 0
    assert _read(guest, new).status_code == 404


def test_public_shell_uses_its_own_entry_and_restrictive_headers(tmp_path, monkeypatch):
    monkeypatch.setenv("WEB_DIST", str(tmp_path))
    (tmp_path / "share.html").write_text("standalone", encoding="utf-8")
    (tmp_path / "index.html").write_text("private workspace", encoding="utf-8")
    app = create_app(
        {
            "SECRET_KEY": "test-key",
            "ADMIN_PASSWORD": "test-password",
            "ASSET_DIR": str(tmp_path / "assets"),
            "SQLALCHEMY_DATABASE_URI": "sqlite://",
        }
    )
    guest = app.test_client()
    response = guest.get("/share")
    assert response.data == b"standalone"
    assert response.cache_control.no_store and "Set-Cookie" not in response.headers
    assert response.headers["Referrer-Policy"] == "no-referrer"
    assert "noindex" in response.headers["X-Robots-Tag"]
    policy = response.headers["Content-Security-Policy"]
    assert "default-src 'none'" in policy and "frame-ancestors 'none'" in policy
    assert "unsafe-inline" not in policy
    assert b"private workspace" not in guest.get("/share/not-a-link").data
