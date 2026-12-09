import { and, eq } from "drizzle-orm";
import type { Db } from "./db";
import { drafts, type MessageRow, type User } from "./db/schema";
import type { MailApi } from "./google/mail-api";
import { buildMime, replySubject } from "./mail/mime";
import { parseMessage, type Address } from "./mail/parse";
import { hasPlaceholders } from "./placeholders";
import { getSetting } from "./settings";
import { bodyHash } from "./crypto";
import { hiddenInThread } from "./queries";
import { businessAddressSet, chooseFrom, pickReplyTarget, replyAddress, signatureFor } from "./drafts";
import { composeChatReply, type ChatReplyLang } from "./chat-reply";

export interface ChatReplyInput {
  body: string;
  name: string;
  lang: ChatReplyLang;
  /** 前に送ろうとして作った下書き（送信に失敗したとき）。あれば作り直さずに差し替える */
  draftRowId?: number | null;
}

export type ChatReplyResult =
  | { ok: true; draftRowId: number; gmailDraftId: string; text: string }
  | { ok: false; error: string };

/**
 * チャット画面で書いた本文に、ヘッダー・フッター・署名を付けて、スレッドへの返信の下書きを Gmail に作る。
 * 送信はブラウザが drafts.send で行う（サーバーは送らない）。
 */
export async function prepareChatReply(
  deps: { db: Db; mail: MailApi },
  user: User,
  row: MessageRow,
  input: ChatReplyInput,
): Promise<ChatReplyResult> {
  const { db, mail } = deps;
  const body = input.body.replace(/\r\n?/g, "\n").trim();
  if (!body) return { ok: false, error: "本文を書いてください" };
  if (body.length > 20_000) return { ok: false, error: "本文が長すぎます" };
  if (hasPlaceholders(body)) return { ok: false, error: "【要確認】が残っています。埋めてから送信してください" };
  const lang: ChatReplyLang = input.lang === "ja" ? "ja" : "en";

  const thread = await mail.getThread(row.gmailThreadId);
  const hidden = await hiddenInThread(db, user, row.gmailThreadId);
  const parsed = (thread.messages ?? []).map(parseMessage).filter((m) => !m.labelIds.includes("DRAFT") && !hidden.has(m.id));
  const businessAddresses = await businessAddressSet(db);
  const { target } = pickReplyTarget(parsed, user, businessAddresses, row.gmailMessageId);
  if (!target) return { ok: false, error: "返信する相手のメールがありません" };
  const to = replyAddress(target);
  const sendAs = await mail.sendAsAddresses().catch(() => [] as Address[]);
  const from = chooseFrom(target, sendAs, businessAddresses);
  const [signatures, template] = await Promise.all([getSetting(db, "signatures"), getSetting(db, "replyTemplate")]);
  const text = composeChatReply({
    body,
    lang,
    name: input.name.slice(0, 100),
    template,
    signature: signatureFor(signatures, from, lang),
  });
  const raw = buildMime({
    from,
    to: [to],
    subject: replySubject(target.subject),
    text,
    inReplyTo: target.messageIdHeader,
    references: target.references,
  });

  // 送信に失敗して送り直すときは、前に作った下書きを差し替える（下書きが増えないように）
  if (input.draftRowId) {
    const prev = (
      await db
        .select()
        .from(drafts)
        .where(
          and(
            eq(drafts.id, input.draftRowId),
            eq(drafts.userId, user.id),
            eq(drafts.gmailThreadId, row.gmailThreadId),
            eq(drafts.status, "ready"),
            eq(drafts.generatedBy, "chat"),
          ),
        )
        .limit(1)
    )[0];
    if (prev && (await mail.getDraft(prev.gmailDraftId))) {
      await mail.updateDraft(prev.gmailDraftId, raw, row.gmailThreadId);
      await db.update(drafts).set({ bodyHash: bodyHash(text), replyToMessageId: target.id }).where(eq(drafts.id, prev.id));
      return { ok: true, draftRowId: prev.id, gmailDraftId: prev.gmailDraftId, text };
    }
  }
  const ref = await mail.createDraft(raw, row.gmailThreadId);
  const [created] = await db
    .insert(drafts)
    .values({
      userId: user.id,
      gmailThreadId: row.gmailThreadId,
      replyToMessageId: target.id,
      gmailDraftId: ref.draftId,
      bodyHash: bodyHash(text),
      notes: "チャットから返信",
      generatedBy: "chat",
    })
    .returning();
  return { ok: true, draftRowId: created.id, gmailDraftId: ref.draftId, text };
}
