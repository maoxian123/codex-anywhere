import "./test-dom";
import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import ShareDialog from "./ShareDialog";
import { SharedTranscript } from "./SharedTranscript";

const original = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = original;
});

const messages = [
  { role: "user", text: "第一条消息" },
  { role: "assistant", text: "较早的回复" },
  { role: "user", text: "第二条消息" },
  { role: "assistant", text: "**最后的回复**" },
] as const;

test("only the latest exchange is selected by default and the owner can revoke the link", async () => {
  const calls: RequestInit[] = [];
  const token = "1".repeat(32) + "." + "a".repeat(64);
  globalThis.fetch = async (input, init) => {
    assert.equal(input, "/api/threads/demo/share");
    calls.push(init!);
    if (init?.method === "DELETE") return new Response(null, { status: 204 });
    if (init?.method === "POST")
      return Response.json({
        share: { token, title: "展示", count: 3, expires_at: 1999999999 },
      });
    return Response.json({
      share: null,
      messages,
      revision: "rev",
      partial: true,
    });
  };
  render(<ShareDialog threadId="demo" />);
  assert.equal(calls.length, 0);
  fireEvent.click(screen.getByRole("button", { name: "分享对话" }));
  await screen.findByText(/部分历史/);
  const checkboxes = screen.getAllByRole("checkbox") as HTMLInputElement[];
  assert.deepEqual(
    checkboxes.map((x) => x.checked),
    [false, false, true, true],
  );
  fireEvent.click(screen.getByText("全选"));
  fireEvent.click(screen.getByText("取消全选"));
  const generate = screen.getByText("生成只读链接") as HTMLButtonElement;
  assert.equal(generate.disabled, true);
  fireEvent.click(checkboxes[3]);
  fireEvent.click(checkboxes[2]);
  fireEvent.click(checkboxes[0]);
  fireEvent.change(screen.getByLabelText("分享标题"), {
    target: { value: "展示" },
  });
  fireEvent.click(generate);
  const link = await screen.findByRole("link", { name: "查看分享页" });
  assert.equal(
    link.getAttribute("href"),
    window.location.origin + "/share#" + token,
  );
  assert.deepEqual(JSON.parse(String(calls[1].body)), {
    title: "展示",
    days: 7,
    selected: [0, 2, 3],
    revision: "rev",
    previous: null,
  });
  fireEvent.click(screen.getByText("撤销链接"));
  assert.equal(calls.length, 2);
  fireEvent.click(screen.getByText("确认撤销"));
  await screen.findByText(/已撤销分享/);
  assert.equal(calls[2].method, "DELETE");
  assert.deepEqual(JSON.parse(String(calls[2].body)), { token });
  assert.equal(screen.queryByRole("link"), null);
});

test("shared Markdown preserves text and code without navigation, requests or controls", () => {
  const { container } = render(
    <SharedTranscript
      messages={[
        { role: "user", text: "<img src='/api/assets/1'>" },
        {
          role: "assistant",
          text: "[会话](/tasks/secret) ![图](https://example.test/track)\n\n- [x] 任务\n\n`code`\n\n<script>alert(0)</script>",
        },
      ]}
    />,
  );
  assert.equal(container.querySelector("code")?.textContent, "code");
  assert.ok(container.textContent?.includes("会话"));
  assert.equal(
    container.querySelector(
      "a, button, img, iframe, script, form, input, [src], [href]",
    ),
    null,
  );
});

test("a stale preview requires explicit refresh before publishing", async () => {
  let reads = 0;
  globalThis.fetch = async (_, init) => {
    if (init?.method === "POST")
      return Response.json({ error: "对话内容已变化" }, { status: 409 });
    reads++;
    return Response.json({
      share: null,
      messages: reads === 1 ? messages : messages.slice(0, 2),
      revision: "v" + reads,
      partial: false,
    });
  };
  render(<ShareDialog threadId="demo" />);
  fireEvent.click(screen.getByText("分享"));
  fireEvent.click(await screen.findByText("生成只读链接"));
  await screen.findByText("对话内容已变化");
  assert.equal(
    (screen.getByText("生成只读链接") as HTMLButtonElement).disabled,
    true,
  );
  fireEvent.click(screen.getByText("刷新预览"));
  await screen.findByText("已选 2 / 2 条");
  assert.equal(reads, 2);
});
