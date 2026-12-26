import { and, desc, eq, inArray, ne } from "drizzle-orm";
import type { Db } from "./db";
import { contacts, drafts, messages, playbooks, type DraftRow, type User } from "./db/schema";
import type { DraftWriter, ThreadMessageForDraft } from "./claude/drafter";
import { isCategory, LANGUAGES, type Language } from "./domain";
import type { CalendarApi, CalendarEvent, Interval } from "./google/calendar-api";
import type { MailApi } from "./google/mail-api";
import { LabelResolver } from "./labels";
import { buildMime, replySubject } from "./mail/mime";
import { parseMessage, stripQuoted, type Address, type ParsedMessage } from "./mail/parse";
import { bodyHash } from "./crypto";
import { getSetting } from "./settings";
import type { ReplyLinks, Signatures } from "./db/seed";
import { freeWindows, proposeSlots } from "./slots";
import { addDays, formatJst, fromJst, jstParts, startOfJstDay } from "./time";
import { isMostlyJapanese } from "./translate";
import type { ShopInfo } from "./shopify";
import type { DraftTools } from "./claude/drafter";
import { PermanentJobError } from "./jobs";
import { hiddenInThread } from "./queries";
import { isAdmin } from "./access";

export interface DraftDeps {
  db: Db;
  mail: MailApi;
  drafter: DraftWriter;
  calendar: CalendarApi | null;
  shop: ShopInfo | null;
}

export interface GenerateOptions {
  generatedBy: "auto" | "manual";
  instruction?: string | null;
  /** 空き時間の候補を下書きに入れる */
  withSlots?: boolean;
}

export type GenerateResult =
  | { kind: "created"; draft: DraftRow; alternative: boolean }
  | { kind: "updated"; draft: DraftRow }
  | { kind: "skipped"; reason: string };

/** 2026年11月12日(木) 9:00（年をまたぐ日付を Claude が取り違えないよう年を付ける） */
export function formatJstWithYear(d: Date): string {
  return `${jstParts(d).year}年${formatJst(d)}`;
}

export function draftText(message: ParsedMessage): string {
  return message.text.replace(/\r\n/g, "\n").trim();
}

/** 返信の送信元：相手が送ってきた用途別アドレスが「送信元として使える」ならそれ */
export function chooseFrom(target: ParsedMessage, sendAs: Address[], businessAddresses: Set<string>): Address | null {
  const candidates = [...target.to, ...target.cc].map((a) => a.email.toLowerCase());
  for (const email of candidates) {
    if (!businessAddresses.has(email)) continue;
    const alias = sendAs.find((s) => s.email === email);
    if (alias) return alias;
  }
  return null;
}

export async function latestDraft(db: Db, userId: number, threadId: string): Promise<DraftRow | null> {
  const rows = await db
    .select()
    .from(drafts)
    .where(and(eq(drafts.userId, userId), eq(drafts.gmailThreadId, threadId), eq(drafts.status, "ready")))
    .orderBy(desc(drafts.createdAt), desc(drafts.id))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Gmail で作られた下書き（Claude のスキルや Gmail の画面で作ったもの）をアプリに取り込む。
 * アプリが知っているスレッドの返信下書きだけを対象にし、取り込んだメールは「下書きあり」にする。
 * threadId を渡せばそのスレッドだけ。戻り値は取り込んだ件数。
 */
export async function adoptGmailDrafts(db: Db, mail: MailApi, user: User, threadId?: string): Promise<number> {
  const gmailDrafts = (await mail.listDrafts(200)).filter((d) => !threadId || d.threadId === threadId);
  if (!gmailDrafts.length) return 0;
  const known = new Set(
    (
      await db
        .select({ id: drafts.gmailDraftId })
        .from(drafts)
        .where(and(eq(drafts.userId, user.id), inArray(drafts.gmailDraftId, gmailDrafts.map((d) => d.draftId))))
    ).map((r) => r.id),
  );
  let adopted = 0;
  let labels: LabelResolver | null = null;
  for (const d of gmailDrafts) {
    if (known.has(d.draftId)) continue;
    const rows = await db
      .select()
      .from(messages)
      .where(and(eq(messages.userId, user.id), eq(messages.gmailThreadId, d.threadId), ne(messages.status, "skipped")))
      .orderBy(desc(messages.receivedAt), desc(messages.id))
      .limit(1);
    const row = rows[0];
    if (!row) continue; // 新規作成の下書きや、アプリが扱っていないスレッド
    const current = await mail.getDraft(d.draftId);
    if (!current) continue;
    await db.insert(drafts).values({
      userId: user.id,
      gmailThreadId: d.threadId,
      replyToMessageId: row.gmailMessageId,
      gmailDraftId: d.draftId,
      bodyHash: bodyHash(draftText(parseMessage(current.message))),
      notes: "Gmail で作られた下書きです（Claude のスキルや Gmail の画面で作成）",
      generatedBy: "gmail",
    }).onConflictDoNothing();
    await db
      .update(messages)
      .set({ status: "draft_ready" })
      .where(and(eq(messages.userId, user.id), eq(messages.gmailThreadId, d.threadId), eq(messages.status, "new")));
    labels ??= new LabelResolver(mail);
    await mail.modifyMessage(row.gmailMessageId, [await labels.statusId("draftReady")], []).catch(() => undefined);
    adopted++;
  }
  return adopted;
}

/**
 * カテゴリごとに、返信の下書きに必ず入れる案内。
 * 卸売の問い合わせには卸売ページ、インターン（Learning Tea Program など）の応募には案内ページと WhatsApp
 */
export function replyLinksFor(category: string | null, language: string, links: ReplyLinks): string[] {
  const out: string[] = [];
  if (category === "wholesale") {
    const page = language === "ja" ? links.wholesaleJa : links.wholesaleEn || links.wholesaleJa;
    if (page) out.push(`卸売のご案内ページ（取扱商品・条件・お申し込み）: ${page}`);
    if (links.whatsapp) out.push(`WhatsApp（${links.whatsapp}）: ご質問・ご相談・お見積りは WhatsApp で気軽に連絡してほしい、と案内する`);
  }
  if (category === "intern") {
    if (links.learningProgram) out.push(`Learning Tea Program の案内ページ: ${links.learningProgram}`);
    if (links.whatsapp) {
      out.push(`WhatsApp（${links.whatsapp}）: 質問や面談の日程は WhatsApp でも気軽に連絡してほしい、と案内する`);
    }
  }
  return out;
}

/**
 * カテゴリごとの返信の書き方。卸売（取引の依頼）は、項目ごとに答えず、
 * 卸売のページを案内して「まずは WhatsApp でご連絡を」とする短い返信にする
 */
export function replyStyleFor(category: string | null, links: ReplyLinks): string | null {
  if (category !== "wholesale") return null;
  const page = "卸売のページ";
  const contact = links.whatsapp ? `WhatsApp（${links.whatsapp}）` : "このメールへの返信";
  return [
    "項目ごとには答えない、短い返信にする（全体で6〜10行ほど）。関心・お問い合わせへのお礼（依頼の内容には一言だけ触れてよい）のあと、次の3つの流れを、この順番で分かりやすく案内する（番号付きの短い箇条書きでよい）。",
    `① まず${page}をご覧いただく：取扱商品・条件・お申し込みの流れをまとめてある（ページの URL をそのまま書く）。書く前に search_pages で${page}（「卸」「wholesale」）を確かめ、ページに書かれている内容に沿って一言添えてよい。ページに書かれていない条件は書かない。`,
    `② ご質問・ご相談・お見積りは ${contact} で気軽に連絡してほしい${links.whatsapp ? "（URL をそのまま書く）" : ""}。`,
    `③ 実際に味を確かめていただけるよう、有償のサンプルをお送りできる。サンプルの内容・価格・送り方は ${links.whatsapp ? "WhatsApp" : "ご連絡いただいたとき"}にご案内する、と書く（サンプルの価格や送料は書かない）。`,
    "価格・MOQ・納期・配送など個別の質問には本文で答えず、②の WhatsApp でのご相談にまとめる。そのため【要確認】の空欄は作らない。無償のサンプルは約束しない。",
  ].join("\n");
}

/** 申し込みフォーム（Jotform・Tally・Google フォームなど）の通知の送り元。返信しても相手に届かない */
const FORM_SENDER = /(^|[.@])(no-?reply|noreply|forms?-receipts?-noreply)\b|@(jotform\.com|tally\.so|typeform\.com)$/i;

/**
 * 返信の宛先。ふつうは Reply-To（無ければ From）。
 * 申し込みフォームの通知は noreply@jotform.com などから届き、相手のアドレスは本文の「Email」欄にあるので、
 * そのアドレスに宛てる（名前は通知の表示名＝申込者の名前を使う）
 */
export function replyAddress(target: Pick<ParsedMessage, "from" | "replyTo" | "text">): Address {
  const base = target.replyTo ?? target.from!;
  if (!FORM_SENDER.test(base.email)) return base;
  const emails = [...target.text.matchAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g)].map((m) => m[0]);
  // 「Email」「メール」の欄のすぐ後ろのアドレスを優先し、無ければ本文で最初のフォーム以外のアドレス
  const labelled = target.text.match(/(?:e-?mail(?:\s+address)?|メール(?:アドレス)?)\s*[:：]?\s*([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/i)?.[1];
  const email = labelled ?? emails.find((e) => !FORM_SENDER.test(e) && !/@yusando\.com$/i.test(e));
  if (!email) return base;
  return { name: target.from?.name ?? null, email: email.toLowerCase() };
}

/** 会社の用途別アドレス（小文字） */
export async function businessAddressSet(db: Db): Promise<Set<string>> {
  return new Set((await db.query.addressMap.findMany()).map((a) => a.address.toLowerCase()));
}

/**
 * スレッドの中で返信する相手のメールを選ぶ。指定されたメールが自分たちの送ったものなら、
 * 自分宛ての返信にならないよう最後の相手からのメールにする。
 */
export function pickReplyTarget(
  parsed: ParsedMessage[],
  user: Pick<User, "email">,
  businessAddresses: Set<string>,
  replyToMessageId: string | null,
): { isOurs: (m: ParsedMessage) => boolean; target: ParsedMessage | null } {
  // 自分が送ったもの、または会社の用途別アドレスから（別の担当者が）送ったもの。
  // ただし Google グループが From を書き換えたメール（From: 「〇〇 via 茶ツアー」<tour@…>、Reply-To: お客様）は相手のメール
  const isOurs = (m: ParsedMessage) => {
    if (m.labelIds.includes("SENT")) return true;
    if (!m.from) return false;
    const self = user.email.toLowerCase();
    if (m.from.email === self) return true;
    if (!businessAddresses.has(m.from.email)) return false;
    const rt = m.replyTo?.email.toLowerCase();
    return !rt || rt === self || businessAddresses.has(rt);
  };
  const requested = parsed.find((m) => m.id === replyToMessageId);
  const target = (requested && !isOurs(requested) ? requested : null) ?? [...parsed].reverse().find((m) => !isOurs(m)) ?? null;
  return { isOurs, target: target?.from ? target : null };
}

/** 送信元アドレスごとの上書きを考えた署名 */
export function signatureFor(signatures: Signatures, from: Address | null, language: string): string {
  const set = (from && signatures.byAddress[from.email]) || {};
  return language === "ja" ? (set.ja ?? signatures.ja) : (set.en ?? signatures.en);
}

export async function generateDraft(
  deps: DraftDeps,
  user: User,
  threadId: string,
  replyToMessageId: string | null,
  opts: GenerateOptions,
): Promise<GenerateResult> {
  const { db, mail, drafter } = deps;
  const thread = await mail.getThread(threadId);
  // メール画面と同じく、見られないフォルダ（経理など）に分類されたメールは Claude にも渡さない（返信先にもしない）
  const hidden = await hiddenInThread(db, user, threadId);
  const parsed = (thread.messages ?? [])
    .map(parseMessage)
    .filter((m) => !m.labelIds.includes("DRAFT") && !hidden.has(m.id));
  if (!parsed.length) throw new PermanentJobError("スレッドが見つかりません");
  const businessAddresses = await businessAddressSet(db);
  const { isOurs, target } = pickReplyTarget(parsed, user, businessAddresses, replyToMessageId);
  if (!target || !target.from) return { kind: "skipped", reason: "返信する相手のメールがありません" };

  // Claude のスキルなどで Gmail に下書きが既にあれば、自動では作らずそれを取り込む
  if (opts.generatedBy === "auto" && (thread.messages ?? []).some((m) => m.labelIds?.includes("DRAFT"))) {
    await adoptGmailDrafts(db, mail, user, threadId);
    // アプリが自動で作った下書き（Gmail のスレッドにも DRAFT として出る）だけなら、下の
    // 「相手から新しいメールが届いていれば作り直す」に進む（ここで止めると古いメールへの下書きが残る）
    if ((await latestDraft(db, user.id, threadId))?.generatedBy === "gmail") return { kind: "skipped", reason: "下書きが既にあります" };
  }

  const previous = await latestDraft(db, user.id, threadId);
  let previousText: string | null = null;
  let humanEdited = false;
  if (previous) {
    const current = await mail.getDraft(previous.gmailDraftId);
    if (!current) {
      // Gmail 側で送信・削除された
      await db.update(drafts).set({ status: "discarded" }).where(eq(drafts.id, previous.id));
    } else {
      previousText = draftText(parseMessage(current.message));
      // Gmail で作られた下書き（人や Claude のスキルが書いたもの）は、取り込んだ時点の本文と同じでも人が書いたもの。
      // 作り直しで上書きして消さないよう、人が直した下書きと同じく別案として並べる
      humanEdited = previous.generatedBy === "gmail" || bodyHash(previousText) !== previous.bodyHash;
      // 同じメールへの下書きがあれば自動では作り直さない。相手から新しいメールが届いていれば、それに合わせて作り直す
      if (opts.generatedBy === "auto" && previous.replyToMessageId === target.id) {
        return { kind: "skipped", reason: "下書きが既にあります" };
      }
    }
  }
  const livePrevious = previousText !== null ? previous : null;

  const row = (
    await db
      .select()
      .from(messages)
      .where(and(eq(messages.userId, user.id), eq(messages.gmailMessageId, target.id)))
      .limit(1)
  )[0];
  const category = row?.category && isCategory(row.category) ? row.category : null;
  // 分類が無い（アプリが取り込んでいないメール）ときは本文から日本語かどうかを見る
  const language: Language = (LANGUAGES as readonly string[]).includes(row?.language ?? "")
    ? (row?.language as Language)
    : isMostlyJapanese(stripQuoted(target.text) || target.text)
      ? "ja"
      : "en";

  // 問合せフォームの通知（From: mailer@shopify.com、Reply-To: お客様）などは Reply-To が相手
  const replyTo = replyAddress(target);
  const contact = (await db.select().from(contacts).where(eq(contacts.email, replyTo.email)).limit(1))[0];
  const priorFromSender = parsed.filter((m) => m.from?.email === target.from?.email).length > 1;
  const knownContact = Boolean(contact?.notes || contact?.lastSummary || priorFromSender || parsed.some(isOurs));

  const [playbookRows, businessContext, signatures] = await Promise.all([
    db.select().from(playbooks),
    getSetting(db, "businessContext"),
    getSetting(db, "signatures"),
  ]);

  const sendAs = await mail.sendAsAddresses().catch(() => [] as Address[]);
  const from = chooseFrom(target, sendAs, businessAddresses);
  const signature = signatureFor(signatures, from, language);

  // 直近10通。返信先がそれより前なら先頭に足す
  const recent = parsed.slice(-10);
  const threadForDraft: ThreadMessageForDraft[] = (recent.includes(target) ? recent : [target, ...parsed.slice(-9)]).map((m) => ({
    from: m.from ? (m.from.name ? `${m.from.name} <${m.from.email}>` : m.from.email) : "不明",
    date: formatJstWithYear(m.date),
    text: (stripQuoted(m.text) || m.text).slice(0, 8000),
    fromUs: isOurs(m),
    isTarget: m === target,
  }));

  const result = await drafter.write({
    businessContext,
    playbooks: Object.fromEntries(playbookRows.map((p) => [p.category, p.guidance])),
    category,
    language,
    summary: row?.summary ?? target.subject,
    senderName: replyTo.name ?? target.from.name,
    knownContact,
    contactNotes: contact?.notes ?? "",
    // 夜間の要約はほかの人の受信箱（見られないフォルダを含む）から作るので、メール画面と同じく管理者の下書きにだけ使う
    contactSummary: isAdmin(user) ? (contact?.lastSummary ?? "") : "",
    signature,
    senderEmail: replyTo.email,
    thread: threadForDraft,
    now: formatJstWithYear(new Date()),
    tools: {
      shop: deps.shop,
      calendar: deps.calendar ? calendarTools(db, deps.calendar) : null,
    },
    ...(await (async () => {
      const replyLinks = await getSetting(db, "replyLinks");
      // 卸の話かどうかは、返信するメールの分類だけでなくスレッド全体で見る（個人アドレス宛てで
      // 内容の分類が「商品」などになっても、卸売のフォルダ・副ラベルが付いていれば卸の流れで返す）
      const threadRows = await db
        .select({ category: messages.category, folder: messages.folder, secondaryFolders: messages.secondaryFolders })
        .from(messages)
        .where(and(eq(messages.userId, user.id), eq(messages.gmailThreadId, threadId)));
      const wholesale = threadRows.some(
        (r) => r.category === "wholesale" || r.folder === "wholesale" || (r.secondaryFolders ?? []).includes("wholesale"),
      );
      const replyCategory = wholesale ? "wholesale" : category;
      return { links: replyLinksFor(replyCategory, language, replyLinks), style: replyStyleFor(replyCategory, replyLinks) };
    })()),
    wantSlots: Boolean(opts.withSlots),
    instruction: opts.instruction ?? null,
    previousDraft: opts.instruction ? previousText : null,
  });

  const notes = result.lookups?.length ? `${result.notes}\n確認した情報: ${result.lookups.join("、")}` : result.notes;
  const raw = buildMime({
    from,
    to: [replyTo],
    subject: replySubject(target.subject),
    text: result.body,
    inReplyTo: target.messageIdHeader,
    references: target.references,
  });

  let outcome: GenerateResult;
  if (livePrevious && !humanEdited) {
    // 人が触っていない下書きは同じ下書きを差し替える
    await mail.updateDraft(livePrevious.gmailDraftId, raw, threadId);
    const [updated] = await db
      .update(drafts)
      .set({
        version: livePrevious.version + 1,
        // 新しく届いたメールに合わせて作り直したときは、返信先もそのメールにする
        replyToMessageId: target.id,
        bodyHash: bodyHash(result.body),
        notes,
        instruction: opts.instruction ?? null,
        generatedBy: opts.generatedBy,
      })
      .where(eq(drafts.id, livePrevious.id))
      .returning();
    outcome = { kind: "updated", draft: updated };
  } else {
    // 初めて作る、または人が直した下書きがある（上書きせず別案として並べる）
    const ref = await mail.createDraft(raw, threadId);
    const values = {
      userId: user.id,
      gmailThreadId: threadId,
      replyToMessageId: target.id,
      gmailDraftId: ref.draftId,
      version: livePrevious ? livePrevious.version + 1 : 1,
      bodyHash: bodyHash(result.body),
      notes,
      instruction: opts.instruction ?? null,
      generatedBy: opts.generatedBy,
    };
    // Gmail に作ってから記録するまでの間に、cron の取り込み（adoptGmailDrafts）が同じ下書きを
    // 「Gmail で作られた下書き」として先に記録していることがある。一意の索引で失敗させず、アプリの下書きとして上書きする
    const [created] = await db
      .insert(drafts)
      .values(values)
      .onConflictDoUpdate({ target: [drafts.userId, drafts.gmailDraftId], set: { ...values, status: "ready" } })
      .returning();
    outcome = { kind: "created", draft: created, alternative: Boolean(livePrevious) };
  }

  if (row) {
    await db
      .update(messages)
      .set({ status: row.status === "new" ? "draft_ready" : row.status })
      .where(eq(messages.id, row.id));
  }
  const labels = new LabelResolver(mail);
  await mail.modifyMessage(target.id, [await labels.statusId("draftReady")], []);
  return outcome;
}

const MAX_CHECK_DAYS = 14;

function parseJstDate(value: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return null;
  const d = fromJst(Number(m[1]), Number(m[2]), Number(m[3]));
  return Number.isNaN(d.getTime()) ? null : d;
}

const hm = (d: Date) => {
  const p = jstParts(d);
  return `${p.hour}:${String(p.minute).padStart(2, "0")}`;
};

/**
 * 終日の予定の種類だけを伝える（予定の名前には相手の名前などが入るので、メールの下書きを書く Claude には渡さない。
 * 細工したメールで、ほかの人の予定を下書きに書かせられないように）。
 * 支払期限などの事務の予定は、その日に人と会えるかには関係しないので区別する
 */
export function allDayKind(summary: string): string {
  return /支払|期限|請求|振込|締め|〆/.test(summary) ? "事務の予定（支払期限など）" : "外出・休みなどの可能性";
}

/** 予定の期間。終日の予定は日本時間の日付で、終わりの日は含まない（Google カレンダーの形式） */
function eventInterval(e: CalendarEvent): Interval {
  if (e.allDay) {
    const start = parseJstDate(e.start) ?? new Date(e.start);
    return { start, end: parseJstDate(e.end) ?? addDays(start, 1) };
  }
  return { start: new Date(e.start), end: new Date(e.end || e.start) };
}

/** その日（日本時間の0時〜24時）にかかる予定か。前日から続く予定や、数日にわたる終日の予定も含める */
function onDay(e: CalendarEvent, day: Date): boolean {
  const { start, end } = eventInterval(e);
  const next = addDays(day, 1);
  return start < next && Math.max(end.getTime(), start.getTime() + 1) > day.getTime();
}

/** 下書きを書く Claude に渡すカレンダーの調べもの（営業時間と、設定でつないだカレンダーを見る） */
export function calendarTools(db: Db, calendar: CalendarApi, now = new Date()): NonNullable<DraftTools["calendar"]> {
  const load = async () => {
    const [hours, calendarMap] = await Promise.all([getSetting(db, "businessHours"), getSetting(db, "calendarMap")]);
    return { hours, ids: [...new Set(Object.values(calendarMap))] };
  };
  const loadEvents = (ids: string[], from: Date, end: Date) =>
    Promise.all(ids.map((id) => calendar.listEvents(id, from, end).catch(() => []))).then((l) => {
      // 同じ予定が複数のカレンダーに出ることがある（共有カレンダーなど）
      const seen = new Set<string>();
      return l.flat().filter((e) => !seen.has(`${e.id}|${e.start}`) && Boolean(seen.add(`${e.id}|${e.start}`)));
    });
  return {
    async check(fromDate, toDate) {
      const from = parseJstDate(fromDate);
      const to = parseJstDate(toDate) ?? from;
      if (!from || !to) return "日付は YYYY-MM-DD で指定してください。";
      const days = Math.min(MAX_CHECK_DAYS, Math.max(1, Math.round((to.getTime() - from.getTime()) / 86_400_000) + 1));
      const end = addDays(from, days);
      const { hours, ids } = await load();
      const [busy, events] = await Promise.all([calendar.freeBusy(ids, from, end), loadEvents(ids, from, end)]);
      const lines = [`営業時間: ${hours.start}〜${hours.end}（営業日以外は「休み」）`];
      for (let i = 0; i < days; i++) {
        const day = addDays(from, i);
        const next = addDays(day, 1);
        const dayEvents = events
          .filter((e) => onDay(e, day))
          .sort((a, b) => eventInterval(a).start.getTime() - eventInterval(b).start.getTime())
          .map((e) => {
            if (e.allDay) return `終日 ${allDayKind(e.summary)}`;
            const { start, end } = eventInterval(e);
            // 日をまたぐ予定は日付も書く。予定の名前（相手の名前などが入る）は Claude に渡さない
            return start >= day && end <= next
              ? `${hm(start)}〜${hm(end)} 予定あり`
              : `${formatJst(start)}〜${formatJst(end)} 予定あり`;
          });
        const open = freeWindows(busy, hours, day);
        const isOpenDay = hours.days.includes(jstParts(day).weekday);
        lines.push(
          `${formatJst(day, false)}: ${isOpenDay ? "" : "休み。"}予定 ${dayEvents.length ? dayEvents.join(" / ") : "なし"}。` +
            (isOpenDay ? `空き ${open.length ? open.map((w) => `${hm(w.start)}〜${hm(w.end)}`).join("、") : "なし"}` : ""),
        );
      }
      if (days < Math.round((to.getTime() - from.getTime()) / 86_400_000) + 1) lines.push(`（${MAX_CHECK_DAYS}日分だけ表示しています）`);
      return lines.join("\n");
    },
    async freeSlots(opts) {
      const { hours, ids } = await load();
      const start = opts.fromDate ? parseJstDate(opts.fromDate) : null;
      // 指定日が今から24時間以内なら、急な候補を避けるため24時間後から
      const from = start && start > now ? start : now;
      const leadHours = Math.max(0, (now.getTime() + 24 * 3600_000 - from.getTime()) / 3600_000);
      const days = opts.days ?? 21;
      const [busy, events] = await Promise.all([
        calendar.freeBusy(ids, startOfJstDay(from), addDays(from, days + 1)),
        loadEvents(ids, startOfJstDay(from), addDays(from, days + 1)),
      ]);
      const duration = opts.durationMinutes ?? hours.slotMinutes;
      const slots = proposeSlots({ busy, hours, from, days, durationMinutes: duration, count: opts.count ?? 3, leadHours });
      if (!slots.length) return `${days}日以内に${duration}分の空きは見つかりませんでした。`;
      // 終日の予定（出張・休みなど）は「空き時間」として扱われることが多いので、候補の日に添えて判断させる
      return slots
        .map((s) => {
          const allDay = [
            ...new Set(events.filter((e) => e.allDay && onDay(e, startOfJstDay(s.start))).map((e) => allDayKind(e.summary))),
          ];
          return `- ${formatJst(s.start)}〜${hm(s.end)}${allDay.length ? `（この日は終日の予定あり: ${allDay.join("、")}）` : ""}`;
        })
        .join("\n");
    },
  };
}

/** Gmail の下書きの宛先・件名を保ったまま本文だけ差し替える（人が画面で編集して保存したとき） */
export async function saveDraftText(
  mail: MailApi,
  draftId: string,
  threadId: string,
  text: string,
): Promise<void> {
  const current = await mail.getDraft(draftId);
  if (!current) throw new Error("下書きが Gmail に見つかりません（送信済みか削除済み）");
  const m = parseMessage(current.message);
  // 本文が変わっていなければ作り直さない（Gmail の画面で足した添付や書式を消さないため）
  if (draftText(m) === text.replace(/\r\n/g, "\n").trim()) return;
  const header = (name: string) =>
    current.message.payload?.headers?.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value ?? null;
  const inReplyTo = header("In-Reply-To");
  const refs = header("References");
  // buildMime が References の末尾に In-Reply-To を足すので、重複しないよう外しておく
  const refsWithoutParent = inReplyTo && refs ? refs.replace(inReplyTo, "").trim() : refs;
  const raw = buildMime({
    from: m.from,
    to: m.to,
    cc: m.cc,
    subject: m.subject,
    text,
    inReplyTo,
    references: refsWithoutParent || null,
  });
  await mail.updateDraft(draftId, raw, threadId);
}

