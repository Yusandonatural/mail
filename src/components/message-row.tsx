import Link from "next/link";
import type { ListedMessage } from "@/lib/queries";
import { folderName, isFolder, LANGUAGE_LABELS, type Language } from "@/lib/domain";
import { formatListTime } from "@/lib/time";

export function formatAmount(amount: number | null, currency: string | null): string {
  if (amount === null) return "";
  if (!currency || currency === "JPY") return `¥${amount.toLocaleString("ja-JP")}`;
  return `${amount.toLocaleString("en-US")} ${currency}`;
}

const AVATAR_HUES = [211, 262, 330, 14, 32, 152, 188, 236];

/** 送信者ごとに決まった色の丸いアイコン（頭文字） */
export function Avatar({ name, email }: { name: string; email: string }) {
  let h = 0;
  for (const ch of email.toLowerCase()) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const hue = AVATAR_HUES[h % AVATAR_HUES.length];
  const initial = (name.replace(/^["'\s]+/, "")[0] ?? email[0] ?? "?").toUpperCase();
  return (
    <span className="avatar" style={{ "--hue": hue } as React.CSSProperties} aria-hidden="true">
      {initial}
    </span>
  );
}

/**
 * 受信箱の一覧を LINE のトーク一覧のように出す行。大きめのアイコン・名前・時刻、
 * その下に最新のメールの要約（2行まで）と、まだ返していないメールの数の丸いバッジ。
 * 開くとチャット表示のやり取りと返信の下書き。
 */
export function TalkRowView({
  m,
  keiri,
  showFolder,
  back,
  now,
}: {
  m: ListedMessage;
  keiri: boolean;
  showFolder: boolean;
  back: string;
  now?: Date;
}) {
  const open = m.threadOpen || (m.needsReply && (m.status === "new" || m.status === "draft_ready"));
  const draft = m.threadDraft || m.status === "draft_ready";
  const urgent = m.threadUrgent || (open && m.urgency === "high");
  const unread = m.threadUnread || m.unread;
  const sender = m.fromName || m.fromEmail;
  const pending = open ? Math.max(1, m.threadOpenCount) : 0;
  return (
    <div className={["row-line", "talk-line", unread ? "is-unread" : ""].filter(Boolean).join(" ")}>
      <label className="pick" title="選択（x）">
        <Avatar name={sender} email={m.fromEmail} />
        <input type="checkbox" name="sel" value={m.id} aria-label={`${sender}「${m.subject}」を選択`} />
      </label>
      <Link href={`/m/${m.id}?back=${encodeURIComponent(back)}`} className={["row", "talk", unread ? "unread" : ""].filter(Boolean).join(" ")}>
        <div className="row-top">
          <span className="who">{sender}</span>
          {showFolder && isFolder(m.folder) ? <span className={`talk-folder f-${m.folder}`}>{folderName(m.folder)}</span> : null}
          {keiri && m.amount !== null ? <span className="amount">{formatAmount(m.amount, m.currency)}</span> : null}
          <span className="when">{formatListTime(m.receivedAt, now)}</span>
        </div>
        <div className="talk-bottom">
          <div className="talk-preview">
            {urgent ? <span className="talk-tag high">至急</span> : null}
            {draft ? <span className="talk-tag draft">下書きあり</span> : null}
            {m.needsReview ? <span className="talk-tag review">要確認</span> : null}
            {m.suggestConfirm ? <span className="talk-tag draft">確定の提案</span> : null}
            {m.hasDates ? <span className="talk-tag date">日程あり</span> : null}
            {keiri && m.dueDate ? <span className="talk-tag date">期限 {m.dueDate}</span> : null}
            {m.freeeSent ? <span className="talk-tag draft">freee済</span> : null}
            {m.language !== "ja" ? <span className="talk-tag">{LANGUAGE_LABELS[m.language as Language] ?? m.language}</span> : null}
            {m.hasAttachments ? <span className="talk-clip" aria-label="添付あり">📎</span> : null}
            {m.summary || m.subject || "(件名なし)"}
          </div>
          {pending ? (
            <span className="talk-badge" title="まだ返信していないメール" aria-label={`未返信 ${pending}件`}>
              {pending}
            </span>
          ) : null}
        </div>
      </Link>
      <div className="quick">
        <button type="submit" name="only" value={`spam:${m.id}`} data-spam title="迷惑メールにする（!）">
          迷惑
        </button>
        <button type="submit" name="only" value={`trash:${m.id}`} data-trash title="ゴミ箱へ（#）">
          削除
        </button>
      </div>
    </div>
  );
}
