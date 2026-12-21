type Context = { firmId?: string; company?: string; ambiguous: boolean; intent: string; text: string };

// Mirror the private confirmedProfiles in tally-catalog; the workbook still checks masters independently.
const profiles = new Map([
  ['Sales', ['01','02','03','07','09','10','11','12','14','15']],
  ['Purchase', ['01','02','03','07','08','09','10','11']],
  ['Journal', ['16']],
]);
const byId = new Set(['lookup_tally_firm', 'review_month_end_sales', 'start_office_job']);
const byCompany = new Set(['prepare_tally_import', 'reconcile_tally_gst', 'review_tally_payment']);
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? value as Record<string, unknown> : {};

export function ayraWorkflow(ctx: Context, prompt: string) {
  const compare = /\b(compare|comparison|versus|vs|differences? between)\b/i.test(prompt) &&
    prompt.match(/\b(?:firms?|compan(?:y|ies))(?: id)?\s+(\d{1,2})\s*(?:and|aur|vs\.?|versus|,|&)\s*(?:(?:firm|company)(?: id)?\s+)?(\d{1,2})\b/i);
  const sendRequest = /\b(send|deliver|attach|bhej\w*)\b/i.test(prompt);
  const discussion = /^(what|why|explain|how (?:do|can|to)|define)\b/i.test(prompt.trim()) && !sendRequest;
  const task = `${ctx.intent} ${prompt}`;
  const tally = !!ctx.firmId || ctx.ambiguous || /import|reco/i.test(ctx.intent) ||
    /\b(tally(?:prime)?|gst\w*|reco(?:ncile|nciliation)?|payments?|month[-_ ]?end|ocr|invoices?|bills?|vouchers?)\b/i.test(task);
  const importing = tally && /\b(imports?|vouchers?|tally[-_ ]import)\b/i.test(task);
  const action = /month[-_ ]?end|cloud.sales/i.test(task) ? 'Check original sales, credits and stock with review_month_end_sales.'
    : /payment/i.test(task) ? 'Reconcile outstanding and prior payments with review_tally_payment; draft only.'
    : /gst|reco/i.test(task) && !importing ? 'Run reconcile_tally_gst per registration and period; explain exceptions.'
    : compare ? 'Use separate lookup_tally_firm reads; compare evidence without mixing masters.'
    : 'Group pages; use start_office_job for OCR if needed. Check sources and duplicates; use prepare_tally_import only for supported requests.';
  const instructions = tally
    ? `1. For requested bill OCR, call start_office_job immediately. Use handwritten for handwriting; default to printed when unclear. Omit firmId if unknown or ambiguous. Use buyer and seller GSTINs as evidence, not firm confirmation. Resolve one firm via list_tally_firms and lookup_tally_firm guide before checker or accounting, not before extraction. 2. ${action} 3. Report counts, holds and pending IDs (/workers); checker before final review. Use deliver_file only for requested outputs. Never post or claim success without receipts.`
    : '1. Identify the requested answer or output. 2. Inspect sources and do only requested work. 3. Check the result; use deliver_file for requested files and confirm only after success.';

  const outputs = new Set<string>(), delivered = new Set<string>(), sending = new Set<string>();
  const jobs = new Map<string, string>();
  const startedJobs = new Set<string>();
  const reviews: string[] = [];
  let attempted = 0, batches = 0, verified = 0, held = 0, duplicates = 0, starting = 0;
  const requested = Number(prompt.match(/\b(\d+)\s+(?:bills|invoices|vouchers)\b/i)?.[1]);

  function before(name: string, args: unknown) {
    const a = record(args);
    const unscopedReader = name === 'start_office_job' && a.firmId === undefined && (a.kind === 'printed' || a.kind === 'handwritten');
    if (!unscopedReader && (byId.has(name) || byCompany.has(name))) {
      const lookup = name === 'lookup_tally_firm';
      if (compare) {
        if (lookup && compare.slice(1).some(id => id.padStart(2, '0') === a.firmId)) return;
        throw new Error('Only lookup of the two requested firms is allowed during comparison.');
      }
      if (ctx.ambiguous || (!lookup && !ctx.firmId)) throw new Error('Confirm one firm before proceeding.');
      if (byId.has(name) && (ctx.firmId || ctx.company) && (!ctx.firmId || a.firmId !== ctx.firmId)) {
        throw new Error('Firm ID does not match the selected firm.');
      }
      if (byCompany.has(name) && (ctx.company || ctx.firmId) && (!ctx.company || a.company !== ctx.company)) {
        throw new Error('Company does not match the selected firm.');
      }
    }
    if (name === 'prepare_tally_import') {
      if (!Array.isArray(a.vouchers) || !a.vouchers.length || a.vouchers.some(v => !profiles.get(String(record(v).type))?.includes(ctx.firmId!))) {
        throw new Error('Unsupported import profile for this firm. Hold and clarify.');
      }
      attempted++;
    }
    if (name === 'start_office_job') starting++;
    if (name === 'deliver_file' && typeof a.file === 'string') {
      if ((importing || attempted || batches) && /\.(xlsx?|xlsm|csv|xml)$/i.test(a.file) && !outputs.has(a.file)) {
        throw new Error('No matching Tally workbook receipt. Do not bypass holds.');
      }
      if (outputs.has(a.file) && (starting || [...startedJobs].some(id => !jobs.get(id)?.startsWith('processed')))) {
        throw new Error('Office batch pending or incomplete. Check /workers before delivery.');
      }
      sending.add(a.file);
    }
  }

  function after(name: string, args: unknown, result: string) {
    const a = record(args);
    let data: unknown;
    try { data = JSON.parse(result); } catch { return; }
    const r = record(data);
    if (name === 'prepare_tally_import') {
      if (ctx.ambiguous || !ctx.company || r.company !== ctx.company || r.company !== a.company || r.gstRegistration !== a.gstRegistration ||
          !Array.isArray(a.vouchers) || !a.vouchers.length || r.received !== a.vouchers.length || !Array.isArray(r.verified) ||
          !Array.isArray(r.held) || !Array.isArray(r.duplicates) || r.received !== r.verified.length + r.held.length + r.duplicates.length) return;
      if (r.verified.length) {
        if (typeof r.file !== 'string' || !/^output\/[^/\\]+\.xlsx$/i.test(r.file) || outputs.has(r.file)) return;
        outputs.add(r.file);
      }
      batches++;
      verified += r.verified.length;
      held += r.held.length;
      duplicates += r.duplicates.length;
    } else if (name === 'deliver_file' && typeof a.file === 'string' && r.delivered === true) {
      sending.delete(a.file);
      delivered.add(a.file);
    } else if (name === 'start_office_job' && typeof r.id === 'string' && /^[a-f0-9]{16}$/.test(r.id) && Number.isInteger(r.units) && Number(r.units) > 0) {
      if (starting) starting--;
      startedJobs.add(r.id);
      jobs.set(r.id, `pending (${r.units} units)`);
    } else if (name === 'read_office_job' || name === 'cancel_office_job') {
      for (const item of Array.isArray(data) ? data : [data]) {
        const job = record(item);
        if (typeof job.id !== 'string' || !/^[a-f0-9]{16}$/.test(job.id) || (a.id && job.id !== a.id)) continue;
        if (job.index !== undefined) {
          if (!jobs.has(job.id)) jobs.set(job.id, 'whole batch unconfirmed');
          continue;
        }
        const complete = job.status === 'completed' && Number(job.total) > 0 && job.completed === job.total && job.failed === 0;
        jobs.set(job.id, complete ? 'processed (not approval)' : job.status === 'running' ? 'pending' : 'incomplete');
      }
    } else if (name === 'review_tally_payment') {
      reviews.push(r.status === 'draft' ? 'Payment draft only.' : 'Payment on hold.');
    } else if (name === 'review_month_end_sales' && Array.isArray(r.held) && Array.isArray(r.reviewed)) {
      reviews.push(`Sales reviewed: ${r.reviewed.length}, held: ${r.held.length}.`);
    } else if (name === 'reconcile_tally_gst' && Array.isArray(r.issues) && Number.isInteger(r.matched)) {
      reviews.push(`GST matched: ${r.matched}, exceptions: ${r.issues.length + Number(r.omitted ?? 0)}.`);
    }
  }

  function finish(text: string) {
    const status: string[] = [];
    if (attempted || batches) {
      status.push(`${ctx.company} — workbook verified: ${verified}, held: ${held}, duplicates: ${duplicates}.`);
      if (attempted > batches || verified + held + duplicates < requested) status.push('Batch incomplete; check remaining bills.');
      for (const file of outputs) status.push(`${file}: ${delivered.has(file) ? 'delivered' : 'created, delivery unconfirmed'}.`);
      if (held || duplicates) status.push('Resolve holds and duplicates before proceeding.');
    }
    if (starting) status.push('Worker submission unconfirmed.');
    for (const [id, state] of jobs) status.push(`Job ${id}: ${state}. See /workers.`);
    if (sending.size) status.push('File delivery not confirmed.');
    status.push(...reviews);
    const guarded = status.length > 0 || (tally && !discussion);
    let deliveryClaim = false;
    const details = text.split(/(?<=[.!?;,])(?=\s)|(?=\n|\s+but\s)/i).filter(part => {
      // Ignore only the negated predicate, never a later claim in the same sentence.
      const check = part.replace(/[*_`]/g, '')
        .replace(/(?:\bnot|\bnever|n['’]t|\bno (?:bills|invoices|vouchers|payments) (?:were|are))\s+(?:(?:yet|been|fully|be)\s+)*(?:verified|approved|posted|imported|filed|paid|delivered|sent|ready|finalized|completed?|done)\b/gi, '')
        .replace(/\b(?:ready to help|you sent)\b/gi, '');
      const actions = discussion && !status.length
        ? check.replace(/\b(?:paid|filed|imported|posted)\s+means?\b/gi, '') : check;
      if (/\b(?:posted|imported|filed|paid)\b/i.test(actions)) return false;
      const delivery = /\b(?:sent|delivered|attached|uploaded|bhej di(?:ya|ye)?)\b/i.test(check);
      const success = /\b(?:verified|approved|ready|finalized|completed?|done|successfully|ho gay[aie]|kar di(?:ya|ye)?)\b/i.test(check);
      if (!delivered.size && (delivery || (sendRequest && success))) {
        deliveryClaim = true;
        return false;
      }
      return !guarded || !(delivery || success);
    }).join('').trim();
    if (details) status.push(details);
    if (status.length) return status.join('\n');
    if (deliveryClaim) return 'File delivery not confirmed.';
    if (delivered.size) return [...delivered].map(file => `${file}: delivered.`).join('\n');
    return text.trim() ? 'No confirmed final result. Check the source and tool receipts before proceeding.' : text;
  }

  function failed(name: string, _args: unknown) {
    if (name === 'start_office_job' && starting) starting--;
  }
  return { instructions, before, after, failed, finish };
}
