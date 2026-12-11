"use client";

import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { composeChatReply, type ChatReplyLang } from "@/lib/chat-reply";
import type { ReplyTemplate } from "@/lib/db/seed";
import { findPlaceholders } from "@/lib/placeholders";
import { generateDraftAction, markSentAction, prepareChatReplyAction } from "@/app/actions/mail";
import { SendButton } from "./send-button";

export interface ComposerTexts {
  template: ReplyTemplate;
  signatures: Record<ChatReplyLang, string>;
}

/** Claude が作った返信下書き（宛名・あいさつ・結び・署名を落とした本文） */
export interface ComposerDraft {
  id: number;
  label: string;
  body: string;
  lang: ChatReplyLang;
}

const storageKey = (rowId: number) => `chat-body-${rowId}`;

/**
 * チャット画面の下の返信欄。本文だけを書けば、送るときにヘッダー（宛名とあいさつ）・
 * フッター（結び）・署名を付ける。付けた全文は「送る文面を見る」で確かめられる。
 */
export function ChatComposer({
  rowId,
  clientId,
  userEmail,
  defaultName,
  defaultLang,
  texts,
  aiDrafts = [],
}: {
  rowId: number;
  clientId: string;
  userEmail: string;
  defaultName: string;
  defaultLang: ChatReplyLang;
  texts: ComposerTexts;
  aiDrafts?: ComposerDraft[];
}) {
  const router = useRouter();
  const [body, setBody] = useState("");
  const [name, setName] = useState(defaultName);
  const [lang, setLang] = useState<ChatReplyLang>(defaultLang);
  const [sentNote, setSentNote] = useState(false);
  const [recordError, setRecordError] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  // 送信に失敗したときに作った下書き。送り直すときは同じ下書きを差し替える
  const draftRowId = useRef<number | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const [generating, startGenerate] = useTransition();
  const [aiError, setAiError] = useState<string | null>(null);

  /** Claude の下書きを本文に入れる（書きかけがあれば確かめてから置き換える） */
  const insertDraft = (d: ComposerDraft) => {
    if (body.trim() && body.trim() !== d.body && !window.confirm("書きかけの本文を、Claude の下書きに置き換えますか？")) return;
    setBody(d.body);
    setLang(d.lang);
    setSentNote(false);
    setRecordError(null);
    requestAnimationFrame(() => area.current?.focus());
  };
  const generate = () =>
    startGenerate(async () => {
      setAiError(null);
      const r = await generateDraftAction(rowId, null);
      if (!r.ok) setAiError(r.error ?? "下書きを作れませんでした");
      else router.refresh();
    });

  // 書きかけの本文は、画面を開き直しても消えないよう、このタブにだけ覚えておく
  useEffect(() => {
    try {
      const saved = sessionStorage.getItem(storageKey(rowId));
      if (saved) setBody(saved);
    } catch {
      // 使えない環境では覚えない
    }
  }, [rowId]);
  useEffect(() => {
    try {
      if (body) sessionStorage.setItem(storageKey(rowId), body);
      else sessionStorage.removeItem(storageKey(rowId));
    } catch {
      // 使えない環境では覚えない
    }
    const el = area.current;
    if (el) {
      el.style.height = "auto";
      el.style.height = `${Math.min(el.scrollHeight + 2, 320)}px`;
    }
  }, [body, rowId]);

  // 「Claude に頼む」で作った支払いリンクなどを、本文の末尾に入れる
  useEffect(() => {
    const onInsert = (e: Event) => {
      const text = (e as CustomEvent<string>).detail;
      if (typeof text !== "string" || !text) return;
      setBody((b) => (b.trim() ? `${b.replace(/\s+$/, "")}\n\n${text}` : text));
      area.current?.focus();
      area.current?.scrollIntoView({ block: "center", behavior: "smooth" });
    };
    window.addEventListener("chat-insert", onInsert);
    return () => window.removeEventListener("chat-insert", onInsert);
  }, []);

  const full = useMemo(
    () => composeChatReply({ body, lang, name, template: texts.template, signature: texts.signatures[lang] }),
    [body, lang, name, texts],
  );
  const placeholders = useMemo(() => findPlaceholders(body), [body]);
  const empty = !body.trim();

  return (
    <div className="chat-composer">
      <div className="composer-opts">
        <label className="composer-name">
          <span>宛名</span>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={lang === "ja" ? "ご担当者" : "Sir or Madam"}
            aria-label="宛名"
          />
          {lang === "ja" ? <span className="meta">様</span> : null}
        </label>
        <div className="view-toggle" role="group" aria-label="ヘッダー・フッターの言語">
          {(["ja", "en"] as const).map((l) => (
            <button key={l} type="button" aria-pressed={lang === l} className={lang === l ? "on" : undefined} onClick={() => setLang(l)}>
              {l === "ja" ? "日本語" : "English"}
            </button>
          ))}
        </div>
      </div>
      <div className="composer-ai">
        {aiDrafts.length ? (
          aiDrafts.map((d) => (
            <button key={d.id} type="button" className="ai-insert" onClick={() => insertDraft(d)} title={d.body.slice(0, 200)}>
              ✦ {d.label}を入れる
            </button>
          ))
        ) : (
          <button type="button" className="ai-insert" disabled={generating} onClick={generate}>
            {generating ? "Claude が下書きを作っています…（数十秒）" : "✦ Claude に下書きを作ってもらう"}
          </button>
        )}
        {aiError ? <span className="send-error">{aiError}</span> : null}
      </div>
      <textarea
        ref={area}
        className="composer-text"
        rows={3}
        value={body}
        placeholder={lang === "ja" ? "本文だけ書いてください（宛名・あいさつ・結び・署名は自動で付きます）" : "Write only the message. Greeting, closing and signature are added automatically."}
        aria-label="返信の本文"
        onChange={(e) => {
          setBody(e.target.value);
          setSentNote(false);
          setRecordError(null);
        }}
      />
      <div className="composer-row">
        <details className="composer-preview">
          <summary>送る文面を見る</summary>
          <pre className="composer-full">{full}</pre>
          <p className="meta">ヘッダー・フッターは設定の「返信のヘッダー・フッター」で変えられます。</p>
        </details>
        {placeholders.length ? <span className="send-error">【要確認】が{placeholders.length}か所あります</span> : null}
        {recordError ? (
          <span className="send-error" role="alert">
            {recordError}
          </span>
        ) : null}
        {sentNote ? (
          <span className="sent-ok" role="status">
            <span className="sent-mark" aria-hidden="true">
              ✓
            </span>
            送信しました
          </span>
        ) : null}
        <SendButton
          key={round}
          clientId={clientId}
          email={userEmail}
          disabled={empty || placeholders.length > 0}
          prepare={async () => {
            const r = await prepareChatReplyAction(rowId, { body, name, lang, draftRowId: draftRowId.current });
            if (!r.ok) return r;
            draftRowId.current = r.data?.draftRowId ?? null;
            return { ok: true, data: r.data ? { gmailDraftId: r.data.gmailDraftId, email: r.data.email } : undefined };
          }}
          after={async () => {
            // ここに来たときは相手に届いている。記録に失敗しても本文は消して、二重に送らないようにする
            const id = draftRowId.current;
            draftRowId.current = null;
            const r = id ? await markSentAction(id).catch((e: unknown) => ({ ok: false as const, error: String(e) })) : { ok: true as const };
            setBody("");
            setSentNote(true);
            setRecordError(r.ok ? null : `送信はできました。アプリへの記録だけ失敗しました（${r.error}）。もう一度送らないでください`);
            setRound((n) => n + 1);
            router.refresh();
          }}
        />
      </div>
    </div>
  );
}
