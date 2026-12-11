"use server";

import { revalidatePath } from "next/cache";
import { ClaudeClassifier } from "@/lib/claude/classifier";
import { describeClaudeError } from "@/lib/claude/client";
import { recordClaudeResult } from "@/lib/settings";
import { shopFromEnv } from "@/lib/shopify";
import { redirect } from "next/navigation";
import { eq } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { addressMap, playbooks, rules, users } from "@/lib/db/schema";
import { audit } from "@/lib/audit";
import { BLOCK_RULE, DATE_KINDS, FOLDER_KEYS, isCategory, isFolder, type Folder } from "@/lib/domain";
import { putSetting, getSetting } from "@/lib/settings";
import type { CalendarMap } from "@/lib/db/seed";
import { requireAdmin } from "@/lib/session";
import { mailFor } from "@/lib/services";
import { backfill, requeueUnclassified, requeueUntyped } from "@/lib/sync";

const done = () => revalidatePath("/settings");

/** 利用者の欄に戻り、上の帯で知らせる */
function withNotice(notice: string): string {
  return `/settings?${new URLSearchParams({ notice }).toString()}#users`;
}

export async function saveAddressAction(formData: FormData): Promise<void> {
  const admin = await requireAdmin();
  const address = String(formData.get("address") ?? "").trim().toLowerCase();
  const folder = String(formData.get("folder"));
  if (!address.includes("@") || !isFolder(folder)) throw new Error("アドレスかフォルダが正しくありません");
  const values = {
    folder,
    contentDecides: formData.get("contentDecides") === "on",
    note: String(formData.get("note") ?? ""),
  };
  const db = await getDb();
  await db
    .insert(addressMap)
    .values({ address, ...values })
    .onConflictDoUpdate({ target: addressMap.address, set: values });
  await audit(db, admin.id, "settings_changed", `address:${address}`, values);
  done();
}

export async function deleteAddressAction(formData: FormData): Promise<void> {
  const admin = await requireAdmin();
  const address = String(formData.get("address"));
  const db = await getDb();
  await db.delete(addressMap).where(eq(addressMap.address, address));
  await audit(db, admin.id, "settings_changed", `address:${address}`, { deleted: true });
  done();
}

export async function saveRuleAction(formData: FormData): Promise<void> {
  const admin = await requireAdmin();
  const kind = String(formData.get("kind"));
  const pattern = String(formData.get("pattern") ?? "").trim().toLowerCase().replace(/^@/, "");
  const folder = String(formData.get("folder"));
  if (!["sender", "domain"].includes(kind) || !pattern || !(isFolder(folder) || folder === BLOCK_RULE))
    throw new Error("ルールが正しくありません");
  const db = await getDb();
  await db
    .insert(rules)
    .values({ kind, pattern, folder, createdBy: admin.id })
    .onConflictDoUpdate({ target: [rules.kind, rules.pattern], set: { folder } });
  await audit(db, admin.id, "rule_created", pattern, { kind, folder });
  done();
}

export async function deleteRuleAction(formData: FormData): Promise<void> {
  const admin = await requireAdmin();
  const id = Number(formData.get("id"));
  const db = await getDb();
  await db.delete(rules).where(eq(rules.id, id));
  await audit(db, admin.id, "rule_deleted", String(id));
  done();
}

export async function savePlaybookAction(formData: FormData): Promise<void> {
  const admin = await requireAdmin();
  const category = String(formData.get("category"));
  if (!isCategory(category)) throw new Error("カテゴリが正しくありません");
  const guidance = String(formData.get("guidance") ?? "");
  const db = await getDb();
  await db
    .insert(playbooks)
    .values({ category, guidance })
    .onConflictDoUpdate({ target: playbooks.category, set: { guidance, updatedAt: new Date() } });
  await audit(db, admin.id, "settings_changed", `playbook:${category}`);
  done();
}

export async function saveSignaturesAction(formData: FormData): Promise<void> {
  const admin = await requireAdmin();
  const db = await getDb();
  const current = await getSetting(db, "signatures");
  const byAddress = { ...current.byAddress };
  const addr = String(formData.get("overrideAddress") ?? "").trim().toLowerCase();
  if (addr) {
    const ja = String(formData.get("overrideJa") ?? "");
    const en = String(formData.get("overrideEn") ?? "");
    if (ja || en) byAddress[addr] = { ...(ja ? { ja } : {}), ...(en ? { en } : {}) };
    else delete byAddress[addr];
  }
  // テキスト欄の改行は \r\n で届く。下書きの本文（\n）と比べて署名を見つけられるよう \n に揃える
  const lf = (v: string) => v.replace(/\r\n/g, "\n");
  for (const s of Object.values(byAddress)) {
    if (s.ja) s.ja = lf(s.ja);
    if (s.en) s.en = lf(s.en);
  }
  await putSetting(db, "signatures", {
    ja: lf(String(formData.get("ja") ?? current.ja)),
    en: lf(String(formData.get("en") ?? current.en)),
    byAddress,
  });
  await audit(db, admin.id, "settings_changed", "signatures");
  done();
}

/** チャット画面の返信で、本文の前後に付けるヘッダー・フッター */
export async function saveReplyTemplateAction(formData: FormData): Promise<void> {
  const admin = await requireAdmin();
  const db = await getDb();
  const current = await getSetting(db, "replyTemplate");
  const field = (k: keyof typeof current) => {
    const v = formData.get(k);
    return typeof v === "string" ? v.replace(/\r\n/g, "\n").slice(0, 2000) : current[k];
  };
  await putSetting(db, "replyTemplate", {
    jaHeader: field("jaHeader"),
    jaFooter: field("jaFooter"),
    enHeader: field("enHeader"),
    enFooter: field("enFooter"),
  });
  await audit(db, admin.id, "settings_changed", "replyTemplate");
  done();
}

/** PDF の請求書の発行元 */
export async function saveInvoiceIssuerAction(formData: FormData): Promise<void> {
  const admin = await requireAdmin();
  const db = await getDb();
  const current = await getSetting(db, "invoiceIssuer");
  const field = (k: keyof typeof current, max: number) => {
    const v = formData.get(k);
    return typeof v === "string" ? v.replace(/\r\n/g, "\n").trim().slice(0, max) : current[k];
  };
  const reg = field("registrationNumber", 20).normalize("NFKC").replace(/\s|-/g, "").toUpperCase();
  await putSetting(db, "invoiceIssuer", {
    name: field("name", 100),
    address: field("address", 300),
    contact: field("contact", 300),
    registrationNumber: reg,
    bankAccount: field("bankAccount", 500),
    footer: field("footer", 1000),
  });
  await audit(db, admin.id, "settings_changed", "invoiceIssuer");
  done();
}

export async function saveCalendarMapAction(formData: FormData): Promise<void> {
  const admin = await requireAdmin();
  const db = await getDb();
  const map = Object.fromEntries(
    DATE_KINDS.map((k) => [k, String(formData.get(k) ?? "primary") || "primary"]),
  ) as CalendarMap;
  await putSetting(db, "calendarMap", map);
  await audit(db, admin.id, "settings_changed", "calendarMap", map);
  done();
}

export async function saveBusinessHoursAction(formData: FormData): Promise<void> {
  const admin = await requireAdmin();
  const db = await getDb();
  const value = {
    days: formData.getAll("days").map(Number).filter((n) => n >= 0 && n <= 6),
    start: String(formData.get("start") ?? "09:00"),
    end: String(formData.get("end") ?? "17:00"),
    slotMinutes: Math.max(15, Number(formData.get("slotMinutes")) || 60),
  };
  await putSetting(db, "businessHours", value);
  await audit(db, admin.id, "settings_changed", "businessHours", value);
  done();
}

export async function saveAutoDraftAction(formData: FormData): Promise<void> {
  const admin = await requireAdmin();
  const db = await getDb();
  const value = Object.fromEntries(FOLDER_KEYS.map((f) => [f, formData.get(f) === "on"])) as Record<Folder, boolean>;
  await putSetting(db, "autoDraft", value);
  await audit(db, admin.id, "settings_changed", "autoDraft", value);
  done();
}

/** 返信の下書きに入れるリンク。https の URL だけを受け付ける（空ならそのリンクは入れない） */
export async function saveReplyLinksAction(formData: FormData): Promise<void> {
  const admin = await requireAdmin();
  const db = await getDb();
  const url = (name: string) => {
    const v = String(formData.get(name) ?? "").trim();
    if (!v) return "";
    if (!/^https:\/\/[^\s]+$/.test(v)) throw new Error("リンクは https:// で始まる URL を入れてください");
    return v.slice(0, 500);
  };
  await putSetting(db, "replyLinks", {
    wholesaleJa: url("wholesaleJa"),
    wholesaleEn: url("wholesaleEn"),
    learningProgram: url("learningProgram"),
    whatsapp: url("whatsapp"),
  });
  await audit(db, admin.id, "settings_changed", "replyLinks");
  done();
}

export async function saveBusinessContextAction(formData: FormData): Promise<void> {
  const admin = await requireAdmin();
  const db = await getDb();
  await putSetting(db, "businessContext", String(formData.get("businessContext") ?? ""));
  await audit(db, admin.id, "settings_changed", "businessContext");
  done();
}

export async function saveUserAction(formData: FormData): Promise<void> {
  const admin = await requireAdmin();
  const email = String(formData.get("email") ?? "").trim().toLowerCase();
  if (!email.includes("@")) throw new Error("メールアドレスが正しくありません");
  const role = formData.get("role") === "admin" ? "admin" : "staff";
  const visible = formData.getAll("visibleFolders").map(String).filter(isFolder);
  const active = formData.get("active") !== "off";
  // 本番では投げたエラーの文言が画面に出ないので、設定画面に戻して上の帯で知らせる
  if (email === admin.email && (role !== "admin" || !active)) redirect(withNotice("自分の管理者権限は外せません（変更していません）"));
  const db = await getDb();
  if (formData.get("mode") === "add") {
    // 追加フォームから既存の人を上書きしない
    const added = await db
      .insert(users)
      .values({ email, role, visibleFolders: visible, active: true })
      .onConflictDoNothing()
      .returning({ id: users.id });
    if (!added.length) redirect(withNotice(`${email} は既に登録されています。一覧の方で変更してください`));
  } else {
    await db
      .update(users)
      .set({ role, visibleFolders: visible, active })
      .where(eq(users.email, email));
  }
  await audit(db, admin.id, "user_changed", email, { role, visible, active });
  done();
}

export async function backfillAction(formData: FormData): Promise<void> {
  const admin = await requireAdmin();
  const days = Math.min(365, Math.max(1, Number(formData.get("days") ?? 7)));
  const db = await getDb();
  const n = await backfill(db, mailFor(admin), admin, days);
  await audit(db, admin.id, "backfill", `${days}d`, { queued: n });
  done();
  redirect(`/settings?backfill=${n}#backfill`);
}

export async function saveNotifyAction(formData: FormData): Promise<void> {
  const admin = await requireAdmin();
  const mode = String(formData.get("mode"));
  if (!["urgent", "replies", "off"].includes(mode)) throw new Error("通知の設定が正しくありません");
  const db = await getDb();
  await putSetting(db, "notify", { mode: mode as "urgent" | "replies" | "off" });
  await audit(db, admin.id, "settings_changed", "notify", { mode });
  done();
}

/** 最近30日のメールで、差出人の種類（人・自動通知・宣伝）が未判定のものを Claude で分類し直す */
export async function retypeAction(): Promise<void> {
  const admin = await requireAdmin();
  const db = await getDb();
  const n = await requeueUntyped(db, admin, 30);
  await audit(db, admin.id, "backfill", "sender_type", { queued: n });
  done();
  redirect(`/settings?backfill=${n}#backfill`);
}

export async function reclassifyAction(): Promise<void> {
  const admin = await requireAdmin();
  const db = await getDb();
  const n = await requeueUnclassified(db, admin);
  await audit(db, admin.id, "backfill", "reclassify", { queued: n });
  done();
  redirect(`/settings?backfill=${n}#backfill`);
}

/** Claude に短いメールを1通分類させて、API キー・残高・モデルが使えるかを確かめる */
export async function testClaudeAction(): Promise<void> {
  await requireAdmin();
  const db = await getDb();
  let error: string | null = null;
  try {
    await new ClaudeClassifier().classify({
      from: "test@example.com",
      to: ["info@yusando.com"],
      subject: "接続テスト",
      body: "抹茶を5kg卸していただけますか。",
      attachmentNames: [],
      receivedAt: new Date(),
      stage1Folder: null,
    });
  } catch (err) {
    error = describeClaudeError(err);
  }
  await recordClaudeResult(db, error);
  done();
  redirect(`/settings?claude=${error ? "ng" : "ok"}#claude`);
}

/** Shopify から商品を1回探して、トークンと権限が使えるかを確かめる */
export async function testShopifyAction(): Promise<void> {
  await requireAdmin();
  const shop = shopFromEnv();
  let result: string;
  if (!shop) result = "ng:SHOPIFY_STORE_DOMAIN と SHOPIFY_ADMIN_TOKEN が設定されていません";
  else {
    try {
      const out = await shop.searchProducts("茶");
      // ページ（LP）を読む権限（read_online_store_pages）も確かめる
      const pages = shop.searchPages
        ? await shop
            .searchPages("卸")
            .then(() => "ページ（LP）も読めます")
            .catch((e: unknown) => `ページ（LP）を読めません：${e instanceof Error ? e.message.slice(0, 80) : String(e)}（read_online_store_pages の権限を足してください）`)
        : "";
      result = `ok:${out.split("\n")[0].slice(0, 80)}${pages ? ` ／ ${pages}` : ""}`;
    } catch (err) {
      result = `ng:${err instanceof Error ? err.message.slice(0, 160) : String(err)}`;
    }
  }
  redirect(`/settings?shopify=${encodeURIComponent(result)}#claude`);
}
