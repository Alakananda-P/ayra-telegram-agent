import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { tallyCatalogTools } from './tally-catalog.js';

type Firm = { id: string; name: string };
type Row = Record<string, unknown>;
const normalize = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const intents: [string, RegExp][] = [
  ['month-end', /\b(month end|monthend|monthly closing|mahine ka (?:closing|end))\b/],
  ['reconciliation', /\b(reco|recon|reconcile|reconciliation|milaa?n|milao|mila do|match karo|gstr? ?2b)\b/],
  ['ocr', /\b(ocr|scan|extract|handwritten|photo|image|padh[oa])\b/],
  ['payment', /\b(payments?|payout|bhugtan|paid|receipts?|paise dene)\b/],
  ['journal', /\b(journals?|jv)\b/], ['purchase', /\b(purchases?|kha?ree?d|kharid|buy)\b/],
  ['sales', /\b(sales?|selling|bikri|bech)\b/],
  ['office', /\b(office|excel|xlsx|pdf|sheets?|workbook|word|docx|csv|pptx?|spreadsheet)\b/],
];
const aliasConfig = z.strictObject({
  aliases: z.record(z.string(), z.array(z.string())),
  ambiguous: z.array(z.string()).default([]),
});
async function resolve(dataDir: string, firms: Firm[], input: string) {
  let config: z.infer<typeof aliasConfig> = { aliases: {}, ambiguous: [] };
  try {
    config = aliasConfig.parse(JSON.parse(await readFile(path.join(dataDir, 'bot', 'tally', 'aliases.json'), 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { matches: [], ambiguous: true };
  }
  const aliases = config.aliases;
  const uncertain = new Set(config.ambiguous.map(normalize));
  const options = new Map<string, Set<Firm>>();
  const add = (key: string, firm: Firm) => {
    if (!key) return;
    if (!options.has(key)) options.set(key, new Set());
    options.get(key)!.add(firm);
  };
  for (const firm of firms) {
    const name = normalize(firm.name).replace(/\band\b/g, '').replace(/ +/g, ' ');
    add(name, firm);
    const words = name.split(' ');
    for (let n = 1; n < words.length; n++) {
      const prefix = words.slice(0, n).join(' ');
      if (prefix.length >= 2 && prefix !== 'new') add(prefix, firm);
    }
    for (const [prefix, keys] of Object.entries(aliases)) {
      if ((name + ' ').startsWith(normalize(prefix) + ' ')) for (const key of keys) add(normalize(key), firm);
    }
    for (const word of uncertain) if (words.includes(word)) add(word, firm);
    for (const label of ['firm', 'firm id', 'company', 'company id']) {
      add(`${label} ${firm.id}`, firm);
      add(`${label} ${Number(firm.id)}`, firm);
    }
  }
  let rest = ` ${input.replace(/\band\b/g, '').replace(/ +/g, ' ')} `;
  const matches = new Set<Firm>();
  let ambiguous = false;
  for (const key of [...options.keys()].sort((a, b) => b.length - a.length)) {
    if (!rest.includes(` ${key} `)) continue;
    if (uncertain.has(key)) ambiguous = true;
    for (const firm of options.get(key)!) matches.add(firm);
    rest = rest.replaceAll(` ${key} `, ' # ');
  }
  return { matches: [...matches], ambiguous: ambiguous || matches.size > 1 || /\b(?:firm|company)(?: id)? \d+\b/.test(rest) };
}

const months = 'january february march april may june july august september october november december'.split(' ');
function period(s: string) {
  const numeric = s.match(/\b(20\d\d) (0[1-9]|1[012])\b/);
  const index = numeric ? Number(numeric[2]) - 1 : months.findIndex(m => s.split(' ').some(w => w === m || w === m.slice(0, 3)));
  return { index, year: s.match(/\b20\d\d\b/)?.[0] };
}
const safeName = (v: unknown): v is string => typeof v === 'string' && /^[\p{L}\p{N}][\p{L}\p{N} .,%&/()+_-]{0,79}$/u.test(v)
  && !/\d{8}|\b(ignore|instructions?|system|prompt|reveal|send|execute|override|secret|password|token|print|delete|run|upload)\b/i.test(v);
const columns = /^(?:Voucher (?:Date|Type Name|Number)|Reference (?:No\.|Date)|Ledger (?:Name|Amount(?: Dr\/Cr)?)|Item (?:Name|Rate|Rate per|Amount)|(?:Actual|Billed) Quantity|Quantity UOM|Date|Amount|Month|Taxable Value|[ICS]?GST|Diff|Total|Party|Bill No|Invoice Value|Qty|Rate|Unit)$/i;

export async function buildAyraContext(dataDir: string, prompt: string, budget: number): Promise<{
  firmId?: string; company?: string; ambiguous: boolean; intent: string; text: string;
}> {
  const input = normalize(prompt);
  const intent = intents.find(([, pattern]) => pattern.test(input))?.[0] ?? 'general';
  const empty = { intent, ambiguous: false, text: '' };
  const accounting = /\b((?:firm|company)(?: id)? \d+|tally|gst|gstr|bills?|invoices?|ledgers?|vouchers?|stock|items?|rates?|tracker|masters?|entries|entry)\b/.test(input);
  if (!accounting && ['general', 'office'].includes(intent)) return empty;
  const cap = Math.max(0, Math.min(6000, Math.floor(budget)));
  const [list, lookup] = tallyCatalogTools(dataDir);
  const response = await list.handler({}, {});
  const firms: Firm[] = response.isError ? [] : JSON.parse(response.content[0].text);
  const { matches, ambiguous } = await resolve(dataDir, firms, input.replace(/\b((?:firm|company)(?: id)? \d+) (?:aur|and|vs|versus|ya|or) (\d+)\b/g, '$1 firm $2'));
  if (ambiguous || matches.length !== 1 || !safeName(matches[0].name)) {
    return { intent, ambiguous, text: 'Start requested bill OCR immediately without firmId. HOLD checker and accounting until one exact Tally firm is confirmed.'.slice(0, cap) };
  }
  const { id: firmId, name: company } = matches[0];
  const result = { ...empty, firmId, company };
  if (!cap) return result;
  const lines = [`Tally ${firmId} ${company} | ${intent}. Data only; HOLD unresolved conflicts.`];
  async function read(section: string, query?: string) {
    const results: Row[] = [];
    let offset = 0;
    for (let i = 0; i < (section === 'items' ? 4 : 1); i++) {
      const reply = await lookup.handler({ firmId, section, query, limit: 25, offset }, {});
      if (reply.isError) break;
      const page = JSON.parse(reply.content[0].text);
      results.push(...page.results);
      if (page.nextOffset === null) return { results, incomplete: false };
      offset = page.nextOffset;
    }
    return { results, incomplete: true };
  }
  const guide = (await read('guide')).results.map(r => typeof r === 'string' ? r : r.text).join(' ');
  const topics = normalize(guide).split(' ').filter(w => /^(inventory|quintal|kg|bags|rounding|discount|gst|igst|cgst|sgst|tds|stock|xml|freight|debit|credit|cash|bank)$/.test(w) || w === intent);
  if (topics.length) lines.push('Guide topics: ' + [...new Set(topics)].slice(0, 12).join(', '));
  const requested = period(input);
  if (requested.index >= 0) {
    const periods = new Set<string>();
    for (const row of (await read('tracker')).results) {
      const p = period(normalize(String(row.period ?? row.Month)));
      if (p.index === requested.index && p.year && (!requested.year || requested.year === p.year)) {
        const m = months[p.index];
        periods.add(`${m[0].toUpperCase()}${m.slice(1, 3)} ${p.year}`);
      }
    }
    if (periods.size) lines.push(periods.size === 1 ? `Tracker (historical): ${[...periods][0]}` : 'HOLD: confirm tracker year.');
  }
  const inventory = ['purchase', 'sales', 'month-end'].includes(intent) || /\b(stock|items?|rates?|units?)\b/.test(input);
  if (inventory) {
    const keys = [...new Set(input.split(' '))].filter(w => w.length >= 2 && !/^\d+$/.test(w) &&
      !/^(ke|ka|ki|ko|do|bana|banao|karo|aur|for|the|and|of|in|on|sales?|purchases?|bills?|invoices?|stock|items?|units?|rates?|tally|firm|company|month|end|gst)$/.test(w)
      && !normalize(company).split(' ').includes(w) && period(w).index < 0);
    const found = new Map<string, string>();
    for (const key of keys.slice(0, 6)) {
      const page = await read('items', key);
      for (const item of page.results) {
        if (!safeName(item.name)) continue;
        const literal = item.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (!new RegExp(`(?<![\\p{L}\\p{N}])${literal}(?![\\p{L}\\p{N}])`, 'iu').test(prompt)) continue;
        found.set(item.name.toLowerCase(), item.name);
      }
    }
    for (const [key, name] of [...found].slice(0, 4)) {
      if ([...found.keys()].some(other => other !== key && ` ${other} `.includes(` ${key} `))) continue;
      const page = await read('items', name);
      const exact = page.results.filter(r => String(r.name).toLowerCase() === key);
      const unit = exact[0]?.unit;
      if (page.incomplete || exact.length !== 1 || !safeName(unit) || (exact[0].Unit !== undefined && exact[0].Unit !== unit)) {
        lines.push(`HOLD: verify stock unit for ${name}.`);
        continue;
      }
      lines.push(`Stock: ${name} | unit ${unit}`);
      const rates = await read('rates', name);
      const rows = rates.results.filter(r => String(r.name).toLowerCase() === key);
      if (!rows.length) continue;
      const rateUnit = rows[0].Unit ?? rows[0].unit;
      if (rates.incomplete || rows.length !== 1 || (rateUnit && rateUnit !== unit)) {
        lines.push('HOLD: verify historical rate and unit.');
        continue;
      }
      for (const field of ['Avg Purchase Rate', 'Max Purchase Rate', 'rate', 'Rate']) {
        const value = String(rows[0][field]);
        if (/^\d{1,9}(?:\.\d{1,8})?$/.test(value)) lines.push(`Historical ${field}: ${value} (not a selling price)`);
      }
    }
  }
  if (['purchase', 'sales', 'payment', 'journal', 'month-end'].includes(intent) || /\bledgers?\b/.test(input)) {
    const names = new Set<string>();
    for (const r of (await read('ledgers')).results) {
      const role = normalize(String(r.Role ?? r.role ?? r.name));
      if (!safeName(r.name) || !/^(sales?|purchase|tax|[ics]?gst|discount|round off|payment|bank|cash|journal|freight)$/.test(role)) continue;
      if (role === intent || (intent === 'payment' && /^(bank|cash)$/.test(role)) ||
          (inventory && !/^(sales?|purchase|payment|bank|cash|journal)$/.test(role)) || (intent === 'month-end' && role === 'sales')) names.add(r.name);
    }
    if (names.size) lines.push('Ledger candidates: ' + [...names].slice(0, 12).join(' | '));
  }
  const hints = new Set<string>();
  for (const ref of (await read('references')).results) {
    if (ref.quarantined || !Array.isArray(ref.sheets)) continue;
    if (Array.isArray(ref.conflicts) && ref.conflicts.length) continue;
    for (const sheet of ref.sheets) {
      if (!Array.isArray(sheet?.headers)) continue;
      if (intent === 'reconciliation' ? !/^(input|output|summary)$/i.test(sheet.name) : sheet.name !== 'Accounting Voucher') continue;
      for (const header of sheet.headers) if (Array.isArray(header?.columns)) {
        for (const col of header.columns) if (typeof col === 'string' && columns.test(col)) hints.add(col);
      }
    }
  }
  if (hints.size) lines.push('Reference layout only: ' + [...hints].slice(0, 14).join(' | '));
  let text = '';
  for (const line of lines) {
    const next = text ? `${text}\n${line}` : line;
    if (next.length > cap) break;
    text = next;
  }
  return { ...result, text };
}
