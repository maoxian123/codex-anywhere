"""Node pairing, reconnecting transport, and safe command dispatch."""

from __future__ import annotations

import asyncio
import contextlib
import inspect
import json
import logging
import math
import platform
import random
import re
import time
from pathlib import Path

import httpx
from websockets.asyncio.client import connect
from websockets.exceptions import ConnectionClosed, WebSocketException

from .assets import AssetBridge, _base64_image
from .capabilities import (
    RuntimeCapabilities,
    effective_settings,
    requested_settings,
    thread_overrides,
    turn_overrides,
)
from .config import (
    load_config,
    node_lock,
    resolve_path,
    save_config,
    validate_server,
    websocket_url,
)
from .desktop_projects import DesktopProjects
from .directories import list_directories, open_project
from .history import import_thread, list_threads, load_history_page
from .ownership import WriterOwnership
from .runtime import CodexRuntime, RpcError, RuntimeGone
from .store import NodeStore
from .sync import CatalogSynchronizer, negotiated_settings

log = logging.getLogger(__name__)
VERSION = "0.1.0"
OUTBOX_RETRY_SECONDS = 5.0
OUTBOX_WINDOW = 100
STABLE_CONNECTION_SECONDS = 30.0
COMPLETION_IDLE_SECONDS = 120.0
THREAD_RELEASE_TIMEOUT = 8.0


def _supports_thread_fork(runtime: CodexRuntime) -> bool:
    # Older app-servers may silently ignore an unknown boundary and copy later
    # turns. Only advertise versions verified to support BOTH cutoff fields.
    version = getattr(runtime, "version", None)
    agent = version.get("userAgent") if isinstance(version, dict) else None
    if not isinstance(agent, str):
        return False
    match = re.match(r"codex_anywhere/(\d{1,5})\.(\d{1,5})\.(\d{1,5})(?:\s|$)", agent)
    return bool(match and tuple(map(int, match.groups())) >= (0, 177, 3))


def pair_node(
    server: str,
    name: str,
    state_dir: str | Path,
    code: str,
    allow_insecure: bool = False,
) -> dict:
    server = validate_server(server, allow_insecure)
    directory = Path(state_dir).expanduser().resolve()
    if (directory / "node.json").exists():
        raise ValueError("This state directory is already paired; use a new state directory")
    if not code.strip() or not name.strip():
        raise ValueError("Node name and pairing code are required")
    with httpx.Client(timeout=30, follow_redirects=False, trust_env=False) as client:
        response = client.post(
            server + "/api/hosts/pair",
            json={
                "code": code.strip(),
                "name": name.strip(),
                "platform": platform.system().lower(),
                "version": VERSION,
            },
        )
        if response.is_error:
            try:
                error = response.json().get("error", "Pairing failed")
            except (ValueError, AttributeError):
                error = "Pairing failed"
            raise ValueError(f"{error} (HTTP {response.status_code})")
        result = response.json()
    if not isinstance(result.get("token"), str) or not result.get("host", {}).get("id"):
        raise ValueError("Server returned an invalid pairing response")
    save_config(
        directory,
        {
            "server": server,
            "token": result["token"],
            "host_id": result["host"]["id"],
            "name": name.strip(),
        },
    )
    return result["host"]


class NodeService:
    def __init__(
        self,
        config: dict,
        state_dir: Path,
        codex_bin: str = "codex",
        allow_insecure: bool = False,
    ):
        self.config = {key: value for key, value in config.items() if key != "roots"}
        self.server = validate_server(config["server"], allow_insecure)
        self.codex_bin = codex_bin
        self.store = NodeStore(state_dir / "node.sqlite3")
        self.store.recover_uncertain()
        self.desktop_projects = DesktopProjects(self.store)
        self.runtime: CodexRuntime | None = None
        self.ws = None
        self.send_lock = asyncio.Lock()
        self.event_wake = asyncio.Event()
        self.asset_wake = asyncio.Event()
        self.command_locks: dict[str, asyncio.Lock] = {}
        self.command_tasks: set[asyncio.Task] = set()
        self.stopping = False
        self.last_pong = 0.0
        self.capabilities = RuntimeCapabilities()
        self.execution_epoch: str | None = None
        self.thread_execution: dict[str, dict] = {}
        self.service_tier_events: dict[str, int] = {}
        self.ownership = WriterOwnership()
        self.writer_request_versions: dict[tuple[str, str], tuple[float, bool]] = {}
        self.completion_idle_since: dict[str, float] = {}
        self.latest_turns: dict[str, str] = {}
        self.active_turns: dict[str, str] = {}
        self.completed_turns: dict[str, dict[str, float]] = {}
        self.pending_thread_commands: dict[str, int] = {}
        self.release_errors: dict[str, str] = {}
        self.thread_closed: dict[str, asyncio.Event] = {}
        self.unstarted_threads: set[str] = set()
        self.hub_clock: tuple[float, float] | None = None

    async def _send(self, message: dict) -> bool:
        async with self.send_lock:
            if self.ws is None:
                return False
            try:
                await self.ws.send(json.dumps(message, ensure_ascii=False))
                return True
            except (ConnectionClosed, OSError):
                return False

    async def _native_event(self, method: str, params: dict, rpc_id) -> None:
        assert self.runtime
        thread_id = params.get("threadId")
        thread = params.get("thread")
        if not thread_id and isinstance(thread, dict):
            thread_id = thread.get("id")
        if isinstance(thread_id, str):
            if method == "thread/settings/updated":
                native = params.get("threadSettings")
                if isinstance(native, dict) and "serviceTier" in native:
                    tier = native["serviceTier"]
                    if tier is None or isinstance(tier, str):
                        known = self.thread_execution.setdefault(thread_id, {})
                        known["settings"] = dict(known.get("settings", {}), service_tier=tier)
                        self.service_tier_events[thread_id] = (
                            self.service_tier_events.get(thread_id, 0) + 1
                        )
            turn = params.get("turn", {})
            turn_id = turn.get("id") if isinstance(turn, dict) else None
            if method == "turn/started" and isinstance(turn_id, str):
                if turn_id not in self.completed_turns.get(thread_id, set()):
                    self.active_turns[thread_id] = turn_id
                    self.latest_turns[thread_id] = turn_id
                    self.completion_idle_since.pop(thread_id, None)
                    self.unstarted_threads.discard(thread_id)
            elif method == "turn/completed" and isinstance(turn_id, str):
                self._confirm_turn_end(thread_id, turn_id)
            status = params.get("status", {})
            not_loaded = status == "notLoaded" or (
                isinstance(status, dict) and status.get("type") == "notLoaded"
            )
            if method == "thread/closed" or (method == "thread/status/changed" and not_loaded):
                self.runtime.loaded_threads.discard(thread_id)
                self.thread_execution.pop(thread_id, None)
                self.service_tier_events.pop(thread_id, None)
                self.active_turns.pop(thread_id, None)
                self.completion_idle_since.pop(thread_id, None)
                self.latest_turns.pop(thread_id, None)
                self.release_errors.pop(thread_id, None)
                self.unstarted_threads.discard(thread_id)
                self.thread_closed.setdefault(thread_id, asyncio.Event()).set()
        self.store.record_event(
            self.runtime.runtime_id,
            method,
            params,
            rpc_id,
            asset_job=method in {"item/completed", "anywhere/import_item", "anywhere/history_item"},
        )
        self.event_wake.set()
        if method in {"item/completed", "anywhere/import_item", "anywhere/history_item"}:
            self.asset_wake.set()
        if method in {
            "config/updated",
            "config/changed",
            "account/updated",
            "account/login/completed",
        }:
            self.capabilities.invalidate()

    def _confirm_turn_end(self, thread_id: str, turn_id: str) -> None:
        completed = self.completed_turns.setdefault(thread_id, {})
        completed.setdefault(turn_id, time.monotonic())
        active = self.active_turns.get(thread_id)
        latest = self.latest_turns.get(thread_id)
        if len(completed) > 100:
            oldest = next(key for key in completed if key not in {latest, turn_id})
            completed.pop(oldest)
        # While a new start RPC is unresolved, a notification alone cannot tell
        # us whether this is that turn or an older replay. Its result/started
        # event must first identify the active turn. Keep the original end time.
        if active and active != turn_id:
            return
        if (
            not active
            and latest is not None
            and (latest != turn_id or thread_id in self.completion_idle_since)
        ):
            return
        self.latest_turns[thread_id] = turn_id
        self.active_turns.pop(thread_id, None)
        self.unstarted_threads.discard(thread_id)
        self.completion_idle_since[thread_id] = completed[turn_id]

    def _sync_hub_clock(self, welcome: dict) -> None:
        server_time = welcome.get("server_time")
        self.hub_clock = (
            (float(server_time), time.monotonic())
            if type(server_time) in {int, float} and math.isfinite(server_time)
            else None
        )

    def _hub_now(self) -> float:
        if self.hub_clock is None:
            return time.time()
        server_time, received_at = self.hub_clock
        return server_time + time.monotonic() - received_at

    def _validate_writer_request(
        self, thread_id: str, payload: dict, *, release: bool = False
    ) -> None:
        client_id, issued_at = payload.get("client_id"), payload.get("issued_at")
        if not isinstance(client_id, str) or not client_id or len(client_id) > 200:
            raise ValueError("A bounded client_id is required")
        if type(issued_at) not in {int, float} or not math.isfinite(issued_at):
            raise ValueError("A finite issued_at is required")
        expires_at = payload.get("expires_at", 0)
        if type(expires_at) not in {int, float} or not math.isfinite(expires_at):
            raise ValueError("A finite expires_at is required")
        remaining = expires_at - self._hub_now()
        if remaining <= 0:
            raise ValueError("Writer request has expired; reopen the conversation and try again")
        key = (thread_id, client_id)
        version = (issued_at, release)
        previous = self.writer_request_versions.get(key, (-math.inf, False))
        if version < previous:
            raise ValueError("Writer request is stale; reopen the conversation and try again")
        self.writer_request_versions[key] = version

    def _require_takeover_request(self, thread_id: str, payload: dict) -> None:
        # Legacy direct callers have no browser client. The hub always supplies
        # its bounded request, which must remain valid before each acquisition or
        # external-process action, rather than being applied after side effects.
        if "client_id" in payload:
            self._validate_writer_request(thread_id, payload)

    def _thread_busy(self, thread_id: str) -> bool:
        if thread_id in self.active_turns or self.pending_thread_commands.get(thread_id, 0):
            return True
        runtime = self.runtime
        return bool(
            runtime
            and any(
                message.get("params", {}).get("threadId") == thread_id
                for message in getattr(runtime, "server_requests", {}).values()
            )
        )

    def _release_due(self, thread_id: str, now: float) -> bool:
        completed_at = self.completion_idle_since.get(thread_id)
        return completed_at is not None and now - completed_at >= COMPLETION_IDLE_SECONDS

    async def _publish_ownership(self, thread_id: str, **extra) -> dict:
        runtime = self.runtime
        managed = bool(runtime and thread_id in runtime.loaded_threads)
        ownership = await asyncio.to_thread(self.ownership.inspect, thread_id, managed=managed)
        ownership.update(extra)
        if runtime:
            self.store.record_event(
                runtime.runtime_id,
                "anywhere/ownership",
                {"threadId": thread_id, "ownership": ownership},
            )
            self.event_wake.set()
        return ownership

    async def _release_thread(self, thread_id: str, *, explicit: bool = False) -> dict:
        runtime = self.runtime
        if self._thread_busy(thread_id):
            return {"released": False, "deferred": True}
        if not runtime or thread_id not in runtime.loaded_threads:
            return {"released": True}
        if thread_id in self.unstarted_threads:
            return {
                "released": False,
                "deferred": True,
                "reason": "Codex has not persisted this empty conversation; release follows its first turn",
            }
        if thread_id in self.release_errors and not explicit:
            return {"released": False, "error": self.release_errors[thread_id]}
        closed = self.thread_closed.setdefault(thread_id, asyncio.Event())
        closed.clear()
        try:
            async with asyncio.timeout(THREAD_RELEASE_TIMEOUT):
                await runtime.request("thread/unsubscribe", {"threadId": thread_id})
                await closed.wait()
        except (RpcError, RuntimeGone, TimeoutError) as exc:
            error = (
                "Codex did not confirm thread release; upgrade Codex if thread/unsubscribe "
                "or thread/closed is unsupported"
                if isinstance(exc, (TimeoutError, RuntimeGone))
                else str(exc)
            )
            self.release_errors[thread_id] = error
            await self._publish_ownership(thread_id, release_error=error)
            return {"released": False, "error": error}
        self.release_errors.pop(thread_id, None)
        await self._publish_ownership(thread_id)
        return {"released": True}

    async def _sweep_threads_once(self) -> None:
        runtime = self.runtime
        if not runtime:
            return
        for thread_id in list(runtime.loaded_threads):
            lock = self.command_locks.setdefault(thread_id, asyncio.Lock())
            if lock.locked():
                continue
            async with lock:
                if self.runtime is runtime and self._release_due(thread_id, time.monotonic()):
                    await self._release_thread(thread_id)

    async def _sweep_threads(self) -> None:
        while True:
            await asyncio.sleep(5)
            try:
                await self._sweep_threads_once()
            except Exception:
                log.exception("Unable to release an idle Codex thread")

    async def _runtime_exit(self, epoch: str, returncode: int | None) -> None:
        self.store.record_event(epoch, "anywhere/runtime_stopped", {"returncode": returncode})
        self.store.recover_uncertain()
        self.event_wake.set()
        self.active_turns.clear()
        self.completion_idle_since.clear()
        self.latest_turns.clear()
        self.completed_turns.clear()
        self.thread_execution.clear()
        self.service_tier_events.clear()
        self.release_errors.clear()
        self.unstarted_threads.clear()

    async def _start_runtime(self) -> None:
        runtime = CodexRuntime(
            [
                self.codex_bin,
                "-c",
                "thread_unload_delay_secs=0",
                "app-server",
                "--listen",
                "stdio://",
            ],
            self._native_event,
            self._runtime_exit,
        )
        self.runtime = runtime
        try:
            await runtime.start()
        except BaseException:
            await runtime.close()
            runtime.stopped.set()
            raise
        self.store.record_event(
            runtime.runtime_id,
            "anywhere/runtime_info",
            {
                "clientVersion": VERSION,
                "userAgent": runtime.version.get("userAgent"),
            },
        )
        self.event_wake.set()

    async def _supervise(self) -> None:
        while not self.stopping:
            assert self.runtime
            await self.runtime.stopped.wait()
            if self.stopping:
                return
            await asyncio.sleep(2)
            try:
                await self._start_runtime()
            except Exception:
                log.exception("Unable to restart Codex; retrying")
                await asyncio.sleep(8)
                continue
            # A new connection advertises the new process epoch before new commands.
            if self.ws is not None:
                await self.ws.close(code=1012, reason="Codex runtime restarted")

    async def _outbox(self) -> None:
        # This state belongs to one connection. A reconnect starts with an
        # empty window and replays every unacknowledged durable event.
        in_flight: dict[str, float] = {}
        loop = asyncio.get_running_loop()
        while True:
            self.event_wake.clear()
            pending = self.store.pending_events(limit=OUTBOX_WINDOW)
            pending_ids = {event["event_id"] for event in pending}
            in_flight = {key: sent_at for key, sent_at in in_flight.items() if key in pending_ids}
            sent = 0
            for event in pending:
                event_id = event["event_id"]
                last_sent = in_flight.get(event_id)
                if last_sent is not None and loop.time() - last_sent < OUTBOX_RETRY_SECONDS:
                    continue
                if not await self._send(event):
                    return
                in_flight[event_id] = loop.time()
                sent += 1
                if sent % 16 == 0:
                    # ws.send may complete without yielding. Let the reader
                    # persist ACKs and accept control commands between batches.
                    await asyncio.sleep(0)
            timeout = (
                max(0.001, min(in_flight.values()) + OUTBOX_RETRY_SECONDS - loop.time())
                if in_flight
                else OUTBOX_RETRY_SECONDS
            )
            try:
                await asyncio.wait_for(self.event_wake.wait(), timeout)
            except TimeoutError:
                pass

    async def _heartbeat(self) -> None:
        while True:
            await asyncio.sleep(15)
            now = asyncio.get_running_loop().time()
            if now - self.last_pong > 50:
                if self.ws:
                    await self.ws.close(code=1011, reason="Hub heartbeat timed out")
                return
            if not await self._send({"type": "ping"}):
                return

    async def _connect_once(self) -> None:
        headers = {"Authorization": "Bearer " + self.config["token"]}
        options = {"proxy": None} if "proxy" in inspect.signature(connect).parameters else {}
        async with connect(
            websocket_url(self.server),
            additional_headers=headers,
            open_timeout=20,
            ping_interval=20,
            ping_timeout=20,
            max_size=32 * 1024 * 1024,
            **options,
        ) as ws:
            assert self.runtime
            await ws.send(
                json.dumps(
                    {
                        "type": "hello",
                        "runtime_id": self.runtime.runtime_id,
                        "version": VERSION,
                        "platform": platform.system().lower(),
                        "capabilities": [
                            "catalogSync",
                            "lazyHistory",
                            "runtimeSettings",
                            "projectInventory",
                            "threadOwnership",
                            "completionIdleRelease",
                            "serviceTierWrite",
                            "desktopProjects",
                            *(["threadFork"] if _supports_thread_fork(self.runtime) else []),
                        ],
                    }
                )
            )
            welcome = json.loads(await asyncio.wait_for(ws.recv(), 30))
            if welcome.get("type") != "welcome" or welcome.get("protocol") != 1:
                raise ValueError("Hub did not accept the node protocol")
            if welcome.get("host_id") != self.config["host_id"]:
                raise ValueError("Hub returned a different host identity")
            self._sync_hub_clock(welcome)
            self.ws = ws
            self.last_pong = asyncio.get_running_loop().time()
            log.info("Connected to hub as %s", self.config.get("name", "node"))
            background = [
                asyncio.create_task(self._outbox()),
                asyncio.create_task(self._heartbeat()),
            ]
            settings = negotiated_settings(welcome)
            if settings is not None:
                runtime = self.runtime
                synchronizer = CatalogSynchronizer(
                    runtime,
                    self.store,
                    self.event_wake.set,
                    settings,
                    is_current=lambda: self.ws is ws and self.runtime is runtime,
                    foreground_busy=lambda: any(not task.done() for task in self.command_tasks),
                )
                background.append(
                    asyncio.create_task(synchronizer.run(), name="codex-catalog-sync")
                )
            try:
                # Resend journaled responses after a disconnect. Hub handles these idempotently.
                for response in self.store.completed():
                    await self._send(response)
                async for raw in ws:
                    message = json.loads(raw)
                    if message.get("type") == "command":
                        command = message.get("command")
                        if not isinstance(command, dict) or not isinstance(command.get("id"), str):
                            continue
                        task = asyncio.create_task(self.handle_command(command))
                        self.command_tasks.add(task)
                        task.add_done_callback(self._command_done)
                    elif message.get("type") == "event_ack":
                        if self.store.acknowledge(message.get("event_id", "")):
                            self.event_wake.set()
                    elif message.get("type") == "pong":
                        self.last_pong = asyncio.get_running_loop().time()
                log.warning("Hub closed the node connection (code=%s); reconnecting", ws.close_code)
            finally:
                if self.ws is ws:
                    self.ws = None
                for task in background:
                    task.cancel()
                await asyncio.gather(*background, return_exceptions=True)

    def _command_done(self, task: asyncio.Task) -> None:
        self.command_tasks.discard(task)
        if not task.cancelled() and task.exception():
            log.error("Command handler failed: %s", task.exception())

    async def _network(self) -> None:
        attempt = 0
        while True:
            started = time.monotonic()
            try:
                await self._connect_once()
            except asyncio.CancelledError:
                raise
            except (OSError, WebSocketException, TimeoutError, ValueError) as exc:
                # Exception strings from HTTP clients may contain URLs, never include tokens.
                log.warning("Hub connection unavailable (%s); reconnecting", type(exc).__name__)
            if time.monotonic() - started >= STABLE_CONNECTION_SECONDS:
                attempt = 0
            attempt = min(attempt + 1, 6)
            await asyncio.sleep(min(30, 2**attempt) + random.random())

    async def _assets(self, client: httpx.AsyncClient) -> None:
        bridge = AssetBridge(self.store, client, self.server)
        while True:
            self.asset_wake.clear()
            for event in self.store.asset_jobs():
                try:
                    assets = await bridge.process(event)
                except (httpx.TransportError, httpx.HTTPStatusError) as exc:
                    if (
                        isinstance(exc, httpx.HTTPStatusError)
                        and 400 <= exc.response.status_code < 500
                    ):
                        self.store.record_event(
                            event["runtime_id"],
                            "anywhere/asset_error",
                            {
                                "threadId": event["params"].get("threadId"),
                                "itemId": event["params"].get("item", {}).get("id"),
                                "message": "Hub rejected an output image",
                            },
                        )
                        self.store.finish_asset_job(event["event_id"])
                        self.event_wake.set()
                        continue
                    break
                except Exception:
                    log.exception("Image bridge could not process an output item")
                    self.store.finish_asset_job(event["event_id"])
                    continue
                if assets:
                    params = event["params"]
                    self.store.record_event(
                        event["runtime_id"],
                        "anywhere/assets",
                        {
                            "threadId": params["threadId"],
                            "itemId": params["item"]["id"],
                            "assets": assets,
                            **({"commandId": params["commandId"]} if "commandId" in params else {}),
                        },
                    )
                    self.event_wake.set()
                self.store.finish_asset_job(event["event_id"])
            try:
                await asyncio.wait_for(self.asset_wake.wait(), 5)
            except TimeoutError:
                pass

    async def _sync_desktop_projects(self) -> None:
        while True:
            runtime = self.runtime
            if runtime and runtime.process and runtime.process.returncode is None:
                try:
                    await self.desktop_projects.flush(runtime)
                except Exception:  # noqa: BLE001 - never log private desktop state
                    log.warning("Deferred desktop registration could not complete")
            await asyncio.sleep(5)

    async def handle_command(self, command: dict) -> dict | None:
        payload = command.get("payload", {})
        thread_id = payload.get("native_thread_id")
        kind = command.get("kind")
        if kind == "interaction.answer" and self.runtime:
            request = self.runtime.server_requests.get(json.dumps(payload.get("rpc_id")), {})
            thread_id = request.get("params", {}).get("threadId")
        guarded = bool(
            isinstance(thread_id, str)
            and kind
            in {
                "turn.start",
                "turn.steer",
                "turn.interrupt",
                "interaction.answer",
                "thread.takeover",
            }
        )
        if guarded:
            self.pending_thread_commands[thread_id] = (
                self.pending_thread_commands.get(thread_id, 0) + 1
            )
        try:
            return await self._handle_command(command)
        finally:
            if guarded:
                count = self.pending_thread_commands.get(thread_id, 1) - 1
                if count:
                    self.pending_thread_commands[thread_id] = count
                else:
                    self.pending_thread_commands.pop(thread_id, None)

    async def _handle_command(self, command: dict) -> dict | None:
        payload = command.get("payload", {})
        key = payload.get("native_thread_id") or command.get("thread_id") or command["id"]
        if command.get("kind") == "interaction.answer":
            key = "interaction:" + str(payload.get("rpc_id"))
        elif command.get("kind") in {"turn.interrupt", "turn.steer", "thread.release"}:
            # Control an active turn even while its start/resume RPC is pending.
            # Identical deliveries still share a lock and the durable journal.
            key = "control:" + command["id"]
        lock = self.command_locks.setdefault(str(key), asyncio.Lock())
        async with lock:
            try:
                claimed, response = self.store.claim(command)
            except ValueError as exc:
                response = {"type": "command_result", "id": command["id"], "error": str(exc)}
                await self._send(response)
                return response
            if not claimed:
                if response:
                    await self._send(response)
                else:
                    await self._send({"type": "command_started", "id": command["id"]})
                return response
            previous_completion = None
            previous_active = None
            previous_turn = None
            turn_thread = (
                payload.get("native_thread_id") if command.get("kind") == "turn.start" else None
            )
            marker = "pending:" + command["id"]
            if isinstance(turn_thread, str):
                previous_completion = self.completion_idle_since.pop(turn_thread, None)
                previous_active = self.active_turns.get(turn_thread)
                previous_turn = self.latest_turns.get(turn_thread)
                self.active_turns[turn_thread] = marker
            await self._send({"type": "command_started", "id": command["id"]})
            try:
                result = await self._execute(command)
                response = self.store.finish(command["id"], result=result)
            except RuntimeGone as exc:
                response = self.store.finish(command["id"], error=str(exc), unknown=True)
            except asyncio.CancelledError:
                self.store.finish(
                    command["id"], error="Node stopped before outcome was recorded", unknown=True
                )
                raise
            except (RpcError, ValueError, TypeError, KeyError, OSError) as exc:
                # A definite refusal before any new native turn leaves the last
                # confirmed completion unchanged. Unknown outcomes never do.
                if turn_thread and self.active_turns.get(turn_thread) == marker:
                    self.active_turns.pop(turn_thread, None)
                    completed_at = self.completed_turns.get(turn_thread, {}).get(previous_turn)
                    if completed_at is not None or previous_completion is not None:
                        self.completion_idle_since[turn_thread] = (
                            completed_at if completed_at is not None else previous_completion
                        )
                    elif previous_active is not None:
                        self.active_turns[turn_thread] = previous_active
                response = self.store.finish(command["id"], error=str(exc))
            except Exception:  # noqa: BLE001 - do not log payloads or exception secrets
                log.error("Unexpected command failure; execution outcome is uncertain")
                response = self.store.finish(
                    command["id"], error="Unexpected node error; inspect node logs", unknown=True
                )
            await self._send(response)
            return response

    def _input(self, values: list) -> list[dict]:
        if not isinstance(values, list) or not values:
            raise ValueError("A non-empty input array is required")
        result = []
        for value in values:
            if not isinstance(value, dict):
                raise TypeError("Invalid Codex input")
            if value.get("type") == "text" and isinstance(value.get("text"), str):
                result.append({"type": "text", "text": value["text"]})
            elif value.get("type") == "image" and isinstance(value.get("url"), str):
                if not value["url"].startswith("data:image/"):
                    raise ValueError("Image inputs must use uploaded base64 image data")
                _base64_image(value["url"], "input.png")
                result.append({"type": "image", "url": value["url"]})
            else:
                raise ValueError("Only text and uploaded images are accepted as input")
        return result

    async def _execute(self, command: dict) -> dict:
        kind, payload = command["kind"], command.get("payload", {})
        if kind == "directory.list":
            return await asyncio.to_thread(list_directories, payload)
        if kind in {"project.open", "project.desktop"}:
            directory = payload if kind == "project.open" else {
                "cwd": payload["cwd"], "name": payload.get("name"),
            }
            result = await asyncio.to_thread(open_project, directory)
            try:
                registration = await self.desktop_projects.register(
                    self.runtime, result["cwd"], result["name"],
                )
            except Exception:  # noqa: BLE001 - project creation already succeeded
                log.warning("Desktop registration could not be confirmed")
                registration = {"status": "error", "reason": "registration_failed"}
            if kind == "project.desktop":
                return {"cwd": result["cwd"], "desktop_registration": registration}
            return {**result, "desktop_registration": registration}
        runtime = self.runtime
        if not runtime or not runtime.process or runtime.process.returncode is not None:
            raise ValueError("Codex is restarting; submit a new command after it reconnects")
        if self.execution_epoch != runtime.runtime_id:
            self.execution_epoch = runtime.runtime_id
            self.thread_execution.clear()
            self.service_tier_events.clear()
            self.capabilities.invalidate()
        if kind == "runtime.capabilities":
            cwd = payload.get("cwd")
            if cwd is not None:
                cwd = str(resolve_path(cwd, directory=True))
            refresh = payload.get("refresh", False)
            if type(refresh) is not bool:
                raise ValueError("refresh must be a boolean")
            return await self.capabilities.read(runtime, cwd, refresh=refresh)
        if kind in {"thread.ownership", "thread.takeover", "thread.presence", "thread.release"}:
            thread_id = payload.get("native_thread_id")
            if not isinstance(thread_id, str) or not thread_id:
                raise ValueError("native_thread_id is required")
            if kind == "thread.ownership":
                return await asyncio.to_thread(
                    self.ownership.inspect, thread_id, managed=thread_id in runtime.loaded_threads
                )
            if kind in {"thread.presence", "thread.release"}:
                if kind == "thread.presence" or payload.get("manual") is not True:
                    return {
                        "ignored": True,
                        "reason": "Automatic release follows confirmed turn completion",
                    }
                self._validate_writer_request(thread_id, payload, release=True)
                # Publish the user's newer operation before checking the thread
                # lock, so it can supersede an in-flight takeover. Actual unload
                # still shares the same lock as new turns and the idle sweep.
                lock = self.command_locks.setdefault(thread_id, asyncio.Lock())
                if lock.locked():
                    return {"released": False, "deferred": True}
                async with lock:
                    return await self._release_thread(thread_id, explicit=True)
            self._require_takeover_request(thread_id, payload)
            ownership = await asyncio.to_thread(
                self.ownership.inspect, thread_id, managed=thread_id in runtime.loaded_threads
            )
            state = ownership.get("state")
            if state == "external":
                if payload.get("confirmed") is not True or not payload.get("owner_token"):
                    raise ValueError(
                        "Confirm the external writer and supply its current owner_token"
                    )
                self._require_takeover_request(thread_id, payload)
                try:
                    await asyncio.to_thread(
                        self.ownership.terminate, thread_id, payload["owner_token"]
                    )
                except (RuntimeError, TimeoutError) as exc:
                    raise ValueError(str(exc)) from exc
                ownership = await asyncio.to_thread(
                    self.ownership.inspect, thread_id, managed=False
                )
                state = ownership.get("state")
            if state not in {"managed", "available"}:
                raise ValueError(
                    ownership.get("reason") or "Cannot safely acquire the thread writer"
                )
            if thread_id not in runtime.loaded_threads:
                self._require_takeover_request(thread_id, payload)
                await self._resume_thread(runtime, thread_id)
            return {"ownership": await self._publish_ownership(thread_id)}
        if kind == "thread.fork":
            return await self._fork_thread(runtime, command)
        if kind == "thread.start":
            cwd = str(resolve_path(payload["cwd"], directory=True))
            settings, revision = requested_settings(payload)
            await self.capabilities.validate(runtime, cwd, settings)
            params = {"cwd": cwd, **thread_overrides(settings, new=True)}
            result = await runtime.request("thread/start", params)
            native_id = result["thread"]["id"]
            self.store.save_thread(native_id, cwd)
            runtime.loaded_threads.add(native_id)
            self.unstarted_threads.add(native_id)
            # Codex creates an empty thread's rollout lazily. Setting the user's
            # requested name persists it without inference, so unloading it does
            # not destroy the only resumable copy of the new conversation.
            title = payload.get("title")
            if isinstance(title, str) and title.strip():
                try:
                    await runtime.request(
                        "thread/name/set", {"threadId": native_id, "name": title.strip()}
                    )
                    path = result.get("thread", {}).get("path")
                    if isinstance(path, str) and Path(path).is_file():
                        self.unstarted_threads.discard(native_id)
                except (RpcError, RuntimeGone, OSError):
                    # Preserve the successful creation response and native ID.
                    # Older peers can persist the thread on its first real turn.
                    log.warning(
                        "Native conversation naming was unavailable; keeping empty thread loaded"
                    )
            fallback = {
                "approval_policy": params["approvalPolicy"],
                "sandbox_mode": params["sandbox"],
                **settings,
            }
            if "serviceTier" in params:
                fallback["service_tier"] = params["serviceTier"]
            return self._execution_result(runtime, command, native_id, result, revision, fallback)
        if kind == "thread.list":
            return await list_threads(runtime, payload)
        if kind in {"thread.import", "thread.history"}:

            def wake_import() -> None:
                self.event_wake.set()
                self.asset_wake.set()

            handler = import_thread if kind == "thread.import" else load_history_page
            return await handler(runtime, self.store, command, wake_import)
        if kind == "interaction.answer":
            if payload.get("runtime_id") != runtime.runtime_id:
                raise ValueError("Interaction belongs to an expired Codex process")
            if not isinstance(payload.get("response"), dict):
                raise ValueError("Interaction response must be an object")
            return await runtime.answer(payload["rpc_id"], payload["response"])
        if kind not in {"turn.start", "turn.steer", "turn.interrupt"}:
            raise ValueError(f"Unsupported node command: {kind}")
        thread_id = payload["native_thread_id"]
        cwd = self.store.thread_cwd(thread_id)
        if cwd is None:
            raise ValueError("Thread was not created by this node")
        resolve_path(cwd, directory=True)
        if kind == "turn.interrupt":
            return await runtime.request(
                "turn/interrupt", {"threadId": thread_id, "turnId": payload["turn_id"]}
            )
        params = {"threadId": thread_id, "input": self._input(payload["input"])}
        if kind == "turn.steer":
            if not payload.get("expected_turn_id"):
                raise ValueError("Steering requires the current turn ID")
            params["expectedTurnId"] = payload["expected_turn_id"]
            return await runtime.request("turn/steer", params)
        settings, revision = requested_settings(payload)
        known = self.thread_execution.get(thread_id, {})
        if kind == "turn.start" and (
            thread_id not in runtime.loaded_threads or thread_id in self.release_errors
        ):
            # Resume original native defaults first. Validation then uses the actual
            # imported model/sandbox rather than the global new-thread defaults.
            await self._resume_thread(runtime, thread_id)
            known = self.thread_execution[thread_id]
        baseline = known.get("settings", {})
        await self.capabilities.validate(runtime, cwd, settings, baseline)
        overrides = turn_overrides(settings, baseline, known.get("sandbox"))
        marker = "pending:" + command["id"]
        self.active_turns.setdefault(thread_id, marker)
        mode_event_version = self.service_tier_events.get(thread_id, 0)
        result = await runtime.request("turn/start", {**params, **overrides})
        turn = result.get("turn", {})
        turn_id = turn.get("id") if isinstance(turn, dict) else None
        if isinstance(turn_id, str):
            self.unstarted_threads.discard(thread_id)
            active = self.active_turns.get(thread_id)
            if active == marker:
                self.active_turns[thread_id] = turn_id
                self.latest_turns[thread_id] = turn_id
            if turn.get("status") in {
                "completed",
                "failed",
                "interrupted",
            } or turn_id in self.completed_turns.get(thread_id, {}):
                self._confirm_turn_end(thread_id, turn_id)
            elif self.active_turns.get(thread_id) in {marker, turn_id}:
                self.active_turns[thread_id] = turn_id
                self.latest_turns[thread_id] = turn_id
                self.completion_idle_since.pop(thread_id, None)
        # A successful turn RPC accepts overrides for this and subsequent turns.
        applied = {**baseline, **settings}
        if "serviceTier" in overrides:
            applied["service_tier"] = overrides["serviceTier"]
        if "sandboxPolicy" in overrides:
            result_for_settings = {"sandbox": overrides["sandboxPolicy"], **result}
        else:
            result_for_settings = result
        return self._execution_result(
            runtime,
            command,
            thread_id,
            result_for_settings,
            revision,
            applied,
            raw_result=result,
            mode_event_version=mode_event_version,
        )

    async def _fork_thread(self, runtime: CodexRuntime, command: dict) -> dict:
        if not _supports_thread_fork(runtime):
            raise ValueError("按消息分支需要 Codex CLI 0.177.3 或更高版本")
        payload = command["payload"]
        source = payload.get("native_thread_id")
        turn = payload.get("turn_id")
        if not all(isinstance(value, str) and value.strip() for value in (source, turn)):
            raise ValueError("创建分支需要原会话和轮次 ID")
        boundary = payload.get("boundary")
        if boundary not in ("before", "after"):
            raise ValueError("分支起点无效")
        cwd = str(resolve_path(payload["cwd"], directory=True))
        settings, revision = requested_settings(payload)
        await self.capabilities.validate(runtime, cwd, settings)
        cutoff = "beforeTurnId" if boundary == "before" else "lastTurnId"
        result = await runtime.request(
            "thread/fork",
            {
                "threadId": source,
                cutoff: turn,
                "cwd": cwd,
                "excludeTurns": True,
                "deferGoalContinuation": True,
                **thread_overrides(settings),
            },
        )
        thread = result.get("thread") if isinstance(result, dict) else None
        child = thread.get("id") if isinstance(thread, dict) else None
        if (
            not isinstance(child, str)
            or not child.strip()
            or len(child) > 200
            or child == source
            or thread.get("forkedFromId") not in (None, source)
            or child in runtime.loaded_threads
            or self.store.thread_cwd(child) is not None
        ):
            # The RPC may already have persisted a child. Do not retry the fork
            # or send a rename to an unverified thread.
            raise RuntimeGone("Codex 未返回可靠的新分支 ID，请先检查会话列表")
        self.store.save_thread(child, cwd)
        runtime.loaded_threads.add(child)
        title = payload.get("title")
        if isinstance(title, str) and title.strip():
            try:
                await runtime.request("thread/name/set", {"threadId": child, "name": title.strip()})
            except (RpcError, RuntimeGone, OSError):
                log.warning("Codex created a branch but could not confirm its name")
        # History follows the paginated read path, even if a peer sent turns.
        metadata = {k: v for k, v in thread.items() if k != "turns"}
        return self._execution_result(
            runtime, command, child, {**result, "thread": metadata}, revision, settings
        )

    async def _resume_thread(self, runtime: CodexRuntime, thread_id: str) -> dict:
        cwd = self.store.thread_cwd(thread_id)
        if cwd is None:
            metadata = await runtime.request(
                "thread/read", {"threadId": thread_id, "includeTurns": False}
            )
            cwd = metadata.get("thread", {}).get("cwd")
        cwd = str(resolve_path(cwd, directory=True))
        resumed = await runtime.request(
            "thread/resume", {"threadId": thread_id, "cwd": cwd, "excludeTurns": True}
        )
        self.store.save_thread(thread_id, cwd)
        runtime.loaded_threads.add(thread_id)
        self.thread_closed.setdefault(thread_id, asyncio.Event()).clear()
        known = self.thread_execution.get(thread_id, {}).get("settings", {})
        mode = {"service_tier": known["service_tier"]} if "service_tier" in known else {}
        settings = effective_settings(resumed, mode)
        self.thread_execution[thread_id] = {
            "settings": settings,
            "sandbox": resumed.get("sandbox"),
        }
        if "service_tier" in settings:
            self.store.record_event(
                runtime.runtime_id,
                "anywhere/service_tier",
                {"threadId": thread_id, "serviceTier": settings["service_tier"]},
            )
            self.event_wake.set()
        self.release_errors.pop(thread_id, None)
        return resumed

    def _execution_result(
        self,
        runtime,
        command: dict,
        thread_id: str,
        result: dict,
        revision: int,
        baseline: dict | None = None,
        *,
        raw_result: dict | None = None,
        mode_event_version: int | None = None,
    ) -> dict:
        old = self.thread_execution.get(thread_id, {})
        baseline = dict(baseline or {})
        # A native event during this RPC is newer than its baseline. Otherwise
        # an accepted explicit speed change must replace the old cached tier.
        if "service_tier" in old.get("settings", {}) and (
            mode_event_version is None
            or self.service_tier_events.get(thread_id, 0) != mode_event_version
            or "service_tier" not in baseline
        ):
            baseline["service_tier"] = old["settings"]["service_tier"]
        settings = effective_settings(result, baseline)
        self.thread_execution[thread_id] = {
            "settings": settings,
            "sandbox": result.get("sandbox", old.get("sandbox")),
        }
        self.store.record_event(
            runtime.runtime_id,
            "anywhere/execution_settings",
            {
                "threadId": thread_id,
                "commandId": command["id"],
                "settings": settings,
                "settingsRevision": revision,
            },
        )
        self.event_wake.set()
        return {
            **(raw_result if raw_result is not None else result),
            "effective_settings": settings,
            "settings_revision": revision,
        }

    async def run(self) -> None:
        background = []
        try:
            await self._start_runtime()
            async with httpx.AsyncClient(
                headers={"Authorization": "Bearer " + self.config["token"]},
                timeout=60,
                follow_redirects=False,
                trust_env=False,
            ) as client:
                background = [
                    asyncio.create_task(self._supervise()),
                    asyncio.create_task(self._assets(client)),
                    asyncio.create_task(self._sweep_threads()),
                    asyncio.create_task(self._sync_desktop_projects()),
                ]
                await self._network()
        finally:
            self.stopping = True
            if self.ws:
                await self.ws.close()
            for task in [*background, *self.command_tasks]:
                task.cancel()
            await asyncio.gather(*background, *self.command_tasks, return_exceptions=True)
            if self.runtime:
                await self.runtime.close()
            self.store.close()


def run_node(
    state_dir: str | Path,
    codex_bin: str = "codex",
    allow_insecure: bool = False,
) -> None:
    directory = Path(state_dir).expanduser().resolve()
    config = load_config(directory)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    with node_lock(directory):
        service = NodeService(config, directory, codex_bin, allow_insecure)
        with contextlib.suppress(KeyboardInterrupt):
            asyncio.run(service.run())
