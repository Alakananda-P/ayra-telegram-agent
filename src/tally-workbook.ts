import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { z } from 'zod';
import { tallyMasterChecker } from './tally-catalog.js';

const headers = [
  'Voucher Date', 'Voucher Type Name', 'Voucher Number', 'Reference No.', 'Reference Date',
  'Buyer/Supplier - Address', 'Buyer/Supplier - Pincode', 'Ledger Name', 'Ledger Amount', 'Ledger Amount Dr/Cr',
  'Item Name', 'Actual Quantity', 'Billed Quantity', 'Quantity UOM', 'Item Rate', 'Item Rate per', 'Item Amount',
  'Change Mode ', 'Voucher Narration', 'Buyer/Supplier - Mailing Name', 'Buyer/Supplier - Country',
  'Buyer/Supplier - State', 'Buyer/Supplier - GST Registration Type', 'Buyer/Supplier - GSTIN/UIN',
  'Buyer/Supplier - Place of Supply', 'GST Registration', 'Consignee - Mailing Name', 'Consignee - Address',
  'Consignee - Pincode', 'Consignee - Country', 'Consignee - State', 'Consignee - GSTIN/UIN',
];
const text = z.string().min(1).max(1000).regex(/^\S(?:[\s\S]*\S)?$/);
const money = z.string().regex(/^\d{1,12}(?:\.\d{1,2})?$/);
const signed = z.string().regex(/^[+-]?\d{1,12}(?:\.\d{1,2})?$/);
const decimal = z.string().regex(/^\d{1,9}(?:\.\d{1,6})?$/);
const address = {
  name: text, address: text, pincode: text, country: text, state: text,
  gstin: z.string().regex(/^[0-9A-Z]{15}$/).optional(),
};
const posting = z.strictObject({ ledger: text, amount: money });
const slab = text.nullable().describe('Tax slab id, or explicit null for no taxable base effect.');
const item = z.strictObject({ name: text, actual: decimal, billed: decimal, uom: text, rate: decimal, per: text, amount: money });
const voucher = z.strictObject({
  source: text, type: z.enum(['Sales','Purchase','Journal']), number: text, date: z.iso.date(), reference: text, referenceDate: z.iso.date(),
  originalTotal: money, party: posting.extend({ ...address, registrationType: text }), consignee: z.strictObject(address).optional(),
  placeOfSupply: text, narration: text.optional(),
  groups: z.array(posting.extend({ slab, items: z.array(item).max(500) })).min(1).max(100),
  adjustments: z.array(posting.extend({ kind: z.enum(['charge','discount']), slab })).max(100),
  taxes: z.array(z.strictObject({ id: text, base: money, rate: decimal.describe('Full GST percent'),
    igst: posting.optional(), cgst: posting.optional(), sgst: posting.optional(), utgst: posting.optional() })).max(100),
  rounding: z.strictObject({ ledger: text, signed, confirmed: z.boolean(), printed: signed.optional(), evidence: text.optional() }).optional(),
  mastersConfirmed: z.boolean(), duplicateStatus: z.enum(['clear','duplicate','unknown']), uncertain: z.array(text),
  sourceConfirmed: z.boolean().describe('All source lines, tax treatment, company, numbering and original totals checked.'),
});
const input = z.strictObject({ company: text, gstRegistration: text, vouchers: z.array(voucher).min(1).max(500) });
type Voucher = z.infer<typeof voucher>;
type Row = (string | number | Date | null)[];
class Hold extends Error {}
function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Hold(reason);
}
function units(value: string, scale = 2) {
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole + fraction.padEnd(scale, '0'));
}
function halfUp(n: bigint, divisor: bigint) {
  return (n + divisor / 2n) / divisor;
}
function format(n: bigint) {
  return `${n / 100n}.${String(n % 100n).padStart(2,'0')}`;
}
function balance(rows: Row[], total: bigint) {
  let debit = 0n, credit = 0n;
  for (const row of rows) {
    if (row[7] == null) continue;
    const amount = row[8];
    check(typeof amount === 'number' && amount > 0 && Number(amount.toFixed(2)) === amount, 'Invalid posting amount');
    const cents = units(amount.toFixed(2));
    if (row === rows[0]) check(cents === total, 'Party posting differs from original total');
    if (row[9] === 'Dr') debit += cents;
    else if (row[9] === 'Cr') credit += cents;
    else throw new Hold('Missing posting side');
  }
  check(debit === credit, 'Debits and credits differ');
  return { debit: format(debit), credit: format(credit) };
}

function build(v: Voucher, registration: string) {
  check(v.sourceConfirmed && !v.uncertain.length, `Confirm original bill and uncertainties: ${v.uncertain.join(', ')}`);
  check(v.mastersConfirmed, 'Confirm exact masters');
  check(v.duplicateStatus === 'clear', 'Confirm duplicate check against books');
  check(v.date >= '1900-03-01' && v.referenceDate >= '1900-03-01', 'Invalid Excel date');
  const p = v.party, c = v.consignee, journal = v.type === 'Journal';
  check(p.gstin || /^(unregistered|consumer)$/i.test(p.registrationType), 'Confirm party GSTIN');
  check(journal || c, 'Confirm consignee');
  const total = units(v.originalTotal);
  check(total > 0n && total === units(p.amount), 'Party posting differs from original total');
  const normal = v.type === 'Sales' ? 'Cr' : 'Dr', opposite = normal === 'Dr' ? 'Cr' : 'Dr';
  const rows: Row[] = [[new Date(v.date), v.type, v.number, v.reference, new Date(v.referenceDate), p.address, p.pincode,
    p.ledger, Number(p.amount), opposite, ...Array(7).fill(null), journal ? 'As Voucher' : 'Item Invoice', v.narration ?? null,
    p.name, p.country, p.state, p.registrationType, p.gstin ?? null, v.placeOfSupply, registration,
    c?.name ?? null, c?.address ?? null, c?.pincode ?? null, c?.country ?? null, c?.state ?? null, c?.gstin ?? null]];
  const bases = new Map<string,bigint>();
  let subtotal = 0n;
  function post(line: z.infer<typeof posting>, id: string | null, subtract = false) {
    const amount = units(line.amount);
    check(amount > 0n && line.ledger !== p.ledger, 'Check component ledger and positive amount');
    const delta = subtract ? -amount : amount;
    subtotal += delta;
    if (id !== null) bases.set(id, (bases.get(id) ?? 0n) + delta);
    const row: Row = [...Array(7).fill(null), line.ledger, Number(line.amount), subtract ? opposite : normal];
    rows.push(row);
    return row;
  }
  for (const g of v.groups) {
    check(journal === !g.items.length, 'Item invoices require inventory; Journal requires ledger-only groups');
    const first = post(g, g.slab);
    let sum = 0n;
    for (const [index, i] of g.items.entries()) {
      check(i.per === i.uom && units(i.actual,6) > 0n && units(i.amount) > 0n, 'Check units and quantities');
      check(halfUp(units(i.billed,6) * units(i.rate,6), 10_000_000_000n) === units(i.amount), `Billed quantity × rate mismatch: ${i.name}`);
      sum += units(i.amount);
      const row = index ? Array(10).fill(null) : first;
      row.push(i.name, Number(i.actual), Number(i.billed), i.uom, Number(i.rate), i.per, Number(i.amount));
      if (index) rows.push(row);
    }
    check(journal || sum === units(g.amount), `Item total mismatch: ${g.ledger}`);
  }
  for (const a of v.adjustments) post(a, a.slab, a.kind === 'discount');
  check(new Set(v.taxes.map(t => !!t.igst)).size <= 1, 'Mixed GST regimes');
  for (const tax of v.taxes) {
    const base = units(tax.base), rate = units(tax.rate,6);
    check(base > 0n && bases.get(tax.id) === base, `Check taxable base: ${tax.id}`);
    bases.delete(tax.id);
    check(rate > 0n && rate <= 100_000_000n, 'Invalid GST rate');
    check(tax.igst ? !tax.cgst && !tax.sgst && !tax.utgst : tax.cgst && (!!tax.sgst !== !!tax.utgst), 'Confirm IGST or paired GST');
    const parts = tax.igst ? [tax.igst] : [tax.cgst!, (tax.sgst ?? tax.utgst)!];
    check(new Set(parts.map(x => x.ledger)).size === parts.length, 'Separate GST ledgers required');
    const expected = halfUp(base * rate, 100_000_000n * BigInt(parts.length));
    for (const part of parts) {
      check(units(part.amount) === expected, `GST mismatch: ${part.ledger}, expected ${format(expected)}`);
      post(part, null);
    }
  }
  check(!bases.size, 'Missing GST slab');
  const delta = total - subtotal, r = v.rounding;
  if (r) {
    check(r.confirmed && delta !== 0n && units(r.signed) === delta && subtotal > 0n, 'Confirm exact signed round off');
    check(r.printed === undefined || units(r.printed) === delta, 'Printed round off mismatch');
    const magnitude = delta < 0n ? -delta : delta;
    check(magnitude <= 100n || (r.printed !== undefined && r.evidence), 'Above INR 1 requires printed signed round off and source evidence');
    check(!rows.some(row => row[7] === r.ledger), 'Use a separate round off ledger');
    post({ ledger: r.ledger, amount: format(magnitude) }, null, delta < 0n);
  }
  check(total === subtotal, 'Original total mismatch; check components and genuine rounding');
  return { rows, ...balance(rows, total) };
}

async function save(cwd: string, batches: Row[][]) {
  const book = new ExcelJS.Workbook(), sheet = book.addWorksheet('Accounting Voucher');
  sheet.addRow(headers).font = { bold: true };
  for (const batch of batches) {
    for (const values of batch) {
      const row = sheet.addRow(values);
      if (values[0]) {
        for (const col of [6,28]) if (values[col-1]) row.getCell(col).alignment = { wrapText: true };
        for (const col of [1,5]) row.getCell(col).numFmt = 'DD-MM-YYYY';
        for (const col of [7,29]) row.getCell(col).numFmt = '@';
      }
      for (const col of [9,17]) if (values[col-1] != null) row.getCell(col).numFmt = '0.00';
    }
  }
  const bytes = await book.xlsx.writeBuffer();
  const root = path.resolve(cwd), dir = path.join(root, 'output');
  check((await lstat(root)).isDirectory() && path.relative(root, await realpath(root)) === '', 'Unsafe project directory');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const safeDir = async () => check((await lstat(dir)).isDirectory() && path.relative(dir, await realpath(dir)) === '', 'Unsafe output directory');
  await safeDir();
  const name = `tally-${randomUUID()}.xlsx`, file = path.join(dir, name);
  const handle = await open(file, 'wx', 0o600);
  try {
    try { await handle.writeFile(Buffer.from(bytes)); } finally { await handle.close(); }
    await safeDir();
    check((await lstat(file)).isFile(), 'Unsafe workbook path');
    const reopened = await new ExcelJS.Workbook().xlsx.readFile(file);
    const s = reopened.worksheets[0];
    check(reopened.worksheets.length === 1 && s.name === sheet.name && s.columnCount === headers.length && s.rowCount === sheet.rowCount, 'Workbook structure mismatch');
    let n = 0;
    function verify(expected: Row): Row {
      const row = s.getRow(++n);
      return headers.map((_, i) => {
        const cell = row.getCell(i+1), actual = cell.value, value = expected[i] ?? null;
        check(value instanceof Date ? actual instanceof Date && +actual === +value && cell.numFmt === 'DD-MM-YYYY' : actual === value, `Workbook mismatch at ${cell.address}`);
        return actual as Row[number];
      });
    }
    verify(headers);
    for (const batch of batches) balance(batch.map(verify), units(String(batch[0][8])));
    return `output/${name}`;
  } catch (error) {
    await safeDir();
    await unlink(file);
    throw error;
  }
}

export function tallyWorkbookTool(cwd: string, dataDir?: string) {
  return {
    name: 'prepare_tally_import',
    description: 'Prepare and reopen a verified-only Accounting Voucher XLSX for one company/registration. Decimal strings, ISO dates, positive postings. Explicit slab per group and adjustment; null means no tax effect. Supply signed rounding only when genuine, printed amount whenever shown and source evidence above INR 1. Never guesses masters or checks live books. Returns project-relative file if any, verified, held and duplicates.',
    inputSchema: input.shape,
    handler: async (args: unknown) => {
      const reply = (text: string, isError = false) => ({ content: [{ type: 'text' as const, text }], isError });
      const parsed = input.safeParse(args);
      if (!parsed.success) return reply('Invalid Tally arguments: ' + parsed.error.issues[0].path.join('.'), true);
      const { company, gstRegistration, vouchers } = parsed.data;
      const checkMasters = dataDir === undefined ? undefined : await tallyMasterChecker(dataDir, company);
      const batches: Row[][] = [];
      const verified = [], held = [], duplicates = [];
      const invoice = (v: Voucher) => JSON.stringify([v.type,v.party.ledger,v.reference,v.referenceDate]).toLowerCase();
      const number = (v: Voucher) => JSON.stringify([v.type,v.number]).toLowerCase();
      const repeated = (key: (v: Voucher) => string) => {
        const seen = new Set<string>(), collisions = new Set<string>();
        for (const v of vouchers) {
          const id = key(v);
          if (seen.has(id)) collisions.add(id);
          seen.add(id);
        }
        return collisions;
      };
      const invoices = repeated(invoice), numbers = repeated(number);
      for (const v of vouchers.sort((a,b) => a.date.localeCompare(b.date))) {
        const info = { source: v.source, type: v.type, number: v.number, reference: v.reference, originalTotal: v.originalTotal };
        if (v.duplicateStatus === 'duplicate' || invoices.has(invoice(v))) {
          duplicates.push({ ...info, reason: v.duplicateStatus === 'duplicate' ? 'Already recorded' : 'Repeated batch invoice; reconcile copies' });
          continue;
        }
        try {
          check(!numbers.has(number(v)), 'Repeated voucher number for type');
          const reasons = checkMasters?.(v);
          if (reasons?.length) throw new Hold(reasons.join('; '));
          const { rows, debit, credit } = build(v, gstRegistration);
          batches.push(rows);
          verified.push({ ...info, debit, credit, rows: rows.length });
        } catch (error) {
          if (!(error instanceof Hold)) throw error;
          held.push({ ...info, reason: error.message });
        }
      }
      try {
        const file = batches.length ? await save(cwd, batches) : undefined;
        return reply(JSON.stringify({ company, gstRegistration, received: vouchers.length, file, verified, held, duplicates }));
      } catch (error) {
        return reply(error instanceof Hold ? error.message : 'Unable to safely write and verify workbook.', true);
      }
    },
  };
}
