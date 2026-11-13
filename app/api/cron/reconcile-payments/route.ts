// app/api/cron/reconcile-payments/route.ts
//
// Safety net: finds payments that are successful on Paystack but not "paid"
// in our database, and fixes them. Also reports possible double charges.
//
// Protected by CRON_SECRET: callers must send  Authorization: Bearer <CRON_SECRET>

import { NextRequest, NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import "@/lib/registerModels";
import PaymentRecordModel from "@/models/PaymentRecord";
import ReportCardModel from "@/models/ReportCard";
import { PaymentStatus } from "@/types/enums";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

type PsTx = {
  reference: string;
  amount: number;
  paid_at?: string;
  metadata?:
    | {
        studentId?: string;
        sessionId?: string;
        termId?: string;
        type?: string;
      }
    | string
    | null;
};

async function fetchSuccessful(since: Date): Promise<PsTx[]> {
  const all: PsTx[] = [];
  let page = 1;
  let pageCount = 1;
  do {
    const url =
      `https://api.paystack.co/transaction?status=success&perPage=100&page=${page}` +
      `&from=${encodeURIComponent(since.toISOString())}`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}` },
      cache: "no-store",
    });
    if (!res.ok) throw new Error(`Paystack ${res.status}: ${await res.text()}`);
    const json = (await res.json()) as {
      data: PsTx[];
      meta?: { pageCount?: number };
    };
    all.push(...json.data);
    pageCount = json.meta?.pageCount ?? 1;
    page++;
  } while (page <= pageCount && page <= 20); // hard cap: 2,000 transactions
  return all;
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return NextResponse.json(
      { error: "CRON_SECRET is not set on this deployment" },
      { status: 500 },
    );
  }
  if (request.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json(
      { error: "Unauthorized", secretLength: secret.length },
      { status: 401 },
    );
  }

  try {
    await connectDB();

    // Look back 3 days by default; ?days=30 to go further
    const daysParam = Number(request.nextUrl.searchParams.get("days") ?? "3");
    const days = Math.min(Math.max(daysParam || 3, 1), 120);
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

    const txs = await fetchSuccessful(since);

    const fixed: string[] = [];
    const failed: string[] = [];
    const seen = new Map<string, string[]>();

    for (const tx of txs) {
      let meta = tx.metadata;
      if (typeof meta === "string") {
        try {
          meta = JSON.parse(meta);
        } catch {
          meta = null;
        }
      }
      const m = meta as {
        studentId?: string;
        sessionId?: string;
        termId?: string;
        type?: string;
      } | null;
      if (!m?.studentId || !m.sessionId || !m.termId || !m.type) continue;

      const key = {
        student: m.studentId,
        session: m.sessionId,
        term: m.termId,
        type: m.type,
      };

      // Track possible double charges (same student/term/type paid twice)
      const k = `${m.studentId}|${m.sessionId}|${m.termId}|${m.type}`;
      seen.set(k, [...(seen.get(k) ?? []), tx.reference]);

      const rec = await PaymentRecordModel.findOne(key).lean();
      if (rec && rec.status === PaymentStatus.PAID) continue;

      try {
        await PaymentRecordModel.findOneAndUpdate(
          key,
          {
            $set: {
              status: PaymentStatus.PAID,
              amount: tx.amount / 100,
              paidAt: tx.paid_at ? new Date(tx.paid_at) : new Date(),
              paymentMethod: "paystack",
              paystackReference: tx.reference,
            },
          },
          { upsert: true },
        );
        if (m.type === "report_card") {
          await ReportCardModel.findOneAndUpdate(
            { student: m.studentId, session: m.sessionId, term: m.termId },
            { $set: { paymentStatus: PaymentStatus.PAID, paidAt: new Date() } },
          );
        }
        fixed.push(tx.reference);
      } catch (e) {
        failed.push(`${tx.reference}: ${(e as Error).message}`);
      }
    }

    const possibleDoubleCharges = [...seen.entries()]
      .filter(([, refs]) => refs.length > 1)
      .map(([k, refs]) => ({ payment: k, references: refs }));

    if (fixed.length || failed.length || possibleDoubleCharges.length) {
      console.warn(
        "[reconcile-payments]",
        JSON.stringify({ fixed, failed, possibleDoubleCharges }),
      );
    }

    return NextResponse.json({
      success: true,
      checked: txs.length,
      fixed: fixed.length,
      fixedReferences: fixed,
      failed,
      possibleDoubleCharges,
    });
  } catch (error) {
    console.error("[reconcile-payments] error:", error);
    return NextResponse.json(
      { success: false, error: error instanceof Error ? error.message : "Error" },
      { status: 500 },
    );
  }
}