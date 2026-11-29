import { HtmlFrame } from "@/components/html-frame";
import { Translation } from "@/components/translation";
import { Avatar } from "@/components/message-row";
import { ChatScroll } from "@/components/chat-view";
import type { ParsedMessage } from "@/lib/mail/parse";
import { stripQuoted } from "@/lib/mail/parse";
import { chatText, splitLinks } from "@/lib/mail/chat";
import { isMostlyJapanese } from "@/lib/translate";
import { formatJst, jstDateString } from "@/lib/time";

/** 長い本文は、ここまで出して残りを「続きを読む」にする */
const PREVIEW_CHARS = 700;

function Linked({ text }: { text: string }) {
  return (
    <>
      {splitLinks(text).map((p, i) =>
        p.href ? (
          <a key={i} href={p.href} target="_blank" rel="noreferrer noopener">
            {p.text}
          </a>
        ) : (
          <span key={i}>{p.text}</span>
        ),
      )}
    </>
  );
}

function BubbleText({ text }: { text: string }) {
  if (text.length <= PREVIEW_CHARS) return <Linked text={text} />;
  // 段落の切れ目で区切れるなら、そこで区切る
  const cut = text.lastIndexOf("\n", PREVIEW_CHARS);
  const at = cut > PREVIEW_CHARS / 2 ? cut : PREVIEW_CHARS;
  return (
    <>
      <Linked text={text.slice(0, at)} />
      <details className="bubble-more">
        <summary>続きを読む</summary>
        <Linked text={text.slice(at)} />
      </details>
    </>
  );
}

/**
 * やり取りをチャットのように出す。古い順に上から並べ、相手は左・こちら（送信済み）は右の吹き出し。
 * 吹き出しには新しく書かれた部分だけを出し（引用・署名は落とす）、元のメールは開いて読める。
 */
export function ChatThread({
  thread,
  userEmail,
  rowId,
  currentId,
  showImages,
}: {
  thread: ParsedMessage[];
  userEmail: string;
  rowId: number;
  currentId: string;
  showImages: boolean;
}) {
  let lastDay = "";
  return (
    <ChatScroll>
      {thread.map((m) => {
        const ours = m.labelIds.includes("SENT") || m.from?.email === userEmail;
        const day = jstDateString(m.date);
        const divider = day !== lastDay ? <div className="chat-day">{formatJst(m.date, false)}</div> : null;
        lastDay = day;
        const text = chatText(m.text) || m.text.trim() || "（本文なし）";
        const name = m.from?.name || m.from?.email || "?";
        const time = formatJst(m.date).split(" ")[1];
        return (
          <div key={m.id}>
            {divider}
            <div className={`bubble-row${ours ? " ours" : ""}${m.id === currentId ? " current" : ""}`} id={`msg-${m.id}`}>
              {ours ? null : <Avatar name={name} email={m.from?.email ?? ""} />}
              <div className="bubble-col">
                {ours ? null : <div className="bubble-name">{name}</div>}
                <div className="bubble">
                  <BubbleText text={text} />
                </div>
                {m.attachments.length ? (
                  <div className="bubble-files">
                    {m.attachments.map((a) => (
                      <a
                        key={a.partId}
                        className="file-chip"
                        href={`/api/attachments/${m.id}/${a.partId}${/^(image\/|application\/pdf)/.test(a.mimeType) ? "?inline=1" : ""}`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        📎 {a.filename}
                      </a>
                    ))}
                  </div>
                ) : null}
                {!ours && !isMostlyJapanese(stripQuoted(m.text) || m.text) ? (
                  <div className="bubble-translate">
                    <Translation rowId={rowId} gmailMessageId={m.id} />
                  </div>
                ) : null}
                <div className="bubble-meta">
                  <span>{time}</span>
                  {ours ? <span>送信済み</span> : null}
                  <details className="bubble-full">
                    <summary>元のメール</summary>
                    <div className="bubble-full-body">
                      <div className="meta">
                        {m.from?.email}
                        {m.to.length || m.cc.length ? ` → ${[...m.to, ...m.cc].map((a) => a.email).join(", ")}` : ""}
                        ・{formatJst(m.date)}
                      </div>
                      {m.html ? <HtmlFrame html={m.html} showImages={showImages} /> : <pre className="mail-text">{m.text}</pre>}
                    </div>
                  </details>
                </div>
              </div>
            </div>
          </div>
        );
      })}
    </ChatScroll>
  );
}
