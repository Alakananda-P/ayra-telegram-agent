import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

const text = z.string().trim().min(1).max(250);
const money = z.string().regex(/^\d{1,12}(?:\.\d{1,2})?$/);
const signed = z.string().regex(/^[+-]?\d{1,12}(?:\.\d{1,2})?$/);
const decimal = z.string().regex(/^\d{1,9}(?:\.\d{1,6})?$/);
const product = { item: text, unit: text };
const line = z.strictObject({ ...product, actual: decimal, rate: decimal.describe('Documented ex-GST price per actual unit'),
  base: money, gstPercent: decimal, cgst: money, sgst: money, igst: money });
const sale = z.strictObject({ party: text, date: z.iso.date(), number: text, source: text,
  sourceConfirmed: z.boolean().describe('Original sale, date, firm, units, place of supply and tax treatment verified'),
  duplicateStatus: z.enum(['clear','duplicate','unknown']), supply: z.enum(['intra','inter']),
  lines: z.array(line).min(1).max(500), total: money,
  rounding: z.strictObject({ signed, confirmed: z.boolean(), printed: signed.optional(), evidence: text.optional() }).optional() });
const input = z.strictObject({ firmId: z.enum(['01','02','03']), month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  credits: z.array(z.strictObject({ party: text, amount: money, source: text })).max(1000).describe('One confirmed credit balance per party'),
  stock: z.array(z.strictObject({ ...product, available: decimal, source: text })).max(5000).describe('Stock Summary available before these sales, once per item/unit'),
  sales: z.array(sale).max(500) });

function units(value: string, scale = 2) {
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole + fraction.padEnd(scale, '0'));
}
function format(value: bigint) {
  return `${value / 100n}.${String(value % 100n).padStart(2,'0')}`;
}
const key = (item: string, unit: string) => JSON.stringify([item, unit]).toLowerCase();
const benchmarks = z.array(z.tuple([text, text, money]));
async function history(dataDir: string, firmId: string, requested: Set<string>) {
  if (!requested.size) return [];
  try {
    const file = JSON.parse(await fs.readFile(path.join(dataDir, 'bot', 'tally', 'cloud-rates.json'), 'utf8'));
    return benchmarks.parse(file[firmId]).filter(([item, unit]) => requested.has(key(item, unit)))
      .map(([item, unit, average]) => ({ item, unit, average }));
  } catch { return []; }
}

export function cloudSalesTool(dataDir: string) {
  return {
    name: 'review_month_end_sales',
    description: 'Read-only month-end reconciliation for one supported firm, YYYY-MM. Original invoices only, ISO dates, decimal strings, actual units, line-level GST amounts (zero if absent). No live verification or posting. Historical purchase averages are not selling prices.',
    inputSchema: input.shape,
    handler: async (args: unknown) => {
      const reply = (text: string, isError = false) => ({ content: [{ type: 'text' as const, text }], isError });
      const parsed = input.safeParse(args);
      if (!parsed.success) return reply('Invalid review field: ' + parsed.error.issues[0].path.join('.'), true);
      const { firmId, month, credits, stock, sales } = parsed.data;
      const balances = new Map<string, { party: string; credit: bigint; documented: bigint }>();
      for (const row of credits) {
        const id = row.party.toLowerCase();
        if (balances.has(id)) return reply('Duplicate party balance', true);
        balances.set(id, { party: row.party, credit: units(row.amount), documented: 0n });
      }
      const available = new Map<string, bigint>();
      for (const row of stock) {
        const id = key(row.item, row.unit);
        if (available.has(id)) return reply('Duplicate stock summary row', true);
        available.set(id, units(row.available, 6));
      }
      const numbers = new Set<string>(), duplicates = new Set<string>();
      const demand = new Map<string, bigint>();
      for (const invoice of sales) {
        const number = invoice.number.toLowerCase();
        if (numbers.has(number)) duplicates.add(number);
        numbers.add(number);
        for (const row of invoice.lines) {
          const id = key(row.item, row.unit);
          demand.set(id, (demand.get(id) ?? 0n) + units(row.actual, 6));
        }
      }
      const held = [], reviewed = [];
      const requested = new Set<string>();
      for (const invoice of sales) {
        const { party, number, date, source, rounding } = invoice;
        const reasons = new Set<string>();
        if (!invoice.sourceConfirmed) reasons.add('Unconfirmed source');
        if (!date.startsWith(month + '-')) reasons.add('Outside review month');
        if (duplicates.has(number.toLowerCase()) || invoice.duplicateStatus !== 'clear') reasons.add('Duplicate number or books check not clear');
        let sum = 0n;
        for (const row of invoice.lines) {
          const id = key(row.item, row.unit);
          if (!available.has(id) || available.get(id)! < demand.get(id)!) reasons.add(`Stock missing, unit mismatch or insufficient: ${row.item} ${row.unit}`);
          const qty = units(row.actual, 6), rate = units(row.rate, 6), base = units(row.base);
          if (!qty || !rate || !base || (qty * rate + 5000000000n) / 10000000000n !== base) reasons.add(`Quantity/rate/base mismatch: ${row.item}`);
          const percent = units(row.gstPercent, 6), intra = invoice.supply === 'intra';
          const half = intra ? (base * percent + 100000000n) / 200000000n : 0n;
          const full = intra ? 0n : (base * percent + 50000000n) / 100000000n;
          if (percent > 100000000n || units(row.cgst) !== half || units(row.sgst) !== half || units(row.igst) !== full)
            reasons.add(`GST mismatch: ${row.item}`);
          sum += base + units(row.cgst) + units(row.sgst) + units(row.igst);
        }
        if (rounding) {
          const adjustment = units(rounding.signed);
          if (!rounding.confirmed || (rounding.printed !== undefined && units(rounding.printed) !== adjustment) ||
            ((adjustment > 100n || adjustment < -100n) && (!rounding.printed || !rounding.evidence))) reasons.add('Rounding not confirmed or printed evidence mismatch');
          sum += adjustment;
        }
        if (sum <= 0n || sum !== units(invoice.total)) reasons.add('Invoice total mismatch');
        const ref = { number, party, date, source };
        if (reasons.size) held.push({ ...ref, reasons: [...reasons] });
        else {
          reviewed.push(ref);
          for (const row of invoice.lines) requested.add(key(row.item, row.unit));
          const id = party.toLowerCase();
          const balance = balances.get(id) ?? { party, credit: 0n, documented: 0n };
          balance.documented += sum;
          balances.set(id, balance);
        }
      }
      const parties = [...balances.values()].map(({ party, credit, documented }) => ({
        party, credit: format(credit), documented: format(documented),
        unmatchedCredit: format(credit > documented ? credit - documented : 0n),
        excessSales: format(documented > credit ? documented - credit : 0n),
        status: credit > documented ? 'unresolved advance/reco' : credit < documented ? 'sales exceed credit/reco' : 'amounts equal only',
      }));
      const historicalPurchaseExGST = await history(dataDir, firmId, requested);
      return reply(JSON.stringify({ firmId, month, parties, reviewed, held, historicalPurchaseExGST }));
    },
  };
}
