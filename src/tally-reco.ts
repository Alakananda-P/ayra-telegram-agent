import { z } from 'zod';

const text = z.string().min(1).max(100).regex(/^\S(?:[^\r\n]*\S)?$/);
const money = z.string().regex(/^\d{1,12}(?:\.\d{1,2})?$/);
const signed = z.string().regex(/^-?\d{1,12}(?:\.\d{1,2})?$/);
const firm = { company: text, branch: text, gstRegistration: text };
const scope = { ...firm, period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/) };
const reference = { number: text, date: z.iso.date() };
const taxes = { cgst: money, sgst: money, igst: money, cess: money };
const taxKeys = ['cgst', 'sgst', 'igst', 'cess'] as const;
const amounts = ['taxable', ...taxKeys] as const;
const document = z.strictObject({ ...scope, ...reference, ...taxes, taxable: money,
  gstin: z.string().regex(/^[0-9A-Z]{15}$/).describe('Counterparty GSTIN'), type: z.enum(['invoice', 'credit', 'debit']),
  original: z.strictObject(reference).optional().describe('Required for notes; original invoice number and date'), version: text.optional(),
}).refine(d => d.type === 'invoice' || !!d.original);
const reconciliation = z.strictObject({ ...scope, comparison: z.enum(['2B', 'GSTR1']),
  books: z.array(document).max(2000), portal: z.array(document).max(2000),
  filed3B: z.strictObject({ ...scope, basis: z.enum(['4A(5)', '4(C)', '3.1(a)']), cgst: signed, sgst: signed, igst: signed, cess: signed }).optional(),
});
type Document = z.infer<typeof document>;

function paise(value: string) {
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole + fraction.padEnd(2, '0'));
}
function format(value: bigint) {
  const digits = String(value < 0n ? -value : value).padStart(3, '0');
  return (value < 0n ? '-' : '') + digits.slice(0, -2) + '.' + digits.slice(-2);
}

function totals(rows: Document[]) {
  const sum = (kind?: Document['type']) => Object.fromEntries(amounts.map(key => {
    let total = 0n;
    for (const row of rows) {
      if (kind && row.type !== kind) continue;
      total += !kind && row.type === 'credit' ? -paise(row[key]) : paise(row[key]);
    }
    return [key, format(total)];
  }));
  return { gross: sum('invoice'), creditNotes: sum('credit'), debitNotes: sum('debit'), net: sum() };
}

function reply(data: object | string) {
  return { content: [{ type: 'text' as const, text: typeof data === 'string' ? data : JSON.stringify(data) }], isError: typeof data === 'string' };
}

async function reconcile(args: unknown) {
  const parsed = reconciliation.safeParse(args);
  if (!parsed.success) return reply('Invalid GST arguments: ' + parsed.error.issues[0].path.join('.'));
  const { books, portal, filed3B, comparison, ...batch } = parsed.data;
  const outside = (row: typeof batch) => row.company !== batch.company || row.branch !== batch.branch ||
    row.gstRegistration !== batch.gstRegistration || row.period !== batch.period;
  if (books.some(outside) || portal.some(outside) || (filed3B && outside(filed3B))) return reply('Mixed company, branch, registration or return period.');
  if (filed3B && (comparison === 'GSTR1') !== (filed3B.basis === '3.1(a)')) return reply('Incompatible filed 3B basis.');

  const groups = new Map<string, { books: Document[]; portal: Document[] }>();
  for (const side of ['books', 'portal'] as const) {
    for (const row of parsed.data[side]) {
      const key = JSON.stringify([row.gstin, row.type, row.number]);
      const group = groups.get(key) ?? { books: [], portal: [] };
      group[side].push(row);
      groups.set(key, group);
    }
  }
  const counts = { duplicate: 0, missingBooks: 0, missingPortal: 0, mismatch: 0 };
  const issues = [];
  let matched = 0;
  for (const group of groups.values()) {
    const [a] = group.books, [b] = group.portal;
    const fields: string[] = [];
    let reason: keyof typeof counts;
    if (group.books.length > 1 || group.portal.length > 1) reason = 'duplicate';
    else if (!a) reason = 'missingBooks';
    else if (!b) reason = 'missingPortal';
    else {
      if (a.date !== b.date) fields.push('date');
      if (a.version !== b.version) fields.push('version');
      if (a.original?.number !== b.original?.number || a.original?.date !== b.original?.date) fields.push('original');
      for (const key of amounts) if (paise(a[key]) !== paise(b[key])) fields.push(key);
      if (!fields.length) { matched++; continue; }
      reason = 'mismatch';
    }
    counts[reason]++;
    if (issues.length < 20) issues.push({ reason, fields, books: a, portal: b, booksCount: group.books.length, portalCount: group.portal.length });
  }
  const bookTotals = totals(books), portalTotals = totals(portal);
  const variance = (filed: NonNullable<typeof filed3B>, source: typeof bookTotals) => Object.fromEntries(
    taxKeys.map(key => [key, format(paise(filed[key]) - paise(source.net[key]))]));
  return reply({ ...batch, comparison, matched, counts, issues, omitted: groups.size - matched - issues.length,
    books: bookTotals, portal: portalTotals,
    basis: 'Raw source rows including duplicates. Gross invoices + debit notes - credit notes = net. Duplicate samples show first row per side.',
    filed3B: filed3B && { ...filed3B, minusBooks: variance(filed3B, bookTotals), minusPortal: variance(filed3B, portalTotals),
      review: 'Unadjusted tax differences only. Trace RCM, eligibility, reversals, timing, notes, amendments and prior credits independently.' } });
}

const account = { ...firm, party: text, invoice: text };
const settlement = { ...account, reference: text, date: z.iso.date(), amount: money };
const payment = z.strictObject({ ...scope, ...settlement, mode: z.enum(['bank', 'cash']), ledger: text,
  outstanding: z.strictObject({ ...account, beforeSettlements: money, advances: money, confirmedNet: money }),
  priorPayments: z.array(z.strictObject(settlement)).max(1000),
  recordsConfirmed: z.boolean().describe('Verified booked payable, party role, ledgers, current outstanding, advances and complete prior settlements'),
  proofConfirmed: z.boolean(), duplicateCheckClear: z.boolean(), approved: z.boolean().describe('Explicit current owner approval for this exact payment'),
  cashLimitsReviewed: z.boolean().optional().describe('Professional review of cash limits and aggregation; never split to avoid restrictions'),
});

async function review(args: unknown) {
  const parsed = payment.safeParse(args);
  if (!parsed.success) return reply('Invalid payment arguments: ' + parsed.error.issues[0].path.join('.'));
  const { outstanding, priorPayments, recordsConfirmed, proofConfirmed, duplicateCheckClear, approved, cashLimitsReviewed, ...draft } = parsed.data;
  const reasons = new Set<string>();
  const different = (row: Pick<typeof draft, keyof typeof account>) =>
    row.company !== draft.company || row.branch !== draft.branch || row.gstRegistration !== draft.gstRegistration ||
    row.party !== draft.party || row.invoice !== draft.invoice;
  if (different(outstanding) || priorPayments.some(different)) reasons.add('Company, registration, branch, party or invoice mismatch');
  if (!draft.date.startsWith(draft.period)) reasons.add('Payment outside period');
  if (draft.party.toLowerCase() === draft.ledger.toLowerCase()) reasons.add('Identical payment ledgers');
  if (!recordsConfirmed) reasons.add('Payable or records unconfirmed');
  if (!proofConfirmed) reasons.add('Missing proof');
  if (!duplicateCheckClear) reasons.add('Duplicate check pending');
  if (!approved) reasons.add('Approval required');
  if (draft.mode === 'cash' && !cashLimitsReviewed) reasons.add('Cash limits and aggregation review required');
  const references = new Set([draft.reference.toLowerCase()]);
  const amount = paise(draft.amount);
  let net = paise(outstanding.beforeSettlements) - paise(outstanding.advances);
  for (const prior of priorPayments) {
    const ref = prior.reference.toLowerCase();
    const paid = paise(prior.amount);
    if (references.has(ref) || (prior.date === draft.date && paid === amount)) reasons.add('Possible duplicate payment');
    if (prior.date > draft.date || paid === 0n) reasons.add('Invalid prior payment');
    references.add(ref);
    net -= paid;
  }
  if (net !== paise(outstanding.confirmedNet)) reasons.add('Outstanding does not reconcile');
  if (amount === 0n || amount > net) reasons.add('Invalid or excess payment');
  if (reasons.size) return reply({ status: 'hold', reasons: [...reasons], rows: [] });
  return reply({ status: 'draft', ...draft, remaining: format(net - amount), rows: [
    { ledger: draft.party, side: 'Dr', amount: format(amount) }, { ledger: draft.ledger, side: 'Cr', amount: format(amount) },
  ] });
}

export function tallyRecoTools() {
  return [
    { name: 'reconcile_tally_gst', inputSchema: reconciliation.shape, handler: reconcile,
      description: 'Read-only registered documents: purchase books vs 2B or sales vs GSTR1. Repeat confirmed scope and return month on each row. One row per document, unsigned decimal strings, original for notes. Optional filed 3B: input 4A(5) or 4(C), output 3.1(a). First 20 exception groups. No filing or ITC decision.' },
    { name: 'review_tally_payment', inputSchema: payment.shape, handler: review,
      description: 'Review one vendor payment from supplied evidence only. Decimal strings: beforeSettlements less advances and all separate prior payments for this invoice must equal confirmedNet. Unknown confirmations are false. Draft Dr/Cr only; never pays, posts or creates purchases.' },
  ];
}
