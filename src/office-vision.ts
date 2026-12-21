import { z } from 'zod';

const label = z.string().regex(/\S/);
const field = label.nullable();
const decimal = z.string().regex(/^\d{1,15}(?:\.\d{1,6})?$/).nullable();
const money = z.string().regex(/^-?\d{1,15}(?:\.\d{1,2})?$/);
const amount = money.nullable();
const uncertain = z.array(z.strictObject({ field: label, location: label }));
const item = z.strictObject({ description: field, hsn: field, bags: decimal, quantity: decimal, unit: field,
  rate: decimal, basis: z.enum(['unit', 'kg', 'quintal', 'bag']).nullable(), discount: amount, amount, gstRate: decimal });
export const billSchema = z.strictObject({
  seller: field, sellerGstin: field, address: field, pan: field, buyer: field, buyerGstin: field, shipTo: field,
  invoiceNo: field, date: field, placeOfSupply: field, items: z.array(item),
  adjustments: z.array(z.strictObject({ description: label, amount, gstRate: decimal })),
  taxable: amount, cgst: amount, sgst: amount, utgst: amount, igst: amount, roundOff: amount, roundEvidence: field, total: amount, uncertain,
});
export const checkerSchema = z.strictObject({
  findings: z.array(z.strictObject({ location: label, problem: label, expected: field, found: field })),
  evidence: z.array(label), assumed: z.array(label), uncertain,
  sums: z.array(z.strictObject({ location: label, terms: z.array(money).min(1), found: money })),
});

function scaled(value: string, places: number) {
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole + fraction.padEnd(places, '0'));
}
const paise = (value: string) => scaled(value, 2);
const scale = 1000000n;
const units = (value: string) => scaled(value, 6);
function format(n: bigint) {
  const abs = n < 0n ? -n : n;
  return `${n < 0n ? '-' : ''}${abs / 100n}.${String(abs % 100n).padStart(2, '0')}`;
}
function rounded(n: bigint, divisor: bigint) {
  return (n + (n < 0n ? -1n : 1n) * (divisor / 2n)) / divisor;
}
function lineValue(row: z.infer<typeof item>) {
  const { basis, rate, quantity, unit, bags, discount } = row;
  if (!basis || !rate || discount === null) return null;
  const qty = basis === 'bag' ? bags : quantity;
  if (!qty || (basis !== 'bag' && !unit)) return null;
  const kg = /^kgs?$/i.test(unit ?? '');
  if (basis === 'kg' && !kg) return null;
  if (basis === 'quintal' && !kg && !/^(qtl|quintal)s?$/i.test(unit ?? '')) return null;
  const divisor = basis === 'quintal' && kg ? 100n : 1n;
  return rounded(units(qty) * units(rate) * 100n, scale * scale * divisor) - paise(discount);
}

export function arithmetic(bill: z.infer<typeof billSchema>) {
  const issues: string[] = [];
  const lines = bill.items.map((row, i) => {
    const value = lineValue(row);
    if (value === null || row.amount === null) issues.push(`Line ${i + 1}: incomplete amount or basis`);
    else if (value !== paise(row.amount)) issues.push(`Line ${i + 1}: amount mismatch`);
    return value === null ? null : format(value);
  });
  const slabs = new Map<bigint, bigint>();
  let base = 0n;
  let complete = bill.items.length > 0;
  for (const row of [...bill.items, ...bill.adjustments]) {
    if (row.amount === null) { complete = false; continue; }
    const value = paise(row.amount);
    base += value;
    if (row.gstRate === null || units(row.gstRate) > 100n * scale) issues.push('GST rate missing or invalid');
    else {
      const rate = units(row.gstRate);
      slabs.set(rate, (slabs.get(rate) ?? 0n) + value);
    }
  }
  if (!complete || bill.taxable === null) issues.push('Incomplete base');
  else if (base !== paise(bill.taxable)) issues.push(`Base mismatch: expected ${format(base)}`);
  const { cgst, sgst, utgst, igst, total, roundOff } = bill;
  let difference = null;
  if (roundOff === null || (!bill.roundEvidence && (paise(roundOff) > 100n || paise(roundOff) < -100n))) issues.push('Missing round-off or printed evidence');
  if (cgst === null || sgst === null || utgst === null || igst === null) issues.push('Incomplete GST split');
  else if (complete) {
    const [c, s, u, i] = [cgst, sgst, utgst, igst].map(paise);
    if (i && (c || s || u) || s && u || c !== s + u || [c, s, u, i].some(n => n < 0n)) issues.push('Invalid GST split');
    if (!issues.includes('GST rate missing or invalid')) {
      let expected = 0n;
      for (const [rate, value] of slabs) expected += rounded(value * rate, (i ? 100n : 200n) * scale);
      if ((i || c) !== expected) issues.push(`GST component mismatch: expected ${format(expected)}`);
    }
    if (total !== null && roundOff !== null) {
      const gap = paise(total) - (base + c + s + u + i + paise(roundOff));
      difference = format(gap);
      if (gap) issues.push('Post-round total mismatch');
    }
  }
  if (total === null) issues.push('Missing grand total');
  return { lines, difference, issues };
}

export function checkReport(report: z.infer<typeof checkerSchema>) {
  const { findings } = report;
  const sums = report.sums.map(({ location, terms, found }) => {
    const expected = format(terms.reduce((n, term) => n + paise(term), 0n));
    if (paise(expected) !== paise(found)) findings.push({ location, problem: 'Sum mismatch', expected, found });
    return { location, expected, found };
  });
  return { verdict: findings.length ? `${findings.length} galtiyan mili` : 'Unverified review — owner confirmation required', ...report, sums };
}
