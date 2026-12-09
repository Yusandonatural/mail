import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { messages } from "@/lib/db/schema";
import { filterCounts, listMessages } from "@/lib/queries";
import { isAutomatedSender } from "@/lib/domain";
import { normalizeClassification } from "@/lib/classify/types";
import { processMessage } from "@/lib/pipeline";
import type { Classifier, ClassifierInput, ContentClassification } from "@/lib/classify/types";
import { countUntyped, requeueUntyped } from "@/lib/sync";
import { makeUser, testDb } from "./helpers/db";
import { FakeMail, gmailMessage } from "./helpers/fake-mail";

class FakeClassifier implements Classifier {
  calls: ClassifierInput[] = [];
  constructor(private result: Partial<ContentClassification> = {}) {}
  async classify(input: ClassifierInput): Promise<ContentClassification> {
    this.calls.push(input);
    return {
      category: "order",
      needs_reply: false,
      urgency: "normal",
      language: "ja",
      dates: [],
      amount: null,
      due_date: null,
      summary: "発送完了のお知らせ",
      accepts_proposed_time: false,
      confidence: 0.9,
      ...this.result,
    };
  }
}

describe("自動通知・宣伝を受信箱から外す", () => {
  it("noreply などのアドレスを見分ける", () => {
    expect(isAutomatedSender("noreply@jotform.com")).toBe(true);
    expect(isAutomatedSender("google-noreply@google.com")).toBe(true);
    expect(isAutomatedSender("do-not-reply@example.jp")).toBe(true);
    expect(isAutomatedSender("notifications@github.com")).toBe(true);
    expect(isAutomatedSender("news+jp@example.com")).toBe(true);
    expect(isAutomatedSender("info@yusando.com")).toBe(false);
    expect(isAutomatedSender("newsom@example.com")).toBe(false);
    expect(isAutomatedSender("hanako@example.jp")).toBe(false);
  });

  it("一覧外の差出人の種類は person にする", () => {
    const base = { category: "order", needs_reply: false, urgency: "normal", language: "ja", dates: [], amount: null, due_date: null, summary: "", accepts_proposed_time: false, confidence: 0.9 };
    expect(normalizeClassification({ ...base, sender_type: "Notification" }).sender_type).toBe("notification");
    expect(normalizeClassification({ ...base, sender_type: "bot" }).sender_type).toBe("person");
  });

  it("通知・宣伝は「すべて」に出さず「通知・宣伝」のタブに出す。返信が要る・至急・支払期限ありは受信箱に残す", async () => {
    const db = await testDb();
    const user = await makeUser(db);
    const base = { userId: user.id, fromEmail: "a@b.c", source: "address", folder: "order", needsReply: false, status: "done", unread: true };
    const at = (d: string) => new Date(`2026-12-${d}T00:00:00Z`);
    await db.insert(messages).values([
      { ...base, gmailMessageId: "person", gmailThreadId: "t1", senderType: "person", receivedAt: at("01") },
      { ...base, gmailMessageId: "untyped", gmailThreadId: "t2", senderType: null, receivedAt: at("02") },
      { ...base, gmailMessageId: "shipped", gmailThreadId: "t3", senderType: "notification", receivedAt: at("03") },
      { ...base, gmailMessageId: "promo", gmailThreadId: "t4", senderType: "promotion", folder: "general", receivedAt: at("04") },
      { ...base, gmailMessageId: "form", gmailThreadId: "t5", senderType: "notification", needsReply: true, status: "new", receivedAt: at("05") },
      { ...base, gmailMessageId: "urgent", gmailThreadId: "t6", senderType: "notification", urgency: "high", receivedAt: at("06") },
      { ...base, gmailMessageId: "bill", gmailThreadId: "t7", senderType: "notification", folder: "keiri", dueDate: "2026-12-20", receivedAt: at("07") },
    ]);
    const ids = (rows: Array<{ gmailMessageId: string }>) => rows.map((r) => r.gmailMessageId);
    expect(ids(await listMessages(db, user, { folder: null, filter: "all", page: 0 }))).toEqual(["bill", "urgent", "form", "untyped", "person"]);
    expect(ids(await listMessages(db, user, { folder: null, filter: "notices", page: 0 }))).toEqual(["promo", "shipped"]);
    // フォルダの中では全て出す
    expect(ids(await listMessages(db, user, { folder: "order", filter: "all", page: 0 }))).toEqual(["urgent", "form", "shipped", "untyped", "person"]);
    expect((await filterCounts(db, user, null)).notices).toBe(2);
  });

  it("取り込むときに差出人の種類を記録し、分類できなければ noreply のアドレスで決める", async () => {
    const db = await testDb();
    const user = await makeUser(db);
    const mail = new FakeMail();
    mail.add(gmailMessage({ id: "m1", from: "Print Shop <noreply@print.example>", to: "isozaki@yusando.com" }));
    mail.add(gmailMessage({ id: "m2", from: "Shop <shop@print.example>", to: "isozaki@yusando.com" }));
    await processMessage({ db, mail, classifier: new FakeClassifier({ sender_type: "notification" }) }, user, "m2");
    const failing: Classifier = {
      classify: async () => {
        throw new Error("boom");
      },
    };
    await processMessage({ db, mail, classifier: failing }, user, "m1", { fallbackOnBusy: true });
    const rows = await db.select().from(messages);
    expect(rows.find((r) => r.gmailMessageId === "m2")?.senderType).toBe("notification");
    expect(rows.find((r) => r.gmailMessageId === "m1")?.senderType).toBe("notification");
  });

  it("未判定の最近のメールを分類し直しの順番待ちに入れる（人が直したものは除く）", async () => {
    const db = await testDb();
    const user = await makeUser(db);
    const now = new Date("2026-12-09T00:00:00Z");
    const base = { userId: user.id, fromEmail: "a@b.c", source: "address", folder: "order", senderType: null };
    await db.insert(messages).values([
      { ...base, gmailMessageId: "recent", gmailThreadId: "t1", receivedAt: new Date("2026-12-01T00:00:00Z") },
      { ...base, gmailMessageId: "old", gmailThreadId: "t2", receivedAt: new Date("2026-10-01T00:00:00Z") },
      { ...base, gmailMessageId: "manual", gmailThreadId: "t3", source: "manual", receivedAt: new Date("2026-12-02T00:00:00Z") },
      { ...base, gmailMessageId: "typed", gmailThreadId: "t4", senderType: "person", receivedAt: new Date("2026-12-03T00:00:00Z") },
    ]);
    expect(await countUntyped(db, user, 30, now)).toBe(1);
    expect(await requeueUntyped(db, user, 30, now)).toBe(1);
    const [row] = await db.select().from(messages).where(eq(messages.gmailMessageId, "recent"));
    expect(row.senderType).toBeNull();
  });
});
