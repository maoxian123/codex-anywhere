"""Fork a specific native turn without writing to the source conversation."""

from __future__ import annotations

import time

from flask import abort

from .execution import project_effective_settings
from .models import Command, Item, Thread, db
from .presentation import REPLY_TYPES, conversation_message
from .projects import ensure_project
from .sync import native_version


def _boundary(source, item):
    if not item.turn_id or item.type == "steeringUserMessage":
        abort(409, "这条消息没有可用的原生分支位置")
    if item.turn_id == source.active_turn_id or (
        source.status in {"active", "waiting"} and not source.active_turn_id
    ):
        abort(409, "该轮对话仍在进行，请在结束后创建分支")
    message = conversation_message(item.type, item.data)
    if not message:
        abort(409, "请从用户问题或已完成的 Codex 回复创建分支")

    # Native forks have turn boundaries, not arbitrary item offsets. Even on
    # a partial browser page, never silently include a later answer in this turn.
    user = message["role"] == "user"
    kinds = ("userMessage", "user_message") if user else REPLY_TYPES
    others = Item.query.filter(
        Item.thread_id == source.id,
        Item.turn_id == item.turn_id,
        Item.type.in_(kinds),
        Item.id != item.id,
        Item.position <= item.position if user else Item.position >= item.position,
    )
    for other in others:
        if other.position == item.position and (other.id < item.id) != user:
            continue
        if conversation_message(other.type, other.data):
            abort(409, "只能选择本轮的第一个问题或最后一条回复")
    return "before" if user else "after"


def fork_payload(source, item_id):
    if (
        not source.native_id
        or not source.history_loaded
        or source.history_stale
        or source.status in {"importing", "starting"}
    ):
        abort(409, "请先同步会话历史，再创建分支")
    item = Item.query.filter_by(id=item_id, thread_id=source.id).first()
    if not item:
        abort(404, "在当前会话中找不到这条消息")
    return {
        "native_thread_id": source.native_id,
        "turn_id": item.turn_id,
        "boundary": _boundary(source, item),
        "cwd": source.cwd,
        "title": ("分支 · " + (source.display_title or source.title))[:240],
        "execution_settings": source.execution_settings or {},
        "settings_revision": 0,
        "_source_thread_id": source.id,
        "_source_item_id": item.id,
    }


def fork_origin(thread):
    row = (
        db.session.query(Command.payload)
        .filter_by(thread_id=thread.id, kind="thread.fork", status="completed")
        .first()
    )
    if not row:
        return None
    source = db.session.get(Thread, row.payload["_source_thread_id"])
    if not source or source.host_id != thread.host_id:
        return None
    return dict(
        thread_id=source.id,
        item_id=row.payload["_source_item_id"],
        title=source.display_title or source.title,
    )


def project_fork(host, command):
    """Attach the durable command to the child only once its native ID is known."""
    payload = command.payload
    result = command.result if isinstance(command.result, dict) else {}
    native = result.get("thread")
    source = db.session.get(Thread, payload["_source_thread_id"])
    new_id = native.get("id") if isinstance(native, dict) else None
    if (
        not source
        or source.host_id != host.id
        or source.native_id != payload["native_thread_id"]
        or not isinstance(new_id, str)
        or not new_id.strip()
        or len(new_id) > 200
        or "\x00" in new_id
        or new_id == source.native_id
        or native.get("forkedFromId") not in (None, source.native_id)
    ):
        command.status = "unknown"
        command.error = "未能确认新分支的原生会话 ID，请先检查会话列表"
        return
    child = Thread.query.filter_by(host_id=host.id, native_id=new_id).first()
    if child is None:
        child = Thread(
            host_id=host.id,
            project_id=source.project_id or ensure_project(host, payload["cwd"]).id,
            native_id=new_id,
            cwd=payload["cwd"],
            title=payload["title"],
            imported=True,
            history_loaded=False,
            native_updated_at=native_version(native.get("updatedAt")),
            created_at=native_version(native.get("createdAt")) or time.time(),
            status="idle",
        )
        db.session.add(child)
        db.session.flush()
    elif not child.imported or (
        not native.get("forkedFromId") and (child.history_loaded or child.cwd != payload["cwd"])
    ):
        command.status = "unknown"
        command.error = "节点返回了已存在的会话，请检查分支是否创建成功"
        return

    # Catalog metadata can arrive before the RPC result. Do not reset a
    # discovered child's history, live state or subsequent user preferences.
    if child.status == "idle" and not child.settings_revision and not child.history_loaded:
        child.title = payload["title"]
        child.execution_settings = payload["execution_settings"]
        project_effective_settings(child, result.get("effective_settings"), 0)
    command.thread_id = child.id
    projected = {**result, "native_thread": native, "thread": child.as_dict()}
    projected.pop("draft", None)
    if payload["boundary"] == "before":
        item = db.session.get(Item, payload["_source_item_id"])
        if item and item.thread_id == source.id and item.turn_id == payload["turn_id"]:
            message = conversation_message(item.type, item.data)
            if message and message["role"] == "user":
                projected["draft"] = message["text"]
    command.result = projected
