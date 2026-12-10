import type { Db } from "../db";
import { FREEE_API, freeeAccessToken, FreeeNotConnectedError } from "../freee";
import { getSetting } from "../settings";
import { JP_PREFECTURES } from "../shopify";
import type { DealForm } from "./types";

type FetchFn = typeof fetch;

export interface FreeeInvoiceResult {
  id: string;
  invoiceNumber: string;
  url: string;
  partnerCreated: boolean;
}

/** freee 請求書 API・会計 API（取引先）を呼ぶ */
export interface FreeeInvoiceApi {
  findPartner(companyId: number, name: string): Promise<{ id: number; name: string } | null>;
  createPartner(companyId: number, name: string): Promise<{ id: number }>;
  createInvoice(body: Record<string, unknown>): Promise<{ id: number; invoice_number: string }>;
}

export class FreeeInvoiceHttpApi implements FreeeInvoiceApi {
  constructor(
    private token: () => Promise<string>,
    private fetchImpl: FetchFn = fetch,
  ) {}

  private async call(path: string, init: RequestInit = {}): Promise<unknown> {
    const res = await this.fetchImpl(`${FREEE_API}${path}`, {
      ...init,
      headers: { "Content-Type": "application/json", ...(init.headers ?? {}), Authorization: `Bearer ${await this.token()}` },
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      if (res.status === 401 || res.status === 403) {
        throw new Error(
          `freee が受け付けませんでした（${res.status}）。freee のアプリ設定で「freee請求書」の権限を有効にし、設定画面から freee と連携し直してください`,
        );
      }
      throw new Error(`freee API ${res.status}${detail ? `: ${detail.slice(0, 300)}` : ""}`);
    }
    return res.json();
  }

  async findPartner(companyId: number, name: string) {
    const q = new URLSearchParams({ company_id: String(companyId), keyword: name, limit: "20" });
    const json = (await this.call(`/api/1/partners?${q}`)) as { partners?: Array<{ id: number; name: string }> };
    const norm = (v: string) => v.normalize("NFKC").replace(/\s+/g, "").toLowerCase();
    return (json.partners ?? []).find((p) => norm(p.name) === norm(name)) ?? null;
  }

  async createPartner(companyId: number, name: string) {
    const json = (await this.call("/api/1/partners", {
      method: "POST",
      body: JSON.stringify({ company_id: companyId, name: name.slice(0, 255) }),
    })) as { partner?: { id: number } };
    if (!json.partner?.id) throw new Error("freee から取引先の ID が返りませんでした");
    return { id: json.partner.id };
  }

  async createInvoice(body: Record<string, unknown>) {
    const json = (await this.call("/iv/invoices", { method: "POST", body: JSON.stringify(body) })) as {
      invoice?: { id: number; invoice_number: string };
    };
    if (!json.invoice?.id) throw new Error("freee から請求書の ID が返りませんでした");
    return json.invoice;
  }
}

export function freeeInvoiceApiFor(db: Db): FreeeInvoiceApi {
  return new FreeeInvoiceHttpApi(() => freeeAccessToken(db));
}

/** 請求先の名前（会社名があれば会社名、無ければ個人名） */
export function billToName(form: DealForm): string {
  return form.customer.company || form.customer.name;
}

/** freee の請求書の中身（POST /iv/invoices の本文） */
export function freeeInvoiceBody(form: DealForm, companyId: number, partnerId: number, today: string): Record<string, unknown> {
  const prefIndex = JP_PREFECTURES.findIndex(
    (p) => p === form.customer.province || p.replace(/[都道府県]$/, "") === form.customer.province.replace(/[都道府県]$/, ""),
  );
  const zip = form.customer.postalCode.normalize("NFKC").replace(/[^0-9-]/g, "");
  const price = (v: number) => (form.currency === "JPY" ? String(Math.round(v)) : v.toFixed(2));
  const lines: Array<Record<string, unknown>> = form.lines.map((l) => ({
    type: "item",
    description: l.description.slice(0, 255),
    quantity: l.quantity,
    unit_price: price(l.unitPrice),
    tax_rate: l.taxRate,
    ...(l.taxRate === 8 ? { reduced_tax_rate: true } : {}),
    ...(l.unit ? { unit: l.unit } : {}),
  }));
  if (form.shippingFee > 0) {
    const rate = form.lines.every((l) => l.taxRate === 0) ? 0 : 10;
    lines.push({ type: "item", description: "送料", quantity: 1, unit_price: price(form.shippingFee), tax_rate: rate });
  }
  return {
    company_id: companyId,
    billing_date: today,
    ...(form.dueDate ? { payment_date: form.dueDate } : {}),
    payment_type: "transfer",
    ...(form.subject ? { subject: form.subject.slice(0, 255) } : {}),
    tax_entry_method: form.taxIncluded ? "in" : "out",
    tax_fraction: "omit",
    withholding_tax_entry_method: "out",
    partner_id: partnerId,
    partner_title: form.customer.company ? "御中" : "様",
    ...(form.customer.company && form.customer.name ? { partner_contact_name: form.customer.name.slice(0, 255) } : {}),
    ...(form.customer.email ? { partner_contact_email_to: form.customer.email } : {}),
    ...(/^[0-9]{3}-?[0-9]{4}$/.test(zip) ? { partner_address_zipcode: zip } : {}),
    ...(form.customer.countryCode === "JP" && prefIndex >= 0 ? { partner_address_prefecture_code: prefIndex } : {}),
    ...(form.customer.city || form.customer.address1
      ? { partner_address_street_name1: `${form.customer.city}${form.customer.address1}`.slice(0, 255) }
      : {}),
    ...(form.customer.address2 ? { partner_address_street_name2: form.customer.address2.slice(0, 255) } : {}),
    ...(form.note ? { memo: form.note.slice(0, 2000) } : {}),
    lines,
  };
}

/**
 * freee に請求書を作る（未送付のまま。相手への送付は freee の画面で確かめてから行う）。
 * 取引先は名前が同じものを使い、無ければ作る
 */
export async function createFreeeInvoice(db: Db, api: FreeeInvoiceApi, form: DealForm, today: string): Promise<FreeeInvoiceResult> {
  const s = await getSetting(db, "freee");
  if (!s.refreshTokenEnc || !s.companyId) throw new FreeeNotConnectedError();
  const name = billToName(form);
  if (!name) throw new Error("請求先（会社名かお名前）を入れてください");
  const existing = await api.findPartner(s.companyId, name);
  const partnerId = existing?.id ?? (await api.createPartner(s.companyId, name)).id;
  const invoice = await api.createInvoice(freeeInvoiceBody(form, s.companyId, partnerId, today));
  return {
    id: String(invoice.id),
    invoiceNumber: invoice.invoice_number,
    // 請求書の画面の URL は API から返らないので、freee 請求書のトップを開き、番号で探してもらう
    url: "https://invoice.secure.freee.co.jp/",
    partnerCreated: !existing,
  };
}
