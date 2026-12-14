"""Read-only text snapshots. No node calls, native payloads or live subscriptions."""

from __future__ import annotations

import hashlib
import hmac
import json
import re
import time

from flask import abort, current_app, jsonify, request, send_from_directory

from .async_questions import REPLY_OPEN
from .models import ConversationShare, Item, db
from .references import REFERENCE_NOTICE

USER_TYPES = ("userMessage", "user_message", "steeringUserMessage")
REPLY_TYPES = ("agentMessage", "agent_message")
MAX_MESSAGES = 300
MAX_BYTES = 1024 * 1024
TOKEN = re.compile(r"[0-9a-f]{32}\.[0-9a-f]{64}")


def _token(share_id):
    secret = current_app.secret_key
    if isinstance(secret, str):
        secret = secret.encode()
    signature = hmac.new(secret, b"conversation-share:v1:" + share_id.encode(), "sha256")
    return f"{share_id}.{signature.hexdigest()}"


def _share_id(token):
    if not isinstance(token, str) or not TOKEN.fullmatch(token):
        return None
    share_id = token[:32]
    return share_id if hmac.compare_digest(token, _token(share_id)) else None


def _message(kind, data):
    if not isinstance(data, dict) or data.get("_pending"):
        return None
    if kind == "steeringUserMessage" and data.get("status") != "accepted":
        return None
    if data.get("status") in ("inProgress", "in_progress", "running", "started", "failed"):
        return None
    if kind in REPLY_TYPES and data.get("phase") not in (None, "final_answer", "finalAnswer"):
        return None

    parts = data.get("content") or data.get("input")
    texts = [
        part["text"]
        for part in (parts if isinstance(parts, list) else [])
        if isinstance(part, dict)
        and part.get("type") == "text"
        and isinstance(part.get("text"), str)
    ]
    text = data.get("_displayText", data.get("text", "\n\n".join(texts)))
    if not isinstance(text, str) or not text.strip():
        return None
    if kind in USER_TYPES:
        # The hub also stores a human-readable form of question replies. Check
        # the underlying envelope even when the display text has been replaced.
        if any(
            isinstance(value, str) and REPLY_OPEN in value
            for value in (text, data.get("text"), *texts)
        ):
            return None
        # Imported history may lack _displayText, leaving injected references.
        text = text.partition("\n\n" + REFERENCE_NOTICE)[0]
        if not text.strip() or text.lstrip().startswith(
            ("<environment_context>", "# AGENTS.md instructions for ")
        ):
            return None
        return {"role": "user", "text": text}
    return {"role": "assistant", "text": text}


def _preview(thread):
    rows = (
        db.session.query(Item.type, Item.data)
        .filter(Item.thread_id == thread.id, Item.type.in_(USER_TYPES + REPLY_TYPES))
        .order_by(Item.position.desc(), Item.id.desc())
        .limit(1001)
        .yield_per(8)
    )
    partial = bool(
        not thread.history_loaded
        or thread.history_stale
        or thread.history_cursor
        or (thread.imported and not thread.history_complete)
    )
    messages = []
    remaining = MAX_BYTES
    for index, (kind, data) in enumerate(rows):
        if index == 1000 or len(messages) == MAX_MESSAGES:
            partial = True
            break
        message = _message(kind, data)
        if not message:
            continue
        size = len(message["text"].encode())
        if size > remaining:
            partial = True
            continue
        messages.append(message)
        remaining -= size
    messages.reverse()
    revision = hashlib.sha256(
        json.dumps([thread.id, messages], ensure_ascii=False).encode()
    ).hexdigest()
    return dict(messages=messages, revision=revision, partial=partial)


def _metadata(share):
    return dict(
        title=share.title,
        created_at=share.created_at,
        expires_at=share.expires_at,
    )


def _management(share):
    return dict(**_metadata(share), token=_token(share.id), count=len(share.messages))


def _remove(thread_id, token):
    share_id = _share_id(token)
    if not share_id or not ConversationShare.query.filter_by(
        thread_id=thread_id, id=share_id
    ).delete(synchronize_session=False):
        abort(409, "分享链接已变更，请刷新预览")


def register_sharing(app, web_dist, get_thread, read_json):
    @app.get("/share")
    @app.get("/share/")
    @app.get("/share.html")
    def share_page():
        return send_from_directory(web_dist, "share.html", conditional=False)

    @app.get("/api/public/share")
    def public_share():
        share_id = _share_id(request.headers.get("X-Share-Token"))
        share = db.session.get(ConversationShare, share_id) if share_id else None
        if not share or share.expires_at <= time.time():
            abort(404, "分享链接无效或已过期")
        return jsonify(**_metadata(share), messages=share.messages)

    @app.get("/api/threads/<thread_id>/share")
    def share_preview(thread_id):
        thread = get_thread(thread_id)
        share = ConversationShare.query.filter_by(thread_id=thread_id).first()
        active = _management(share) if share and share.expires_at > time.time() else None
        return jsonify(share=active, **_preview(thread))

    @app.post("/api/threads/<thread_id>/share")
    def publish_share(thread_id):
        body = read_json()
        thread = get_thread(thread_id)
        title = body.get("title")
        days = body.get("days")
        if not isinstance(title, str) or not 1 <= len(title.strip()) <= 120:
            raise ValueError("请输入 1 到 120 字的分享标题")
        if type(days) is not int or days not in (1, 7, 30):
            raise ValueError("请选择 1、7 或 30 天有效期")
        preview = _preview(thread)
        if body.get("revision") != preview["revision"]:
            abort(409, "对话内容已变化，请刷新预览并重新选择")
        messages = preview["messages"]
        selected = body.get("selected")
        if (
            not isinstance(selected, list)
            or not 1 <= len(selected) <= len(messages)
            or any(type(i) is not int or not 0 <= i < len(messages) for i in selected)
            or selected != sorted(set(selected))
        ):
            raise ValueError("请选择要分享的消息")
        now = time.time()
        # A stale tab must never invalidate a newer link. Replacing the old row
        # and inserting the unique new row happen in one database transaction.
        if body.get("previous") is not None:
            _remove(thread_id, body["previous"])
        else:
            ConversationShare.query.filter(ConversationShare.expires_at <= now).delete(
                synchronize_session=False
            )
            if ConversationShare.query.filter_by(thread_id=thread_id).first():
                abort(409, "已经存在分享链接，请刷新预览")
        share = ConversationShare(
            thread_id=thread_id,
            title=title.strip(),
            messages=[messages[i] for i in selected],
            created_at=now,
            expires_at=now + days * 86400,
        )
        db.session.add(share)
        db.session.flush()
        result = _management(share)
        db.session.commit()
        return jsonify(share=result), 201

    @app.delete("/api/threads/<thread_id>/share")
    def revoke_share(thread_id):
        _remove(thread_id, read_json().get("token"))
        db.session.commit()
        return "", 204
