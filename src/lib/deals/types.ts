import { z } from "zod";

/**
 * メールのやり取りから作るもの（仕様：やり取り → Claude が読み取る → 人が確かめて直す → 作る）。
 * 相手への送付（請求書の送信・支払いリンクのメール）は自動ではしない。
 */
export const DEAL_KINDS = ["shopify_order", "shopify_invoice", "freee_invoice", "pdf_invoice"] as const;
export type DealKind = (typeof DEAL_KINDS)[number];

export const DEAL_KIND_LABELS: Record<DealKind, string> = {
  shopify_order: "注文を登録（Shopify）",
  shopify_invoice: "請求書（Shopify の支払いリンク）",
  freee_invoice: "請求書（freee）",
  pdf_invoice: "請求書（PDF）",
};

export function isDealKind(v: unknown): v is DealKind {
  return typeof v === "string" && (DEAL_KINDS as readonly string[]).includes(v);
}

/** 消費税率（%）。お茶は軽減税率 8%、送料は 10%、海外向けは 0% */
export const TAX_RATES = [8, 10, 0] as const;

const money = z.number().finite().min(0).max(100_000_000);

export const DealLineSchema = z.object({
  description: z.string().trim().min(1).max(200),
  quantity: z.number().int().min(1).max(100_000),
  unitPrice: money,
  /** Shopify の商品（gid://shopify/ProductVariant/…）。無ければ自由入力の品目 */
  variantId: z
    .string()
    .regex(/^gid:\/\/shopify\/ProductVariant\/\d+$/)
    .nullable(),
  taxRate: z.union([z.literal(8), z.literal(10), z.literal(0)]),
  unit: z.string().max(10).default(""),
});

export const DealFormSchema = z.object({
  customer: z.object({
    name: z.string().trim().max(100),
    company: z.string().trim().max(100),
    email: z.string().trim().max(200),
    phone: z.string().trim().max(40),
    postalCode: z.string().trim().max(20),
    /** 都道府県（日本）または州 */
    province: z.string().trim().max(60),
    city: z.string().trim().max(100),
    address1: z.string().trim().max(200),
    address2: z.string().trim().max(200),
    /** ISO 3166-1 の2文字（JP、US など） */
    countryCode: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/),
  }),
  currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/),
  lines: z.array(DealLineSchema).min(1).max(50),
  shippingFee: money,
  /** 単価が税込みか（日本の小売は税込み、卸・海外は税抜きが多い） */
  taxIncluded: z.boolean(),
  /** 請求書の支払期限 YYYY-MM-DD */
  dueDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable(),
  subject: z.string().trim().max(100),
  note: z.string().trim().max(2000),
});

export type DealLine = z.infer<typeof DealLineSchema>;
export type DealForm = z.infer<typeof DealFormSchema>;

export interface VariantOption {
  variantId: string;
  label: string;
  price: number;
  sku: string | null;
  available: boolean;
}

/** Claude が読み取った下書き（画面で直してから作る） */
export interface DealProposal {
  form: DealForm;
  /** 品目ごとの Shopify の候補（Shopify を使わないとき・見つからないときは空） */
  candidates: VariantOption[][];
  /** メールに書かれていなかったこと（人が埋める） */
  missing: string[];
}

export interface DealTotals {
  subtotal: number;
  /** 税率ごとの対象額（税抜き）と税額 */
  byRate: Array<{ rate: number; base: number; tax: number }>;
  tax: number;
  total: number;
}

const round = (v: number, currency: string) => (currency === "JPY" ? Math.round(v) : Math.round(v * 100) / 100);

/**
 * 合計を計算する（インボイス制度に合わせて税率ごとにまとめ、1回だけ端数を処理する）。
 * 送料は 10%（海外向けで品目が全て 0% のときは 0%）
 */
export function dealTotals(form: Pick<DealForm, "lines" | "shippingFee" | "taxIncluded" | "currency">): DealTotals {
  const groups = new Map<number, number>();
  for (const l of form.lines) groups.set(l.taxRate, (groups.get(l.taxRate) ?? 0) + l.unitPrice * l.quantity);
  if (form.shippingFee > 0) {
    const rate = shippingTaxRate(form.lines);
    groups.set(rate, (groups.get(rate) ?? 0) + form.shippingFee);
  }
  const byRate = [...groups.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([rate, amount]) => {
      if (form.taxIncluded) {
        const tax = round((amount * rate) / (100 + rate), form.currency);
        return { rate, base: round(amount - tax, form.currency), tax };
      }
      return { rate, base: round(amount, form.currency), tax: round((amount * rate) / 100, form.currency) };
    });
  const subtotal = round(
    byRate.reduce((s, g) => s + g.base, 0),
    form.currency,
  );
  const tax = round(
    byRate.reduce((s, g) => s + g.tax, 0),
    form.currency,
  );
  return { subtotal, byRate, tax, total: round(subtotal + tax, form.currency) };
}

export function shippingTaxRate(lines: Pick<DealLine, "taxRate">[]): 0 | 10 {
  return lines.length && lines.every((l) => l.taxRate === 0) ? 0 : 10;
}

export function formatMoney(amount: number, currency: string): string {
  if (currency === "JPY") return `¥${Math.round(amount).toLocaleString("ja-JP")}`;
  return `${amount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
}
