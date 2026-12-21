import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

const firmId = z.string().regex(/^(0[1-9]|1[0-9]|2[0-6])$/);
const name = z.string().min(1);
const row = z.record(z.string(), z.unknown());
const master = z.looseObject({ name });
const unit = z.string().nullable().transform(value => value?.trim().toLowerCase() === 'null' ? null : value);
const stock = master.extend({ unit: unit.optional(), Unit: unit.optional() })
  .refine(item => item.unit !== undefined || item.Unit !== undefined)
  .transform(item => ({ ...item, unit: item.unit === undefined ? item.Unit! : item.Unit === null ? null : item.unit }));
const catalog = z.object({ version: z.literal(1), firms: z.array(z.object({
  id: firmId, name, guide: z.string(), details: row,
  ledgers: z.array(master), parties: z.array(master), items: z.array(stock),
  consignees: z.array(row), tracker: z.array(row), rates: z.array(row),
})).min(1).max(26) });
const lookup = z.strictObject({
  firmId, section: z.enum(['guide','details','ledgers','parties','items','consignees','tracker','rates','references','builders']),
  query: z.string().trim().max(200).optional(), offset: z.int().min(0).max(1000000).default(0), limit: z.int().min(1).max(25).default(10),
});

async function load(dataDir: string, file: 'catalog' | 'references' | 'builders') {
  try {
    return JSON.parse(await readFile(path.join(dataDir, 'bot', 'tally', file + '.json'), 'utf8')) as unknown;
  } catch { return undefined; }
}
async function firms(dataDir: string) {
  const parsed = catalog.safeParse(await load(dataDir, 'catalog'));
  if (!parsed.success) return;
  const rows = parsed.data.firms;
  if (new Set(rows.map(f => f.id)).size !== rows.length) return;
  return rows.filter(f => [[f.details], f.ledgers, f.parties, f.items, f.consignees, f.tracker, f.rates]
    .every(section => section.every(r => r.firmId === undefined || r.firmId === f.id)));
}
function reply(text: string, isError = false) {
  return { content: [{ type: 'text' as const, text }], isError };
}

export function tallyCatalogTools(dataDir: string) {
  return [{
    name: 'list_tally_firms', description: 'List available Tally firm IDs and exact company names only.', inputSchema: {},
    handler: async (_input: unknown, _extra: unknown) => {
      const rows = await firms(dataDir);
      return rows ? reply(JSON.stringify(rows.map(({ id, name }) => ({ id, name })))) : reply('Tally catalog unavailable.', true);
    },
  }, {
    name: 'lookup_tally_firm',
    description: 'Read one section for an exact two-digit firm ID. Optional case-insensitive query. Continue with nextOffset. Large records are split into text parts. Common references are guidance only, never masters.',
    inputSchema: lookup.shape,
    handler: async (input: unknown, _extra: unknown) => {
      const parsed = lookup.safeParse(input);
      if (!parsed.success) return reply('Invalid firm ID, section or paging arguments.', true);
      const { firmId, section, query, offset, limit } = parsed.data;
      const firm = (await firms(dataDir))?.find(f => f.id === firmId);
      if (!firm) return reply('Tally firm unavailable.', true);
      let rows: unknown[];
      if (section === 'references' || section === 'builders') {
        const file = z.object({ version: z.literal(1) }).catchall(z.unknown()).safeParse(await load(dataDir, section));
        const entries = z.array(z.looseObject({ firmId: z.string(), source: z.string() })).safeParse(file.data?.[section]);
        if (!entries.success) return reply('Tally section unavailable.', true);
        rows = entries.data.filter(r => r.quarantined !== true && (r.firmId === firmId || (section === 'references' && r.firmId === 'common')));
      } else {
        const value = firm[section];
        rows = Array.isArray(value) ? value : [value];
      }
      const needle = query?.toLowerCase();
      const results: unknown[] = [];
      let total = 0, remaining = 8000;
      for (const record of rows) {
        const text = typeof record === 'string' ? record : JSON.stringify(record);
        if (needle && !text.toLowerCase().includes(needle)) continue;
        const parts = JSON.stringify(record).length <= 7500 ? [record] :
          (text.match(/[\s\S]{1,1000}/gu) ?? []).map((text, i) => ({ part: i + 1, text }));
        for (const part of parts) {
          if (total++ < offset || results.length >= limit || remaining < 0) continue;
          remaining -= JSON.stringify(part).length;
          if (remaining >= 0) results.push(part);
        }
      }
      const next = offset + results.length;
      return reply(JSON.stringify({ firmId, section, results, total, nextOffset: next < total ? next : null }));
    },
  }];
}

const posting = z.object({ ledger: name });
const voucherMasters = z.object({
  type: z.enum(['Sales','Purchase','Journal']), party: posting.extend({ gstin: name.optional() }),
  groups: z.array(posting.extend({ items: z.array(z.object({ name, uom: name, per: name })) })).min(1),
  adjustments: z.array(posting), rounding: posting.optional(),
  taxes: z.array(z.object({ igst: posting.optional(), cgst: posting.optional(), sgst: posting.optional(), utgst: posting.optional() })),
});

export async function checkTallyMasters(dataDir: string, company: string, voucher: unknown): Promise<string[]> {
  return (await tallyMasterChecker(dataDir, company, false))(voucher);
}

const confirmedProfiles = {
  Sales: ['01','02','03','07','09','10','11','12','14','15'],
  Purchase: ['01','02','03','07','08','09','10','11'],
  Journal: ['16'],
};

export async function tallyMasterChecker(dataDir: string, company: string, enforceProfile = true) {
  const rows = await firms(dataDir);
  if (!rows) return () => ['Tally catalog unavailable; cannot verify masters'];
  const matches = rows.filter(f => f.name === company);
  if (matches.length !== 1) return () => ['Select one exact Tally company'];
  const firm = matches[0];
  const ledgers = new Set(firm.ledgers.map(l => l.name));
  const units = new Map<string, string | null>();
  for (const item of firm.items) units.set(item.name, units.has(item.name) ? null : item.unit);
  return (voucher: unknown) => {
    const parsed = voucherMasters.safeParse(voucher);
    if (!parsed.success) return ['Incomplete voucher master information'];
    const v = parsed.data, holds = new Set<string>();
    if (enforceProfile && !confirmedProfiles[v.type].includes(firm.id)) return [`No confirmed ${v.type} profile for firm ${firm.id}`];
    const parties = firm.parties.filter(p => p.name === v.party.ledger);
    if (parties.length !== 1) holds.add('Missing or ambiguous party ledger');
    else {
      for (const [key, value] of Object.entries(parties[0])) {
        if (/^(?:buyer\/supplier\s*-\s*|party\s*)?gstin(?:\/uin)?$/i.test(key.trim()) && value && value !== v.party.gstin) {
          holds.add('Party GSTIN differs from master');
        }
      }
    }
    const taxLines = v.taxes.flatMap(t => [t.igst, t.cgst, t.sgst, t.utgst]);
    for (const line of [...v.groups, ...v.adjustments, ...taxLines, v.rounding]) {
      if (line && !ledgers.has(line.ledger)) holds.add('Missing component ledger: ' + line.ledger);
    }
    for (const group of v.groups) {
      if ((v.type === 'Journal') !== !group.items.length) holds.add('Check inventory scope for voucher type');
      for (const item of group.items) {
        if (units.get(item.name) !== item.uom || item.per !== item.uom) holds.add('Check exact item and unit: ' + item.name);
      }
    }
    return [...holds];
  };
}
