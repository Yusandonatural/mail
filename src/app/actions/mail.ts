"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { and, desc, eq, inArray } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { contacts, drafts, messages, rules, type MessageRow, type User } from "@/lib/db/schema";
import { audit } from "@/lib/audit";
import { BLOCK_RULE, folderLabelName, isFolder, STATUS_LABELS } from "@/lib/domain";
import { canSeeFolder, canSeeMessage, isAdmin } from "@/lib/access";
import { matchSenderRule, type SenderRule } from "@/lib/classify/stage1";
import { generateDraft, saveDraftText } from "@/lib/drafts";
import { LabelResolver } from "@/lib/labels";
import { buildMime, replySubject } from "@/lib/mail/mime";
import { parseMessage } from "@/lib/mail/parse";
import { hasPlaceholders } from "@/lib/placeholders";
import { closeForColleagues, processMessage } from "@/lib/pipeline";
import { draftDeps, mailFor, pipelineDeps } from "@/lib/services";
import { getSetting } from "@/lib/settings";
import { bodyHash } from "@/lib/crypto";
import { requireUser } from "@/lib/session";
import { overwritableRules, safeBack, threadRowsOf } from "@/lib/queries";
import { errorResult, ownMessage, type ActionResult } from "./common";
import { prepareChatReply, type ChatReplyInput } from "@/lib/chat-send";

/**
 * 担当者が新しいルールを書いてよいパターンか。同じ種類・同じパターンのルール（overwritableRules）だけでなく、
 * 今そのパターンに効いているルールも見る。経理などへのドメインのルールがある送信者に、送信者のルールや
 * サブドメインのルールを足すと、そちらが優先されて見られないメールを自分のフォルダへ流し込めてしまうため。
 */
async function writableRulePatterns(user: User, kind: "sender" | "domain", patterns: string[]): Promise<Set<string>> {
  const db = await getDb();
  const allowed = await overwritableRules(db, user, kind, patterns);
  if (isAdmin(user)) return allowed;
  const all: SenderRule[] = (await db.select().from(rules)).map((r) => ({
    kind: r.kind as SenderRule["kind"],
    pattern: r.pattern,
    folder: r.folder,
  }));
  // ドメインのルールは、そのドメインの送信者ごとのルールより弱いので、ドメインのルールどうしで比べる
  const candidates = kind === "sender" ? all : all.filter((r) => r.kind === "domain");
  return new Set(
    [...allowed].filter((p) => {
      const current = matchSenderRule(kind === "sender" ? p : `x@${p}`, candidates);
      return !current || canSeeFolder(user, current.folder);
    }),
  );
}

/** フォルダを直す。「今後もこの送信者／ドメインは」を選べば学習ルールとして保存する（仕様書 4章） */
export async function moveFolder(formData: FormData): Promise<void> {
  const rowId = Number(formData.get("rowId"));
  const folder = String(formData.get("folder"));
  const remember = String(formData.get("remember") ?? "");
  if (!isFolder(folder)) throw new Error("フォルダが正しくありません");
  const { user, row } = await ownMessage(rowId);
  // 画面の選択肢は見られるフォルダだけ。見られないフォルダ（経理など）への移動やルール作成はさせない
  if (!canSeeFolder(user, folder)) throw new Error("このフォルダには移動できません");
  const pattern =
    remember === "sender" ? row.fromEmail : remember === "domain" ? row.fromEmail.slice(row.fromEmail.indexOf("@") + 1) : null;
  const db = await getDb();
  // ルールは全員の受信箱に効く。見られないフォルダ（経理など）や迷惑メールへのルールを担当者が書き換えて、
  // 自分の見られるフォルダへ流し込めないようにする
  // 本番では投げたエラーの文言が画面に出ないので、メール画面に戻して上の帯で知らせる
  if (pattern && !(await writableRulePatterns(user, remember as "sender" | "domain", [pattern])).has(pattern)) {
    redirect(
      withNotice(
        `/m/${row.id}`,
        "この送信者には管理者が決めた振り分けルールがあるため、「今後も」のルールは変えられません。管理者に依頼してください（フォルダも移していません）",
      ),
    );
  }
  const mail = mailFor(user);
  const labels = new LabelResolver(mail);

  const remove: string[] = [];
  if (row.folder !== folder) {
    const old = await labels.existingId(folderLabelName(row.folder as never));
    if (old) remove.push(old);
  }
  const review = await labels.existingId(STATUS_LABELS.needsReview);
  if (review) remove.push(review);
  await mail.modifyMessage(row.gmailMessageId, [await labels.folderId(folder)], remove);
  await db
    .update(messages)
    .set({
      folder,
      category: folder === "personal" ? row.category : folder,
      secondaryFolders: row.secondaryFolders.filter((f) => f !== folder),
      needsReview: false,
      source: "manual",
    })
    .where(eq(messages.id, row.id));
  await audit(db, user.id, "folder_moved", row.gmailMessageId, { from: row.folder, to: folder });

  if (pattern) {
    await db
      .insert(rules)
      .values({ kind: remember, pattern, folder, createdBy: user.id })
      .onConflictDoUpdate({ target: [rules.kind, rules.pattern], set: { folder } });
    await audit(db, user.id, "rule_created", pattern, { kind: remember, folder });
  }
  // フォルダの件数が変わるので、一覧と左の件数も更新する
  revalidatePath("/", "layout");
}

export async function markReviewed(formData: FormData): Promise<void> {
  const { user, row } = await ownMessage(Number(formData.get("rowId")));
  const db = await getDb();
  const mail = mailFor(user);
  const review = await new LabelResolver(mail).existingId(STATUS_LABELS.needsReview);
  if (review) await mail.modifyMessage(row.gmailMessageId, [], [review]);
  // 人が確かめた振り分けなので、「分類し直す」で動かさない
  await db.update(messages).set({ needsReview: false, source: "manual" }).where(eq(messages.id, row.id));
  revalidatePath("/", "layout");
}

export async function generateDraftAction(
  rowId: number,
  instruction: string | null,
  withSlots = false,
): Promise<ActionResult> {
  try {
    // 指示はプロンプトにそのまま入るので、型と長さを確かめる（Claude の利用料が膨らまないように）
    if (instruction !== null && typeof instruction !== "string") return { ok: false, error: "指示が正しくありません" };
    if (instruction && instruction.length > 4000) return { ok: false, error: "指示は 4000 文字までにしてください" };
    const { user, row } = await ownMessage(rowId);
    const db = await getDb();
    const r = await generateDraft(draftDeps(db, user), user, row.gmailThreadId, row.gmailMessageId, {
      generatedBy: "manual",
      instruction: instruction?.trim() || null,
      withSlots: withSlots === true,
    });
    if (r.kind === "skipped") return { ok: false, error: r.reason };
    await audit(db, user.id, "draft_generated", row.gmailThreadId, { instruction, kind: r.kind });
    revalidatePath(`/m/${row.id}`);
    return { ok: true };
  } catch (err) {
    return errorResult(err);
  }
}

/** Claude を使わず、署名だけ入った空の返信下書きを作る（手で書く） */
export async function emptyReplyAction(rowId: number): Promise<ActionResult> {
  try {
    const { user, row } = await ownMessage(rowId);
    const db = await getDb();
    const mail = mailFor(user);
    const target = parseMessage(await mail.getMessage(row.gmailMessageId));
    const to = target.replyTo ?? target.from;
    if (!to) return { ok: false, error: "返信先のアドレスが見つかりません" };
    const sigs = await getSetting(db, "signatures");
    const text = `\n\n${row.language === "ja" ? sigs.ja : sigs.en}`;
    const raw = buildMime({
      to: [to],
      subject: replySubject(target.subject),
      text,
      inReplyTo: target.messageIdHeader,
      references: target.references,
    });
    const ref = await mail.createDraft(raw, row.gmailThreadId);
    await db.insert(drafts).values({
      userId: user.id,
      gmailThreadId: row.gmailThreadId,
      replyToMessageId: row.gmailMessageId,
      gmailDraftId: ref.draftId,
      bodyHash: bodyHash(text),
      notes: "手で書く下書き",
      generatedBy: "manual",
    });
    revalidatePath(`/m/${row.id}`);
    return { ok: true };
  } catch (err) {
    return errorResult(err);
  }
}

async function ownDraft(draftRowId: number) {
  const user = await requireUser();
  const db = await getDb();
  const d = (
    await db
      .select()
      .from(drafts)
      .where(and(eq(drafts.id, draftRowId), eq(drafts.userId, user.id)))
      .limit(1)
  )[0];
  if (!d) throw new Error("下書きが見つかりません");
  return { user, db, d };
}

export async function saveDraftAction(draftRowId: number, text: string): Promise<ActionResult> {
  try {
    const { user, db, d } = await ownDraft(draftRowId);
    await saveDraftText(mailFor(user), d.gmailDraftId, d.gmailThreadId, text);
    await audit(db, user.id, "draft_saved", d.gmailThreadId);
    return { ok: true };
  } catch (err) {
    return errorResult(err);
  }
}

/**
 * 送信の準備：本文を Gmail の下書きに保存し、【要確認】が残っていないことを確かめる。
 * 送信そのものはブラウザが本人のトークンで行う（サーバーは送信しない）。
 */
export async function prepareSendAction(
  draftRowId: number,
  text: string,
): Promise<ActionResult<{ gmailDraftId: string; email: string }>> {
  try {
    if (hasPlaceholders(text)) return { ok: false, error: "【要確認】が残っています。全て埋めてから送信してください" };
    const { user, d } = await ownDraft(draftRowId);
    await saveDraftText(mailFor(user), d.gmailDraftId, d.gmailThreadId, text);
    return { ok: true, data: { gmailDraftId: d.gmailDraftId, email: user.email } };
  } catch (err) {
    return errorResult(err);
  }
}

/**
 * チャット画面の返信：本文にヘッダー・フッター・署名を付けて Gmail に下書きを作る（送信はブラウザが行う）。
 * 送信できたら markSentAction(draftRowId) で記録する。
 */
export async function prepareChatReplyAction(
  rowId: number,
  input: ChatReplyInput,
): Promise<ActionResult<{ gmailDraftId: string; email: string; draftRowId: number }>> {
  try {
    const { user, row } = await ownMessage(rowId);
    const db = await getDb();
    const r = await prepareChatReply({ db, mail: mailFor(user) }, user, row, {
      body: String(input?.body ?? ""),
      name: String(input?.name ?? ""),
      lang: input?.lang === "ja" ? "ja" : "en",
      draftRowId: typeof input?.draftRowId === "number" ? input.draftRowId : null,
    });
    if (!r.ok) return r;
    return { ok: true, data: { gmailDraftId: r.gmailDraftId, email: user.email, draftRowId: r.draftRowId } };
  } catch (err) {
    return errorResult(err);
  }
}

export async function markSentAction(draftRowId: number): Promise<ActionResult> {
  try {
    const { user, db, d } = await ownDraft(draftRowId);
    await db.update(drafts).set({ status: "sent" }).where(eq(drafts.id, d.id));
    const mail = mailFor(user);
    // チャットの返信欄から送ったときは、Claude が作った（アプリの）下書きが Gmail の下書きに残るので片付ける。
    // Gmail の画面や Claude のスキルで人が作った下書き（gmail）は消さない
    if (d.generatedBy === "chat") {
      const leftovers = await db
        .select()
        .from(drafts)
        .where(and(eq(drafts.userId, user.id), eq(drafts.gmailThreadId, d.gmailThreadId), eq(drafts.status, "ready")));
      for (const o of leftovers) {
        if (o.generatedBy === "gmail") continue;
        await mail.deleteDraft(o.gmailDraftId).catch((e) => console.error("delete leftover draft failed", e));
      }
    }
    // 同じスレッドの他の案は役目を終えたので閉じる
    await db
      .update(drafts)
      .set({ status: "discarded" })
      .where(and(eq(drafts.userId, user.id), eq(drafts.gmailThreadId, d.gmailThreadId), eq(drafts.status, "ready")));
    await db
      .update(messages)
      .set({ status: "replied", needsReply: false })
      .where(
        and(
          eq(messages.userId, user.id),
          eq(messages.gmailThreadId, d.gmailThreadId),
          inArray(messages.status, ["new", "draft_ready"]),
        ),
      );
    const labels = new LabelResolver(mail);
    const remove = (
      await Promise.all([labels.existingId(STATUS_LABELS.needsReply), labels.existingId(STATUS_LABELS.draftReady)])
    ).filter((x): x is string => Boolean(x));
    await mail.modifyThread(d.gmailThreadId, [await labels.statusId("done")], remove);
    // グループ宛てで他の人の受信箱にも届いている同じメールも対応済にする（その人の Gmail のラベルはジョブで外す）
    await closeForColleagues(db, user, d.gmailThreadId);
    await audit(db, user.id, "mail_sent", d.gmailThreadId, { draftId: d.gmailDraftId });
    return { ok: true };
  } catch (err) {
    return errorResult(err);
  }
}

export type RemoveKind = "archive" | "spam" | "trash";

function isRemoveKind(v: unknown): v is RemoveKind {
  return v === "archive" || v === "spam" || v === "trash";
}

/**
 * アーカイブ・迷惑メール・ゴミ箱。Gmail 側を先に変え、成功した行だけアプリの一覧から外す。
 * ゴミ箱と迷惑メールは Gmail で30日間は元に戻せる。
 */
async function removeRows(user: User, rows: MessageRow[], kind: RemoveKind): Promise<number[]> {
  const db = await getDb();
  const mail = mailFor(user);
  const labels = new LabelResolver(mail);
  const done = kind === "archive" ? await labels.statusId("done") : null;
  // アーカイブしたメールは要返信でなくなるので、Gmail の「要返信」「下書きあり」も外す（DB と揃える）
  const stale =
    kind === "archive"
      ? (
          await Promise.all([labels.existingId(STATUS_LABELS.needsReply), labels.existingId(STATUS_LABELS.draftReady)])
        ).filter((x): x is string => Boolean(x))
      : [];
  const ok: number[] = [];
  for (const row of rows) {
    try {
      if (kind === "spam") await mail.modifyMessage(row.gmailMessageId, ["SPAM"], ["INBOX", "UNREAD"]);
      else if (kind === "trash") await mail.trashMessage(row.gmailMessageId);
      else await mail.modifyMessage(row.gmailMessageId, [done!], ["INBOX", ...stale]);
      ok.push(row.id);
    } catch (err) {
      if (rows.length === 1) throw err;
      console.error(`${kind} failed`, row.gmailMessageId, err);
    }
  }
  if (!ok.length) return [];
  await db
    .update(messages)
    .set({ status: kind === "archive" ? "archived" : "skipped", needsReply: false, unread: false })
    .where(inArray(messages.id, ok));
  const action = kind === "spam" ? "spam" : kind === "trash" ? "trashed" : "archived";
  for (const row of rows.filter((r) => ok.includes(r.id))) await audit(db, user.id, action, row.gmailMessageId);
  return ok;
}

/** 選んだ行（スレッド）のうち、スレッドのメールを1通以上外せたものの数 */
function removedThreads(selected: MessageRow[], expanded: MessageRow[], ok: number[]): number {
  const done = new Set(expanded.filter((r) => ok.includes(r.id)).map((r) => r.gmailThreadId));
  return new Set(selected.filter((r) => done.has(r.gmailThreadId)).map((r) => r.gmailThreadId)).size;
}

/** 迷惑メールにした送信者を、今後は届いた時点で迷惑メールへ移すルールにする。自社のアドレスは対象外 */
async function blockSenders(user: User, rows: MessageRow[]): Promise<number> {
  const db = await getDb();
  const own = user.email.slice(user.email.indexOf("@") + 1).toLowerCase();
  const candidates = [...new Set(rows.map((r) => r.fromEmail.toLowerCase()))].filter(
    (e) => e.includes("@") && e.slice(e.indexOf("@") + 1) !== own,
  );
  // 見られないフォルダ（経理など）へのルールがある送信者は、担当者が全員分を迷惑メールにはできない
  const allowed = await writableRulePatterns(user, "sender", candidates);
  const senders = candidates.filter((e) => allowed.has(e));
  for (const pattern of senders) {
    await db
      .insert(rules)
      .values({ kind: "sender", pattern, folder: BLOCK_RULE, createdBy: user.id })
      .onConflictDoUpdate({ target: [rules.kind, rules.pattern], set: { folder: BLOCK_RULE } });
    await audit(db, user.id, "rule_created", pattern, { kind: "sender", folder: BLOCK_RULE });
  }
  return senders.length;
}

export async function archiveAction(formData: FormData): Promise<void> {
  const { user, row } = await ownMessage(Number(formData.get("rowId")));
  const kind = String(formData.get("kind"));
  if (!isRemoveKind(kind)) throw new Error("操作が正しくありません");
  // メール画面はスレッド全体を見せているので、スレッドごと外す
  const thread = await threadRowsOf(await getDb(), user, [row]);
  const ok = await removeRows(user, thread.length ? thread : [row], kind);
  if (!ok.length) throw new Error(`${REMOVE_WORDS[kind]}にできませんでした。もう一度お試しください`);
  if (kind === "spam" && formData.get("block")) await blockSenders(user, [row]);
  revalidatePath("/", "layout");
  redirect(safeBack(String(formData.get("back") ?? "")));
}

async function ownRows(user: User, ids: number[]): Promise<MessageRow[]> {
  if (!ids.length) return [];
  const db = await getDb();
  const rows = await db
    .select()
    .from(messages)
    .where(and(eq(messages.userId, user.id), inArray(messages.id, ids)));
  return rows.filter((r) => canSeeMessage(user, r));
}

function withNotice(back: string, notice: string): string {
  const url = new URL(back, "http://x");
  url.searchParams.set("notice", notice);
  return `${url.pathname}${url.search}`;
}

const REMOVE_WORDS: Record<RemoveKind, string> = { archive: "アーカイブ", spam: "迷惑メール", trash: "ゴミ箱" };

/**
 * 一覧でチェックしたメールをまとめて迷惑メール／ゴミ箱／アーカイブにする。
 * 行の × ボタン（1通だけ）もここに来る。
 */
export async function bulkRemoveAction(formData: FormData): Promise<void> {
  const user = await requireUser();
  // 行のボタンは "spam:123" のように操作と行をまとめて送る
  const only = String(formData.get("only") ?? "");
  const [kind, ...picked] = only ? only.split(":") : [String(formData.get("kind")), ...formData.getAll("sel").map(String)];
  if (!isRemoveKind(kind)) throw new Error("操作が正しくありません");
  const ids = picked
    .map(Number)
    .filter((n) => Number.isInteger(n) && n > 0)
    .slice(0, 200);
  const back = safeBack(String(formData.get("back") ?? ""));
  const rows = await ownRows(user, ids);
  if (!rows.length) redirect(back);
  // 一覧の行はスレッドの最新の1通なので、同じスレッドの古いメールもまとめて外す（残すと一覧に出直す）
  const expanded = await threadRowsOf(await getDb(), user, rows);
  const ok = await removeRows(user, expanded, kind);
  const n = removedThreads(rows, expanded, ok);
  const blocked = kind === "spam" && formData.get("block") ? await blockSenders(user, rows) : 0;
  revalidatePath("/", "layout");
  const failed = new Set(rows.map((r) => r.gmailThreadId)).size - n;
  redirect(
    withNotice(
      back,
      `${n}件を${REMOVE_WORDS[kind]}にしました` +
        (blocked ? `（${blocked}件の送信者は今後も自動で迷惑メールへ）` : "") +
        (failed ? `。${failed}件は失敗しました` : "") +
        (kind === "archive" ? "" : "。間違えたときは Gmail の「ゴミ箱」「迷惑メール」から30日以内なら戻せます"),
    ),
  );
}

export async function saveContactAction(formData: FormData): Promise<void> {
  const user = await requireUser();
  const db = await getDb();
  const email = String(formData.get("email")).toLowerCase();
  // メモは下書きの材料になるので、その相手からのメールを見られる人だけが書ける
  const visible = (
    await db.select().from(messages).where(and(eq(messages.userId, user.id), eq(messages.fromEmail, email))).limit(20)
  ).some((r) => canSeeMessage(user, r));
  if (!visible) throw new Error("この相手のメモは編集できません");
  const values = {
    notes: String(formData.get("notes") ?? ""),
    organization: String(formData.get("organization") ?? "") || null,
    relationship: String(formData.get("relationship") ?? "") || null,
  };
  await db
    .insert(contacts)
    .values({ email, ...values })
    .onConflictDoUpdate({ target: contacts.email, set: { ...values, updatedAt: new Date() } });
  await audit(db, user.id, "settings_changed", `contact:${email}`);
  const back = String(formData.get("back") ?? "");
  if (back.startsWith("/")) revalidatePath(back.split("?")[0]);
}

/** 検索で見つけた、まだ分類していないメールを取り込む */
export async function importMessageAction(formData: FormData): Promise<void> {
  const user = await requireUser();
  const db = await getDb();
  const id = String(formData.get("gmailMessageId"));
  const back = String(formData.get("back") ?? "");
  const searchBack = back.startsWith("/search") ? back : "/search";
  const result = await processMessage(pipelineDeps(db, user), user, id);
  const row = (
    await db
      .select()
      .from(messages)
      .where(and(eq(messages.userId, user.id), eq(messages.gmailMessageId, id)))
      .limit(1)
  )[0];
  if (row) {
    // 見られないフォルダ（経理など）に分類されたときは開けない（開くと「見つかりません」になる）
    if (canSeeMessage(user, row)) redirect(`/m/${row.id}`);
    redirect(withNotice(searchBack, "このメールは見られないフォルダに振り分けられたため、開けません"));
  }
  // 自分が送ったメールは一覧の行にならない。同じスレッドに取り込み済みのメールがあれば、そのメール画面を開く
  if (result.kind === "reply_recorded") {
    const thread = (
      await db
        .select()
        .from(messages)
        .where(and(eq(messages.userId, user.id), eq(messages.gmailThreadId, result.threadId)))
        .orderBy(desc(messages.receivedAt))
    ).filter((r) => canSeeMessage(user, r));
    if (thread[0]) redirect(`/m/${thread[0].id}`);
  }
  redirect(
    withNotice(
      searchBack,
      result.kind === "reply_recorded"
        ? "送信済みのメールは一覧に取り込みません（返信したスレッドは対応済みにしました）"
        : "このメールは一覧に取り込む対象ではありません（迷惑メール・ゴミ箱・下書きなど）",
    ),
  );
}

/**
 * 開いたメールを既読にする。一覧はスレッドごとに1行なので、同じスレッドのメールをまとめて既読にする。
 * アプリの一覧・左の件数と、Gmail 側の未読の両方を更新する。
 * Gmail への反映に失敗しても、アプリ側は既読にする（次の同期で揃う）。
 */
export async function markReadAction(rowId: number): Promise<void> {
  const { user, row } = await ownMessage(rowId);
  const db = await getDb();
  const changed = await db
    .update(messages)
    .set({ unread: false })
    .where(and(eq(messages.userId, user.id), eq(messages.gmailThreadId, row.gmailThreadId), eq(messages.unread, true)))
    .returning({ id: messages.id });
  if (!changed.length) return;
  try {
    await mailFor(user).modifyThread(row.gmailThreadId, [], ["UNREAD"]);
  } catch (err) {
    console.error("mark read in Gmail failed", row.gmailThreadId, err);
  }
  revalidatePath("/", "layout");
}
