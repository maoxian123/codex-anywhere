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
import Timeline, { type TimelineProps } from "./Timeline";
import { timelineUnits } from "./timeline-work";
import type { Item } from "./types";

afterEach(cleanup);

function item(
  id: string,
  type = "reasoning",
  turn = "turn-1",
  data = {},
): Item {
  return {
    id: `hub-${id}`,
    native_id: id,
    thread_id: "thread-1",
    turn_id: turn,
    type,
    data: { status: "completed", ...data },
  };
}

const base: TimelineProps = {
  items: [],
  streams: {},
  busy: false,
  loading: false,
  onImage: () => {},
  onNavigate: () => {},
};

function groupToggle(container: HTMLElement) {
  return container.querySelector<HTMLElement>(".work-process > summary")!;
}

const fork = {
  thread: {
    id: "thread-1",
    host_id: "h",
    native_id: "native",
    title: "原会话",
    cwd: "/work",
    status: "idle",
    created_at: "",
    updated_at: "",
  },
  host: {
    id: "h",
    name: "设备",
    platform: "linux",
    online: true,
    capabilities: ["threadFork"],
  },
  draftScope: "viewer",
  onCreated: () => {},
};

test("message forks only target a turn's first question and final, settled answer", () => {
  const items = [
    item("q", "user_message", "one", { text: "原问题" }),
    item("extra", "userMessage", "one", { text: "补充" }),
    item("partial", "agentMessage", "one", { text: "中途消息" }),
    item("answer", "agent_message", "one", {
      text: "回复",
      phase: "final_answer",
    }),
    item("steer", "steeringUserMessage", "two", {
      status: "accepted",
      text: "中途追加",
    }),
    item("form", "userMessage", "two", {
      input: [{ text: "<send_user_message_question_reply>" }],
      _displayText: "表单回复",
    }),
    item("empty", "userMessage", "three", { input: [{ type: "image" }] }),
    item("progress", "agentMessage", "four", {
      phase: "commentary",
      text: "正在处理",
    }),
    item("stream", "agentMessage", "five", { text: "占位" }),
    item("pending", "agentMessage", "six", { _pending: true, text: "待完成" }),
    item("running", "agentMessage", "seven", {
      status: "inProgress",
      text: "进行中",
    }),
    item("missing", "userMessage", "", { text: "缺少轮次" }),
  ];
  const { container } = render(
    <Timeline
      {...base}
      fork={fork}
      items={items}
      streams={{ stream: { id: "stream", kind: "message", text: "实时流" } }}
    />,
  );
  assert.deepEqual(
    Array.from(
      container.querySelectorAll(".message-fork"),
      (button) => button.closest("article")?.dataset.itemId,
    ),
    ["hub-q", "hub-answer"],
  );
});

test("message forks explain why a node or turn is unavailable before sending", () => {
  const items = [item("q", "userMessage", "one", { text: "提问" })];
  const view = render(
    <Timeline
      {...base}
      items={items}
      fork={{ ...fork, host: { ...fork.host, capabilities: [] } }}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "从这条消息分支" }));
  assert.ok(screen.getByText(/请升级设备/));
  assert.equal(screen.queryByRole("button", { name: "创建分支" }), null);
  view.rerender(
    <Timeline
      {...base}
      items={items}
      fork={{ ...fork, host: { ...fork.host, online: false } }}
    />,
  );
  assert.ok(screen.getByText(/设备已离线/));
  view.rerender(
    <Timeline
      {...base}
      items={items}
      fork={{ ...fork, thread: { ...fork.thread, history_stale: true } }}
    />,
  );
  assert.ok(screen.getByText(/历史尚未同步/));
  view.rerender(
    <Timeline
      {...base}
      items={items}
      fork={{ ...fork, thread: { ...fork.thread, active_turn_id: "one" } }}
    />,
  );
  assert.ok(screen.getByText(/仍在进行/));
  assert.equal(screen.queryByRole("button", { name: "创建分支" }), null);
  fireEvent.click(screen.getByRole("button", { name: "关闭" }));
  assert.equal(screen.queryByRole("dialog"), null);
});

test("message forks submit once on an older answer and never retry an uncertain command", async (t) => {
  const requests = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ command: { id: "cmd", status: "unknown" } }),
  );
  const items = [item("a", "agentMessage", "one", { text: "已回答" })];
  render(
    <Timeline
      {...base}
      items={items}
      fork={{
        ...fork,
        thread: { ...fork.thread, status: "running", active_turn_id: "two" },
      }}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "从这条回复分支" }));
  assert.ok(screen.getByText(/包含这一轮/));
  const submit = screen.getByRole("button", { name: "创建分支" });
  fireEvent.click(submit);
  fireEvent.click(submit);
  assert.ok(screen.getByRole("button", { name: "停止等待" }));
  assert.ok(await screen.findByText(/避免重复创建分支/));
  assert.equal(screen.queryByRole("button", { name: "创建分支" }), null);
  assert.equal(requests.mock.callCount(), 1);
});

test("stopping a fork wait ignores a late command result", async (t) => {
  let finish!: (value: Response) => void;
  const response = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const requests = t.mock.method(globalThis, "fetch", () => response);
  const onCreated = t.mock.fn();
  const items = [item("a", "agentMessage", "one", { text: "已回答" })];
  render(<Timeline {...base} items={items} fork={{ ...fork, onCreated }} />);
  fireEvent.click(screen.getByRole("button", { name: "从这条回复分支" }));
  fireEvent.click(screen.getByRole("button", { name: "创建分支" }));
  fireEvent.click(screen.getByRole("button", { name: "停止等待" }));
  assert.equal(screen.queryByRole("dialog"), null);
  await act(async () => {
    finish(
      Response.json({
        command: {
          id: "cmd",
          status: "completed",
          result: { thread: { ...fork.thread, id: "child" } },
        },
      }),
    );
    await response;
  });
  assert.equal(requests.mock.callCount(), 1);
  assert.equal(onCreated.mock.callCount(), 0);
});

test("accepted async steering answers stay visible between work groups", () => {
  const answer = item("answer", "steeringUserMessage", "turn-1", {
    status: "accepted",
    input: [{ type: "text", text: "native answer transport" }],
    _displayText: "要建立索引吗？\n暂不建立，继续部署",
  });
  const items = [item("before"), answer, item("after")];
  assert.deepEqual(
    timelineUnits(items, {}).map((unit) => unit.kind),
    ["work", "item", "work"],
  );
  const { container } = render(<Timeline {...base} items={items} />);
  assert.match(
    container.querySelector(".user-bubble")?.textContent || "",
    /暂不建立，继续部署/,
  );
  assert.doesNotMatch(container.textContent || "", /native answer transport/);
});

test("work blocks retain native order and stop at messages, images and turn boundaries", () => {
  const units = timelineUnits(
    [
      item("user", "userMessage", "turn-1", { text: "开始" }),
      item("reason"),
      item("command", "commandExecution"),
      item("comment", "agentMessage", "turn-1", {
        phase: "commentary",
        text: "发现了问题",
      }),
      item("search", "webSearch"),
      item("other-turn", "reasoning", "turn-2"),
      item("image", "imageGeneration", "turn-2"),
      item("plan", "plan", "turn-2"),
      item("compact", "contextCompaction", "turn-2"),
      item("future", "futureNativeItem", "turn-2"),
      item("final", "agentMessage", "turn-2", { phase: "final", text: "完成" }),
    ],
    {},
  );
  assert.deepEqual(
    units.map((unit) =>
      unit.kind === "work"
        ? unit.entries.map((entry) => entry.item.native_id)
        : unit.entry.item.native_id,
    ),
    [
      "user",
      ["reason", "command"],
      "comment",
      ["search"],
      ["other-turn"],
      "image",
      ["plan", "compact", "future"],
      "final",
    ],
  );
});

test("collapsed work summaries expose failures and counts without mounting raw commands", () => {
  const view = render(
    <Timeline
      {...base}
      items={[
        item("reason"),
        item("cmd", "commandExecution", "turn-1", {
          command: "secretly-long-command --details",
          exitCode: 1,
        }),
        item("tool", "mcpToolCall", "turn-1", {
          error: { message: "tool failed" },
        }),
        item("unknown", "futureNativeItem", "turn-1", {
          nativePayload: "preserved",
        }),
      ]}
    />,
  );
  const group =
    view.container.querySelector<HTMLDetailsElement>(".work-process")!;
  assert.equal(group.open, false);
  assert.ok(screen.getByText("1 次思考 · 2 次工具调用 · 1 项记录"));
  assert.ok(screen.getByText("2 项失败"));
  assert.equal(view.container.querySelectorAll(".tool-card").length, 0);
  assert.equal(screen.queryByText("secretly-long-command --details"), null);
  fireEvent.click(groupToggle(view.container));
  assert.equal(group.open, true);
  assert.equal(view.container.querySelectorAll(".tool-card").length, 4);
  assert.ok(screen.getByText(/"nativePayload": "preserved"/));
});

test("pending reasoning and commands join the tail block and deduplicate native and hub IDs", () => {
  const native = item("native-command", "commandExecution");
  const units = timelineUnits([native], {
    "hub-native-command": {
      id: "native-command",
      kind: "command",
      text: "first output",
    },
    "native-command": {
      id: "native-command",
      kind: "command",
      text: "latest output",
    },
    "pending-reason": {
      id: "pending-reason",
      kind: "reasoning",
      text: "分析中",
    },
    "pending-command": {
      id: "pending-command",
      kind: "command",
      text: "更多输出",
    },
    "pending-message": {
      id: "pending-message",
      kind: "message",
      text: "正在回复",
    },
  });
  assert.equal(units.length, 2);
  assert.equal(units[0].kind, "work");
  if (units[0].kind !== "work") throw new Error("expected a work block");
  assert.equal(units[0].entries.length, 3);
  assert.equal(units[0].entries[0].stream?.text, "latest output");
  assert.equal(units[1].kind, "item");
});

test("open state survives stream updates, persistence and prepended older items", () => {
  const view = render(
    <Timeline
      {...base}
      items={[item("reason")]}
      busy
      streams={{ live: { id: "live", kind: "command", text: "line one" } }}
    />,
  );
  fireEvent.click(groupToggle(view.container));
  const group =
    view.container.querySelector<HTMLDetailsElement>(".work-process")!;
  const command =
    view.container.querySelectorAll<HTMLDetailsElement>(".tool-card")[1];
  fireEvent.click(command.querySelector("summary")!);
  assert.equal(command.open, true);
  view.rerender(
    <Timeline
      {...base}
      items={[item("reason")]}
      busy
      streams={{
        live: { id: "live", kind: "command", text: "line one\nline two" },
      }}
    />,
  );
  assert.equal(view.container.querySelector(".work-process"), group);
  assert.equal(group.open, true);
  assert.equal(command.open, true);
  assert.match(command.textContent || "", /line two/);
  view.rerender(
    <Timeline
      {...base}
      items={[
        item("earlier"),
        item("reason"),
        item("live", "commandExecution", "turn-1", {
          command: "echo done",
          aggregatedOutput: "finished",
        }),
      ]}
    />,
  );
  assert.equal(view.container.querySelector(".work-process"), group);
  assert.equal(group.open, true);
  assert.equal(view.container.querySelectorAll(".tool-card")[2], command);
  assert.equal(command.open, true);
  assert.match(groupToggle(view.container).textContent || "", /工作过程/);
  assert.match(
    groupToggle(view.container).textContent || "",
    /2 次思考 · 1 次工具调用/,
  );
  fireEvent.click(groupToggle(view.container));
  assert.equal(group.open, false);
  fireEvent.click(groupToggle(view.container));
  assert.equal(command.open, true);
});

test("message streams remain visible beside folded work and image outputs remain visible", () => {
  const view = render(
    <Timeline
      {...base}
      items={[
        item("reason"),
        item("image-tool", "mcpToolCall", "turn-1", {
          _assets: [
            {
              id: "picture",
              mime: "image/png",
              name: "result.png",
              size: 1,
              url: "/api/assets/picture",
            },
          ],
        }),
      ]}
      streams={{
        message: {
          id: "live-message",
          kind: "message",
          text: "这是正在流式输出的正文。",
        },
      }}
    />,
  );
  assert.equal(view.container.querySelectorAll(".work-process").length, 1);
  assert.ok(screen.getByText("这是正在流式输出的正文。"));
  assert.ok(screen.getByRole("img", { name: "result.png" }));
  assert.ok(screen.getByText("正在生成"));
});

test("a target reference opens its work block and inner detail before scrolling", async () => {
  const native = item("target-command", "commandExecution", "turn-1", {
    command: "echo target",
    aggregatedOutput: "target output",
  });
  const view = render(<Timeline {...base} items={[native]} />);
  assert.equal(view.container.querySelectorAll(".tool-card").length, 0);
  view.rerender(
    <Timeline {...base} items={[native]} targetItem="hub-target-command" />,
  );
  await waitFor(() => {
    assert.equal(
      view.container.querySelector<HTMLDetailsElement>(".work-process")?.open,
      true,
    );
    assert.equal(
      view.container.querySelector<HTMLDetailsElement>(".tool-card")?.open,
      true,
    );
    assert.ok(
      view.container.querySelector("#item-target-command.referenced-item"),
    );
  });
  fireEvent.click(groupToggle(view.container));
  assert.equal(
    view.container.querySelector<HTMLDetailsElement>(".work-process")?.open,
    false,
  );
  view.rerender(<Timeline {...base} items={[native]} />);
  view.rerender(
    <Timeline {...base} items={[native]} targetItem="hub-target-command" />,
  );
  assert.equal(
    view.container.querySelector<HTMLDetailsElement>(".work-process")?.open,
    true,
  );
});

test("pagination can reveal an older referenced item inside the same stable work block", async () => {
  let loads = 0;
  const current = item("current", "commandExecution");
  const props = {
    ...base,
    targetItem: "older",
    hasMore: true,
    onLoadOlder: () => {
      loads += 1;
    },
  };
  const view = render(<Timeline {...props} items={[current]} />);
  const group =
    view.container.querySelector<HTMLDetailsElement>(".work-process")!;
  assert.ok(screen.getByText("引用位于更早的历史中，可继续加载消息。"));
  fireEvent.click(screen.getByRole("button", { name: "加载更早消息" }));
  assert.equal(loads, 1);
  view.rerender(<Timeline {...props} items={[current]} loadingOlder />);
  assert.ok(screen.getByText("正在定位引用消息…"));
  view.rerender(
    <Timeline {...props} hasMore={false} items={[item("older"), current]} />,
  );
  await waitFor(() => {
    assert.equal(view.container.querySelector(".work-process"), group);
    assert.equal(group.open, true);
    assert.ok(view.container.querySelector("#item-older.referenced-item"));
    assert.equal(
      view.container.querySelector<HTMLDetailsElement>("#item-older .tool-card")
        ?.open,
      true,
    );
  });
  assert.equal(
    screen.queryByText("引用位于更早的历史中，可继续加载消息。"),
    null,
  );
});

test("group expansion preserves explicit full-item loading and cached detail state", async () => {
  const originalFetch = globalThis.fetch;
  let reads = 0;
  globalThis.fetch = async (input) => {
    reads += 1;
    assert.equal(String(input), "/api/threads/thread-1/items/hub-compact");
    return new Response(
      JSON.stringify({
        item: item("compact", "commandExecution", "turn-1", {
          command: "echo complete",
          aggregatedOutput: "complete output",
        }),
      }),
    );
  };
  try {
    const view = render(
      <Timeline
        {...base}
        items={[
          item("compact", "commandExecution", "turn-1", {
            command: "echo preview",
            aggregatedOutput: "preview output",
            _truncated: true,
            _references: [
              {
                kind: "web",
                url: "https://example.com/reference",
                title: "保留的来源",
              },
            ],
          }),
        ]}
      />,
    );
    assert.equal(reads, 0);
    fireEvent.click(groupToggle(view.container));
    assert.equal(reads, 0);
    const inner =
      view.container.querySelector<HTMLDetailsElement>(".tool-card")!;
    assert.equal(inner.open, false);
    fireEvent.click(inner.querySelector("summary")!);
    fireEvent.click(screen.getByRole("button", { name: "查看完整内容" }));
    await screen.findByText(/complete output/);
    assert.equal(reads, 1);
    assert.ok(screen.getByRole("link", { name: /保留的来源/ }));
    fireEvent.click(groupToggle(view.container));
    fireEvent.click(groupToggle(view.container));
    assert.equal(inner.open, true);
    assert.equal(reads, 1);
    fireEvent.click(screen.getByRole("button", { name: "收起完整内容" }));
    assert.ok(screen.getByText(/preview output/));
    fireEvent.click(screen.getByRole("button", { name: "查看完整内容" }));
    await screen.findByText(/complete output/);
    assert.equal(reads, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
