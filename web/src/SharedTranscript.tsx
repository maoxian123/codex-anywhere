import { memo, useState } from "react";
import { SquareTerminal, UserRound } from "lucide-react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

export type SharedMessage = {
  role: "user" | "assistant";
  text: string;
};

// No links, external resources, inline styles or form controls in shared prose.
// GFM generates checkboxes and aligned table cells even with HTML disabled.
const components: Components = {
  a: ({ children }) => <span>{children}</span>,
  img: ({ alt }) => (
    <span className="shared-note">[图片{alt ? " · " + alt : ""}]</span>
  ),
  input: ({ checked }) => <span>{checked ? "☑" : "☐"}</span>,
  table: ({ children }) => (
    <div className="shared-table">
      <table>{children}</table>
    </div>
  ),
  th: ({ children }) => <th>{children}</th>,
  td: ({ children }) => <td>{children}</td>,
};

const Answer = memo(function Answer({ text }: { text: string }) {
  return (
    <div className="shared-prose">
      <Markdown
        skipHtml
        remarkPlugins={[remarkGfm]}
        components={components}
        urlTransform={() => ""}
      >
        {text}
      </Markdown>
    </div>
  );
});

function Message({
  message,
  index,
  checked,
  onToggle,
}: {
  message: SharedMessage;
  index: number;
  checked: boolean;
  onToggle?: (index: number) => void;
}) {
  const [raw, setRaw] = useState(false);
  const isUser = message.role === "user";
  const name = isUser ? "用户" : "Codex";
  const Icon = isUser ? UserRound : SquareTerminal;
  return (
    <article
      className="shared-message"
      data-role={message.role}
      data-selected={checked}
    >
      <div className="shared-byline">
        <label>
          {onToggle && (
            <input
              type="checkbox"
              aria-label={`分享第 ${index + 1} 条消息（${name}）`}
              checked={checked}
              onChange={() => onToggle(index)}
            />
          )}
          <Icon size={17} aria-hidden="true" />
          {name}
        </label>
        {onToggle && !isUser && (
          <button type="button" onClick={() => setRaw(!raw)}>
            {raw ? "查看排版" : "查看原文"}
          </button>
        )}
      </div>
      {isUser || raw ? (
        <div className="shared-plain">{message.text}</div>
      ) : (
        <Answer text={message.text} />
      )}
    </article>
  );
}

export function SharedTranscript({
  messages,
  selected,
  onToggle,
}: {
  messages: readonly SharedMessage[];
  selected?: ReadonlySet<number>;
  onToggle?: (index: number) => void;
}) {
  return (
    <section className="shared-transcript" aria-label="对话内容">
      {messages.map((message, index) => (
        <Message
          key={index}
          message={message}
          index={index}
          checked={selected?.has(index) ?? true}
          onToggle={onToggle}
        />
      ))}
    </section>
  );
}
