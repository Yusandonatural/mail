import { notFound } from "next/navigation";
import { and, eq } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { dealActions } from "@/lib/db/schema";
import { requireUser } from "@/lib/session";
import { isAdmin } from "@/lib/access";
import { getSetting } from "@/lib/settings";
import { DealFormSchema } from "@/lib/deals/types";
import { PrintButton } from "@/components/print-button";
import { InvoiceSheet } from "@/components/invoice-sheet";

export const metadata = { title: "請求書" };

/** アプリで作った請求書（PDF）。ブラウザの印刷から PDF に保存して、返信に添付する */
export default async function InvoicePrintPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!/^\d{1,9}$/.test(id)) notFound();
  const user = await requireUser();
  const db = await getDb();
  const row = (
    await db
      .select()
      .from(dealActions)
      .where(and(eq(dealActions.id, Number(id)), eq(dealActions.kind, "pdf_invoice")))
      .limit(1)
  )[0];
  if (!row || (row.userId !== user.id && !isAdmin(user))) notFound();
  const parsed = DealFormSchema.safeParse(row.form);
  if (!parsed.success) notFound();
  const form = parsed.data;
  const issuer = await getSetting(db, "invoiceIssuer");

  return (
    <div className="invoice-page">
      <div className="invoice-tools">
        <PrintButton />
        <span className="meta">送り先で「PDF に保存」を選ぶと PDF になります。保存した PDF を返信に添付してください。</span>
      </div>
      <InvoiceSheet form={form} issuer={issuer} reference={row.reference} issuedAt={row.createdAt} />
    </div>
  );
}
