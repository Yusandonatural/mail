"use server";

import { revalidatePath } from "next/cache";
import { getDb } from "@/lib/db";
import type { User } from "@/lib/db/schema";
import { audit } from "@/lib/audit";
import { canSeeFolder, isAdmin } from "@/lib/access";
import { describeClaudeError } from "@/lib/claude/client";
import { businessAddressSet, pickReplyTarget, replyAddress } from "@/lib/drafts";
import { parseMessage, stripQuoted } from "@/lib/mail/parse";
import { hiddenInThread } from "@/lib/queries";
import { mailFor } from "@/lib/services";
import { shopWriterFromEnv } from "@/lib/shopify";
import { getSetting } from "@/lib/settings";
import { formatJst, jstDateString } from "@/lib/time";
import { extractDeal, proposalFrom } from "@/lib/deals/extract";
import { freeeInvoiceApiFor } from "@/lib/deals/freee-invoice";
import { createDeal } from "@/lib/deals/run";
import { DealFormSchema, isDealKind, type DealKind, type DealProposal } from "@/lib/deals/types";
import Anthropic from "@anthropic-ai/sdk";
import { errorResult, ownMessage, type ActionResult } from "./common";

/** freee の請求書は経理を見られる人だけが作れる */
function canUseFreee(user: User): boolean {
  return isAdmin(user) || canSeeFolder(user, "keiri");
}

async function checkAvailable(user: User, kind: DealKind): Promise<string | null> {
  if (kind === "shopify_order" || kind === "shopify_invoice") {
    return shopWriterFromEnv() ? null : "Shopify と連携していません（SHOPIFY_STORE_DOMAIN・SHOPIFY_ADMIN_TOKEN を設定してください）";
  }
  if (kind === "freee_invoice") {
    if (!canUseFreee(user)) return "freee の請求書は、経理のフォルダを見られる人だけが作れます";
    const s = await getSetting(await getDb(), "freee");
    return s.refreshTokenEnc && s.companyId ? null : "freee と連携していません。設定画面から連携してください";
  }
  return null;
}

/** やり取りを Claude に読ませて、注文・請求書の下書き（画面で直す前の内容）を作る */
export async function extractDealAction(rowId: number, kind: string): Promise<ActionResult<DealProposal>> {
  try {
    if (!isDealKind(kind)) return { ok: false, error: "作るものを選んでください" };
    const { user, row } = await ownMessage(rowId);
    const unavailable = await checkAvailable(user, kind);
    if (unavailable) return { ok: false, error: unavailable };
    const db = await getDb();
    const mail = mailFor(user);
    const hidden = await hiddenInThread(db, user, row.gmailThreadId);
    const parsed = ((await mail.getThread(row.gmailThreadId)).messages ?? [])
      .map(parseMessage)
      .filter((m) => !m.labelIds.includes("DRAFT") && !hidden.has(m.id));
    const businessAddresses = await businessAddressSet(db);
    const { isOurs, target } = pickReplyTarget(parsed, user, businessAddresses, row.gmailMessageId);
    if (!target) return { ok: false, error: "相手からのメールがありません" };
    const to = replyAddress(target);
    const thread = parsed.slice(-12).map((m) => ({
      from: m.from ? (m.from.name ? `${m.from.name} <${m.from.email}>` : m.from.email) : "不明",
      date: formatJst(m.date),
      text: stripQuoted(m.text) || m.text,
      fromUs: isOurs(m),
    }));
    let extraction;
    try {
      extraction = await extractDeal({ kind, thread, customerEmail: to.email, customerName: to.name, today: jstDateString(new Date()) });
    } catch (err) {
      if (err instanceof Anthropic.APIError) return { ok: false, error: describeClaudeError(err) };
      throw err;
    }
    const shop = kind === "shopify_order" || kind === "shopify_invoice" ? shopWriterFromEnv() : null;
    const proposal = await proposalFrom(extraction, { kind, shop, customerEmail: to.email, customerName: to.name });
    await audit(db, user.id, "deal_extracted", row.gmailThreadId, { kind });
    return { ok: true, data: proposal };
  } catch (err) {
    return errorResult(err);
  }
}

/** 確かめた内容で注文・請求書を作る（相手には送らない） */
export async function createDealAction(
  rowId: number,
  kind: string,
  form: unknown,
): Promise<ActionResult<{ id: number; reference: string; url: string | null; payUrl: string | null }>> {
  try {
    if (!isDealKind(kind)) return { ok: false, error: "作るものを選んでください" };
    const parsed = DealFormSchema.safeParse(form);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      return { ok: false, error: `入力を確かめてください（${first?.path.join(".") || "内容"}：${first?.message ?? "不正な値"}）` };
    }
    const { user, row } = await ownMessage(rowId);
    const unavailable = await checkAvailable(user, kind);
    if (unavailable) return { ok: false, error: unavailable };
    const db = await getDb();
    const done = await createDeal(
      { db, shop: shopWriterFromEnv(), freee: kind === "freee_invoice" ? freeeInvoiceApiFor(db) : null },
      user,
      row,
      kind,
      parsed.data,
    );
    await audit(db, user.id, "deal_created", row.gmailThreadId, { kind, reference: done.reference, total: done.total });
    revalidatePath(`/m/${row.id}`);
    return { ok: true, data: { id: done.id, reference: done.reference, url: done.url, payUrl: done.payUrl } };
  } catch (err) {
    return errorResult(err);
  }
}
