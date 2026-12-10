import { and, desc, eq } from "drizzle-orm";
import type { Db } from "../db";
import { dealActions, type DealActionRow, type MessageRow, type User } from "../db/schema";
import type { ShopWriter } from "../shopify";
import { jstDateString } from "../time";
import { createFreeeInvoice, type FreeeInvoiceApi } from "./freee-invoice";
import { dealTotals, type DealForm, type DealKind } from "./types";

export interface DealDeps {
  db: Db;
  shop: ShopWriter | null;
  freee: FreeeInvoiceApi | null;
  now?: Date;
}

/** 「山田 花子」→ 姓・名。区切りが無ければ全体を姓に入れる */
export function splitName(name: string): { lastName: string; firstName: string } {
  const parts = name.trim().split(/[\s　]+/).filter(Boolean);
  if (parts.length < 2) return { lastName: parts[0] ?? "", firstName: "" };
  // 日本語の名前は「姓 名」、ローマ字は「名 姓」の順で書かれることが多い
  if (/[^\x00-\x7f]/.test(name)) return { lastName: parts[0], firstName: parts.slice(1).join(" ") };
  return { firstName: parts.slice(0, -1).join(" "), lastName: parts[parts.length - 1] };
}

/**
 * 確かめた内容で注文・請求書を作り、記録する。相手には送らない
 * （Shopify は下書き注文、freee は未送付の請求書、PDF はアプリの印刷用の画面）
 */
export async function createDeal(deps: DealDeps, user: User, row: MessageRow, kind: DealKind, form: DealForm): Promise<DealActionRow> {
  const { db } = deps;
  const now = deps.now ?? new Date();
  const totals = dealTotals(form);
  const record = async (values: Partial<typeof dealActions.$inferInsert>) => {
    const [r] = await db
      .insert(dealActions)
      .values({
        userId: user.id,
        gmailThreadId: row.gmailThreadId,
        gmailMessageId: row.gmailMessageId,
        kind,
        form,
        total: totals.total,
        currency: form.currency,
        ...values,
      })
      .returning();
    return r;
  };

  if (kind === "shopify_order" || kind === "shopify_invoice") {
    if (!deps.shop) throw new Error("Shopify と連携していません（SHOPIFY_STORE_DOMAIN・SHOPIFY_ADMIN_TOKEN）");
    const { firstName, lastName } = splitName(form.customer.name);
    const hasAddress = Boolean(form.customer.address1 || form.customer.city);
    const draft = await deps.shop.createDraftOrder({
      email: form.customer.email || null,
      phone: form.customer.phone || null,
      currency: form.currency,
      lines: form.lines.map((l) => ({
        title: l.description,
        quantity: l.quantity,
        unitPrice: l.unitPrice,
        variantId: l.variantId,
        variantPrice: null,
        taxable: l.taxRate > 0,
      })),
      shippingFee: form.shippingFee,
      shippingAddress: hasAddress
        ? {
            firstName,
            lastName,
            company: form.customer.company,
            phone: form.customer.phone,
            zip: form.customer.postalCode,
            province: form.customer.province,
            city: form.customer.city,
            address1: form.customer.address1,
            address2: form.customer.address2,
            countryCode: form.customer.countryCode,
          }
        : null,
      note: [form.subject, form.note].filter(Boolean).join("\n"),
      tags: ["メールから", kind === "shopify_invoice" ? "請求書" : "注文"],
      taxExempt: form.lines.every((l) => l.taxRate === 0),
    });
    return record({ reference: draft.name, externalId: draft.id, url: draft.adminUrl, payUrl: draft.invoiceUrl });
  }

  if (kind === "freee_invoice") {
    if (!deps.freee) throw new Error("freee と連携していません。設定画面から連携してください");
    const r = await createFreeeInvoice(db, deps.freee, form, jstDateString(now));
    return record({ reference: r.invoiceNumber, externalId: r.id, url: r.url });
  }

  // PDF：番号を振って保存し、印刷用の画面で描く（ブラウザの「PDF に保存」で PDF にする）
  const created = await record({ reference: "" });
  const reference = `${jstDateString(now).replaceAll("-", "")}-${String(created.id).padStart(4, "0")}`;
  const [updated] = await db
    .update(dealActions)
    .set({ reference, url: `/print/invoice/${created.id}` })
    .where(eq(dealActions.id, created.id))
    .returning();
  return updated;
}

/** このスレッドで作った注文・請求書（新しい順） */
export async function dealsForThread(db: Db, userId: number, threadId: string): Promise<DealActionRow[]> {
  return db
    .select()
    .from(dealActions)
    .where(and(eq(dealActions.userId, userId), eq(dealActions.gmailThreadId, threadId)))
    .orderBy(desc(dealActions.createdAt), desc(dealActions.id));
}
