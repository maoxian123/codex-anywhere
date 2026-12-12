import "./test-dom";
import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import NewConversation from "./NewConversation";
import { newSettings, withRecentSettings } from "./new-settings";
import { pendingConversation, startConversation } from "./conversation-start";
import { readComposerDraft } from "./composer-drafts";
import type { Host, MessagePayload, Project, Thread } from "./types";

const originalFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  sessionStorage.clear();
});
const hosts: Host[] = [
  { id: "h1", name: "工作电脑", platform: "windows", online: true },
];
const project = (id: string): Project => ({
  id,
  host_id: "h1",
  name: id,
  cwd: `F:\\${id}`,
  thread_count: 0,
  created_at: "",
  updated_at: "",
});
const thread: Thread = {
  id: "created",
  host_id: "h1",
  project_id: "p2",
  native_id: "native-created",
  title: "修复问题",
  cwd: "F:\\p2",
  status: "idle",
  created_at: "",
  updated_at: "",
};
const command = (id = "start", status = "completed") => ({
  id,
  kind: id === "start" ? "thread.start" : "turn.start",
  status,
  result: {},
});
const json = (value: unknown) =>
  new Response(JSON.stringify(value), {
    headers: { "Content-Type": "application/json" },
  });
const payload: MessagePayload = {
  text: "修复问题",
  asset_ids: [],
  references: [],
  client_request_id: "first-message-request",
};

test("new conversation opens an editor in the selected project and creates nothing until send", async () => {
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  globalThis.fetch = async (input, init) => {
    const path = String(input);
    calls.push({ path, body: init?.body ? JSON.parse(String(init.body)) : {} });
    if (path === "/api/threads")
      return json({
        thread: { ...thread, native_id: undefined, status: "starting" },
        command: command(),
      });
    if (path.includes("?item_limit=1"))
      return json({ thread, items: [], interactions: [] });
    if (path.endsWith("/messages"))
      return json({ command: command("message") });
    throw new Error(path);
  };
  let created: Thread | undefined;
  render(
    <NewConversation
      hosts={hosts}
      projects={[project("p1"), project("p2")]}
      initialProjectId="p2"
      loading={false}
      draftScope="new-flow"
      onNewProject={() => {}}
      onPair={() => {}}
      onNavigate={() => {}}
      onCreated={(value) => {
        created = value;
      }}
    />,
  );
  assert.equal(
    (screen.getByRole("combobox", { name: "工作项目" }) as HTMLSelectElement)
      .value,
    "p2",
  );
  assert.equal(screen.queryByRole("textbox", { name: "任务名称" }), null);
  const input = screen.getByRole("textbox", { name: "发送消息给 Codex" });
  assert.equal(calls.length, 0);
  fireEvent.change(input, { target: { value: "修复问题\n保留详细说明" } });
  fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
  await waitFor(() => assert.equal(created?.id, "created"));
  assert.deepEqual(
    calls.map((entry) => entry.path),
    [
      "/api/threads",
      "/api/threads/created?item_limit=1",
      "/api/threads/created/messages",
    ],
  );
  assert.equal(calls[0].body.project_id, "p2");
  assert.equal(Object.hasOwn(calls[0].body, "title"), false);
  assert.equal(calls[2].body.text, "修复问题\n保留详细说明");
  assert.equal(readComposerDraft("new:p2", "new-flow").text, "");
});

test("project changes remain selectable and drafts stay with their own project", () => {
  render(
    <NewConversation
      hosts={hosts}
      projects={[project("a"), project("b")]}
      initialProjectId="b"
      loading={false}
      draftScope="project-drafts"
      onNewProject={() => {}}
      onPair={() => {}}
      onNavigate={() => {}}
      onCreated={() => {}}
    />,
  );
  fireEvent.change(screen.getByRole("textbox", { name: "发送消息给 Codex" }), {
    target: { value: "B 项目的草稿" },
  });
  fireEvent.change(screen.getByRole("combobox", { name: "工作项目" }), {
    target: { value: "a" },
  });
  assert.equal(
    (screen.getByRole("combobox", { name: "工作项目" }) as HTMLSelectElement)
      .value,
    "a",
  );
  assert.equal(
    (
      screen.getByRole("textbox", {
        name: "发送消息给 Codex",
      }) as HTMLTextAreaElement
    ).value,
    "",
  );
  fireEvent.change(screen.getByRole("combobox", { name: "工作项目" }), {
    target: { value: "b" },
  });
  assert.equal(
    (
      screen.getByRole("textbox", {
        name: "发送消息给 Codex",
      }) as HTMLTextAreaElement
    ).value,
    "B 项目的草稿",
  );
});

test("new conversations visibly read the native default mode without sending it as an override", async () => {
  const requests: Record<string, unknown>[] = [];
  globalThis.fetch = async (input, init) => {
    const path = String(input);
    if (path.includes("/capabilities"))
      return json({
        capabilities: {
          models: [],
          defaults: { model: "native-model", service_tier: "priority" },
        },
      });
    if (path === "/api/threads") {
      requests.push(JSON.parse(String(init?.body)));
      return json({ thread, command: command() });
    }
    if (path.includes("?item_limit=1"))
      return json({ thread, items: [], interactions: [] });
    if (path.endsWith("/messages"))
      return json({ command: command("message") });
    throw new Error(path);
  };
  render(
    <NewConversation
      hosts={[
        { ...hosts[0], id: "mode-new-host", capabilities: ["runtimeSettings"] },
      ]}
      projects={[{ ...project("mode-new"), host_id: "mode-new-host" }]}
      loading={false}
      draftScope="new-mode"
      onNewProject={() => {}}
      onPair={() => {}}
      onNavigate={() => {}}
      onCreated={() => {}}
    />,
  );
  const badge = screen.getByRole("status", { name: "新对话 Codex 模式" });
  await waitFor(() =>
    assert.match(badge.textContent || "", /新对话模式：快速模式/),
  );
  assert.equal(badge.closest("details"), null);
  fireEvent.change(screen.getByRole("textbox", { name: "发送消息给 Codex" }), {
    target: { value: "保持此消息完整" },
  });
  fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
  await waitFor(() => assert.equal(requests.length, 1));
  assert.equal(
    Object.hasOwn(requests[0].execution_settings as object, "service_tier"),
    false,
  );
  await waitFor(() =>
    assert.equal(readComposerDraft("new:mode-new", "new-mode").text, ""),
  );
});

test("lost creation response reuses the original creation key even when a later payload changes", async () => {
  const requests: Record<string, unknown>[] = [];
  let first = true;
  globalThis.fetch = async (input, init) => {
    const path = String(input);
    if (path === "/api/threads") {
      requests.push(JSON.parse(String(init?.body)));
      if (first) {
        first = false;
        throw new Error("response lost");
      }
      return json({ thread, command: command() });
    }
    if (path.includes("?item_limit=1"))
      return json({ thread, items: [], interactions: [] });
    if (path.endsWith("/messages"))
      return json({ command: command("message") });
    throw new Error(path);
  };
  await assert.rejects(
    startConversation(project("lost"), {}, payload, "lost-response", () => {}),
  );
  assert.ok(pendingConversation("lost", "lost-response"));
  await startConversation(
    project("lost"),
    { effort: "high" },
    { ...payload, client_request_id: "edited-message", text: "调整后的要求" },
    "lost-response",
    () => {},
  );
  assert.deepEqual(requests[1], requests[0]);
  assert.equal(pendingConversation("lost", "lost-response"), null);
});

test("an unknown creation is never repeated or followed by a message", async () => {
  let creations = 0,
    messages = 0;
  globalThis.fetch = async (input) => {
    const path = String(input);
    if (path === "/api/threads") {
      creations++;
      return json({ thread, command: command("start", "unknown") });
    }
    if (path.endsWith("/messages")) messages++;
    throw new Error(path);
  };
  for (let attempt = 0; attempt < 2; attempt++)
    await assert.rejects(
      startConversation(
        project("unknown"),
        {},
        payload,
        "unknown-command",
        () => {},
      ),
    );
  assert.equal(creations, 1);
  assert.equal(messages, 0);
});

test("a saved creation request retains its legacy title and exact idempotency body", async () => {
  const legacyRequest = {
    project_id: "legacy-title",
    client_request_id: "original-creation-request",
    title: "旧版已记录的会话标题",
    execution_settings: { model: "original-model", effort: "medium" },
  };
  sessionStorage.setItem(
    "anywhere:new-start:legacy-scope:legacy-title",
    JSON.stringify({ request: legacyRequest }),
  );
  const creations: unknown[] = [];
  const messages: unknown[] = [];
  globalThis.fetch = async (input, init) => {
    const path = String(input);
    if (path === "/api/threads") {
      creations.push(JSON.parse(String(init?.body)));
      return json({ thread, command: command() });
    }
    if (path.includes("?item_limit=1"))
      return json({ thread, items: [], interactions: [] });
    if (path.endsWith("/messages")) {
      messages.push(JSON.parse(String(init?.body)));
      return json({ command: command("message") });
    }
    throw new Error(path);
  };
  const message = {
    ...payload,
    text: "当前完整需求\n第二行",
    client_request_id: "current-message-request",
  };
  await startConversation(
    project("legacy-title"),
    { model: "changed-model", effort: "high" },
    message,
    "legacy-scope",
    () => {},
  );
  assert.deepEqual(creations, [legacyRequest]);
  assert.deepEqual(messages, [message]);
  assert.equal(pendingConversation("legacy-title", "legacy-scope"), null);
});

test("a completed send from an unmounted new page does not erase a newer draft", async () => {
  let finishMessage!: (response: Response) => void;
  const message = new Promise<Response>((resolve) => {
    finishMessage = resolve;
  });
  let submitted = false;
  globalThis.fetch = async (input) => {
    const path = String(input);
    if (path === "/api/threads") return json({ thread, command: command() });
    if (path.includes("?item_limit=1"))
      return json({ thread, items: [], interactions: [] });
    if (path.endsWith("/messages")) {
      submitted = true;
      return message;
    }
    throw new Error(path);
  };
  const props = {
    hosts,
    projects: [project("late")],
    loading: false,
    draftScope: "late-completion",
    onNewProject() {},
    onPair() {},
    onNavigate() {},
    onCreated() {},
  };
  const first = render(<NewConversation {...props} />);
  fireEvent.change(screen.getByRole("textbox", { name: "发送消息给 Codex" }), {
    target: { value: "第一条需求" },
  });
  fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
  await waitFor(() => assert.equal(submitted, true));
  first.unmount();
  render(<NewConversation {...props} />);
  fireEvent.change(screen.getByRole("textbox", { name: "发送消息给 Codex" }), {
    target: { value: "返回后新写的草稿" },
  });
  await act(async () => {
    finishMessage(json({ command: command("message") }));
    await message;
  });
  assert.equal(
    (
      screen.getByRole("textbox", {
        name: "发送消息给 Codex",
      }) as HTMLTextAreaElement
    ).value,
    "返回后新写的草稿",
  );
});

test("a known failed creation can be explicitly abandoned without discarding the draft", async () => {
  let creations = 0;
  globalThis.fetch = async (input) => {
    const path = String(input);
    if (path === "/api/threads") {
      creations++;
      return json({ thread, command: command("start", "failed") });
    }
    throw new Error(path);
  };
  render(
    <NewConversation
      hosts={hosts}
      projects={[project("failed")]}
      loading={false}
      draftScope="failed-creation"
      onNewProject={() => {}}
      onPair={() => {}}
      onNavigate={() => {}}
      onCreated={() => {}}
    />,
  );
  const input = screen.getByRole("textbox", { name: "发送消息给 Codex" });
  fireEvent.change(input, { target: { value: "保留这条需求" } });
  fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
  fireEvent.click(
    await screen.findByRole("button", { name: "开始另一条新对话" }),
  );
  assert.equal(pendingConversation("failed", "failed-creation"), null);
  assert.equal((input as HTMLTextAreaElement).value, "保留这条需求");
  fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
  await waitFor(() => assert.equal(creations, 2));
  await screen.findByRole("button", { name: "开始另一条新对话" });
});

const choices = {
  defaults: {
    model: "sol",
    effort: "ultra",
    sandbox_mode: "danger-full-access",
    approval_policy: "never",
  },
  models: [
    {
      id: "sol",
      model: "sol",
      displayName: "Sol",
      supportedReasoningEfforts: [{ reasoningEffort: "low" }],
    },
    {
      id: "astra",
      model: "astra",
      displayName: "Astra",
      isDefault: true,
      supportedReasoningEfforts: [
        { reasoningEffort: "high" },
        { reasoningEffort: "ultra" },
      ],
      defaultReasoningEffort: "high",
    },
  ],
};
test("prefer native recommendation over pinned CLI model without copying native permissions", () => {
  assert.deepEqual(newSettings(project("p1"), choices).settings, {
    model: "astra",
  });
  const changed = withRecentSettings(
    project("p1"),
    "h1",
    "p1",
    {
      model: "sol",
      effort: "high",
      sandbox_mode: "read-only",
      approval_policy: "on-request",
      network_access: false,
    },
    { model: "selected", permissions: "selected" },
  );
  assert.deepEqual(newSettings(changed, choices).settings, {
    model: "sol",
    effort: "low",
    sandbox_mode: "read-only",
    approval_policy: "on-request",
    network_access: false,
  });
  assert.deepEqual(
    newSettings(
      {
        ...changed,
        execution_settings: {
          model: "astra",
          sandbox_mode: "workspace-write",
          approval_policy: "on-request",
        },
      },
      choices,
    ).settings,
    {
      model: "astra",
      sandbox_mode: "workspace-write",
      approval_policy: "on-request",
    },
  );
  assert.deepEqual(
    newSettings(
      withRecentSettings(
        changed,
        "h1",
        "p1",
        {},
        { model: "default", permissions: "default" },
      ),
      choices,
    ).settings,
    { model: "astra" },
  );
});
test("hidden models and newly restricted permissions fall back without crossing projects or nodes", () => {
  const value = {
    model: "hidden",
    sandbox_mode: "danger-full-access",
    approval_policy: "never",
    network_access: true,
  };
  const remember = { model: "selected", permissions: "selected" } as const;
  const changed = withRecentSettings(
    project("p1"),
    "h1",
    "p1",
    value,
    remember,
  );
  const actual = newSettings(changed, {
    ...choices,
    models: [
      ...choices.models,
      { id: "hidden", model: "hidden", displayName: "hidden", hidden: true },
    ],
    constraints: { sandbox_modes: ["workspace-write"] },
  });
  assert.deepEqual(actual.settings, { model: "astra" });
  assert.equal(actual.notices.length, 2);
  assert.deepEqual(
    withRecentSettings(project("p2"), "h1", "p1", value, remember)
      .recent_settings,
    { model: "hidden" },
  );
  assert.equal(
    withRecentSettings(project("p2"), "other", "p2", value, remember)
      .recent_settings,
    undefined,
  );
  assert.deepEqual(newSettings(changed, null).settings, {});
});
test("new conversations post the visible recommendation and only remember explicit changes", async () => {
  const requests: Record<string, unknown>[] = [];
  globalThis.fetch = async (input, init) => {
    const path = String(input);
    if (path.includes("/capabilities")) return json({ capabilities: choices });
    if (path === "/api/threads") {
      requests.push(JSON.parse(String(init?.body)));
      return json({ thread, command: command() });
    }
    if (path.includes("?item_limit=1"))
      return json({ thread, items: [], interactions: [] });
    if (path.endsWith("/messages"))
      return json({ command: command("message") });
    throw new Error(path);
  };
  for (const action of ["implicit", "explicit", "reset"]) {
    let created = false;
    const view = render(
      <NewConversation
        hosts={[{ ...hosts[0], capabilities: ["runtimeSettings"] }]}
        projects={[project("prefs-" + action)]}
        loading={false}
        draftScope={"prefs-" + action}
        onCreated={() => {
          created = true;
        }}
        onNewProject={() => {}}
        onPair={() => {}}
        onNavigate={() => {}}
      />,
    );
    const model = screen.getByRole("combobox", {
      name: "模型",
    }) as HTMLSelectElement;
    await waitFor(() => assert.equal(model.value, "astra"));
    const permission = screen.getByRole("combobox", {
      name: "权限",
    }) as HTMLSelectElement;
    assert.equal(permission.value, "workspace-write");
    if (action !== "implicit") {
      fireEvent.change(model, { target: { value: "sol" } });
      await waitFor(() => assert.equal(permission.disabled, false));
      fireEvent.change(permission, { target: { value: "read-only" } });
      await waitFor(() => assert.equal(model.disabled, false));
      assert.equal(model.value, "sol");
      assert.equal(permission.value, "read-only");
      if (action === "reset") {
        fireEvent.click(screen.getByRole("button", { name: "运行设置" }));
        fireEvent.click(screen.getByRole("button", { name: /跟随推荐/ }));
        await waitFor(() => assert.equal(model.disabled, false));
        fireEvent.click(screen.getByRole("button", { name: /恢复工作区写入/ }));
        await waitFor(() => assert.equal(model.disabled, false));
        fireEvent.click(screen.getByRole("button", { name: "完成" }));
      }
    }
    fireEvent.change(
      screen.getByRole("textbox", { name: "发送消息给 Codex" }),
      { target: { value: "hello" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
    await waitFor(() => assert.equal(created, true));
    view.unmount();
  }
  assert.deepEqual(requests[0].execution_settings, { model: "astra" });
  assert.equal(requests[0].remember, undefined);
  assert.deepEqual(requests[1].execution_settings, {
    model: "sol",
    effort: "low",
    sandbox_mode: "read-only",
    approval_policy: "on-request",
    network_access: false,
  });
  assert.deepEqual(requests[1].remember, {
    model: "selected",
    permissions: "selected",
  });
  assert.deepEqual(requests[2].remember, {
    model: "default",
    permissions: "default",
  });
  assert.deepEqual(requests[2].execution_settings, {
    model: "astra",
    effort: "high",
    sandbox_mode: "workspace-write",
    approval_policy: "on-request",
    network_access: false,
  });
});
test("large project inventories are searchable by path and keep project drafts separate", async () => {
  const list = Array.from({ length: 12 }, (_, i) => ({
    ...project("item-" + i),
    name: "同名项目",
  }));
  render(
    <NewConversation
      hosts={hosts}
      projects={list}
      loading={false}
      draftScope="find-project"
      onCreated={() => {}}
      onNewProject={() => {}}
      onPair={() => {}}
      onNavigate={() => {}}
    />,
  );
  fireEvent.change(screen.getByRole("textbox", { name: "发送消息给 Codex" }), {
    target: { value: "untouched" },
  });
  fireEvent.click(screen.getByRole("button", { name: /工作项目/ }));
  const input = screen.getByRole("searchbox", { name: "搜索项目" });
  fireEvent.change(input, { target: { value: "item-11" } });
  fireEvent.keyDown(input, { key: "Enter" });
  assert.equal(screen.queryByRole("dialog"), null);
  assert.ok(screen.getByText(list[11].cwd));
  assert.equal(
    (
      screen.getByRole("textbox", {
        name: "发送消息给 Codex",
      }) as HTMLTextAreaElement
    ).value,
    "",
  );
  assert.equal(
    readComposerDraft("new:item-0", "find-project").text,
    "untouched",
  );
});

test("a background preferences refresh cannot escalate an open draft", async () => {
  globalThis.fetch = async () => json({ capabilities: choices });
  const props = {
    hosts: [{ ...hosts[0], capabilities: ["runtimeSettings"] }],
    loading: false,
    draftScope: "stable-draft",
    onCreated: () => {},
    onNewProject: () => {},
    onPair: () => {},
    onNavigate: () => {},
  };
  const p = project("draft-permissions");
  const view = render(<NewConversation {...props} projects={[p]} />);
  await screen.findByText("Codex 推荐");
  fireEvent.change(screen.getByRole("textbox", { name: "发送消息给 Codex" }), {
    target: { value: "这是草稿" },
  });
  view.rerender(
    <NewConversation
      {...props}
      projects={[
        {
          ...p,
          recent_settings: {
            sandbox_mode: "danger-full-access",
            approval_policy: "never",
            network_access: true,
          },
        },
      ]}
    />,
  );
  assert.equal(
    (screen.getByRole("combobox", { name: "权限" }) as HTMLSelectElement).value,
    "workspace-write",
  );
});
