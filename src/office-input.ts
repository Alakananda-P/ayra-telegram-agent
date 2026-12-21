import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { parseString } from '@fast-csv/parse';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import sharp from 'sharp';
import type { OfficeUnit } from './office-jobs.js';
import { credentialFile, safeFile } from './safety.js';

const MiB = 1024 * 1024;
const formats = new Map([['.jpg', 'jpeg'], ['.jpeg', 'jpeg'], ['.png', 'png'], ['.webp', 'webp'], ['.pdf', 'pdf'], ['.xlsx', 'xlsx'], ['.csv', 'csv']]);
const privateName = /(?:^|[._ -])(?:private|secrets?|credentials?|passwords?|tokens?|api[-_ ]?keys?|sessions?|auth|env|service-account)(?:[._ -]|$)/i;

async function source(cwd: string, file: string, kind?: OfficeUnit['kind']) {
  const parts = file.split('/'), format = formats.get(path.extname(file).toLowerCase());
  const sheet = format === 'xlsx' || format === 'csv';
  if (!format || (kind && (kind === 'checker') !== sheet) || !(parts[0] === 'uploads' || (sheet && parts[0] === 'output')) ||
      parts.length > 12 || file.length > 512 || credentialFile(file) || parts.some(p => !p || /^[. ]|[. ]$|[:\\\x00-\x1f~]/.test(p) || privateName.test(p) || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(p))) {
    throw new Error('Choose an uploaded JPEG, PNG, WebP or PDF for reading, or a non-private CSV/XLSX in uploads/ or output/ for checking.');
  }
  if ((await lstat(cwd)).isSymbolicLink()) throw new Error('Invalid project directory.');
  const target = await safeFile(cwd, file);
  const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await handle.stat();
    const verified = await lstat(await safeFile(cwd, file));
    if (!info.isFile() || info.nlink !== 1 || info.dev !== verified.dev || info.ino !== verified.ino) throw new Error('Invalid office input.');
    const limit = format === 'csv' ? 96 * 1024 : sheet ? 3 * MiB : 20 * MiB;
    if (!info.size || info.size > limit) throw new Error('Empty file or office input size limit exceeded.');
    const data = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) throw new Error('Office input changed during read.');
      offset += bytesRead;
    }
    if ((await handle.stat()).size !== data.length) throw new Error('Office input changed during read.');
    return { format, data };
  } finally { await handle.close(); }
}

// One stdin byte selects metadata (0) or a 1-based page, followed by the PDF.
const pyMuPDF = `
import sys, pymupdf
page = sys.stdin.buffer.read(1)[0]
data = sys.stdin.buffer.read(20971521)
if len(data) > 20971520:
    sys.exit(1)
with pymupdf.open(stream=data, filetype='pdf') as doc:
    encrypted = doc.needs_pass or doc.xref_get_key(-1, 'Encrypt')[0] != 'null'
    if not page:
        print('Pages:', doc.page_count)
        print('Encrypted:', 'yes' if encrypted else 'no')
    else:
        if encrypted or not 1 <= page <= doc.page_count <= 100:
            sys.exit(1)
        p = doc[page - 1]
        rect = p.rect
        if rect.is_empty or rect.is_infinite:
            sys.exit(1)
        scale = 2400 / max(rect.width, rect.height)
        matrix = pymupdf.Matrix(scale, scale)
        bounds = (rect * matrix).irect
        if not (0 < bounds.width <= 2400 and 0 < bounds.height <= 2400):
            sys.exit(1)
        pix = p.get_pixmap(matrix=matrix, alpha=False)
        sys.stdout.buffer.write(pix.tobytes('jpeg', jpg_quality=88))
`;

function pdfTool(data: Buffer, page: number, signal?: AbortSignal, python = false): Promise<Buffer> {
  signal?.throwIfAborted();
  const tool = python ? 'python' : page ? 'pdftoppm' : 'pdfinfo';
  const args = python ? ['-I', '-c', pyMuPDF] : page ?
    ['-f', String(page), '-l', String(page), '-singlefile', '-scale-to', '2400', '-jpeg', '-'] : ['-'];
  return new Promise<Buffer>((resolve, reject) => {
    const child = execFile(tool, args, {
      encoding: 'buffer', windowsHide: true, signal, timeout: 15000, killSignal: 'SIGKILL',
      maxBuffer: page ? 6 * MiB : 65536,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LC_ALL: 'C' },
    }, (err, stdout) => {
      if (signal?.aborted) reject(signal.reason);
      else if (err?.code === 'ENOENT' && process.platform === 'win32' && !python) resolve(pdfTool(data, page, signal, true));
      else if (err) reject(new Error(err.code === 'ENOENT' ? 'Install Poppler (pdfinfo and pdftoppm) on PATH.' : 'PDF processing failed or exceeded limits.'));
      else resolve(stdout);
    });
    const input = child.stdin!.on('error', () => child.kill('SIGKILL'));
    if (python) input.write(Buffer.from([page]));
    input.end(data);
  });
}

async function pdfPages(data: Buffer, signal?: AbortSignal) {
  if (!data.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new Error('Invalid PDF.');
  const info = (await pdfTool(data, 0, signal)).toString();
  const pages = Number(/^Pages:\s*(\d+)\s*$/m.exec(info)?.[1]);
  if (!Number.isSafeInteger(pages) || pages < 1 || pages > 100 || /^Encrypted:\s*yes/m.test(info)) throw new Error('Expected an unencrypted PDF of 1–100 pages.');
  return pages;
}

export async function officePages(cwd: string, file: string, signal?: AbortSignal): Promise<number> {
  signal?.throwIfAborted();
  const { data, format } = await source(cwd, file);
  signal?.throwIfAborted();
  return format === 'pdf' ? pdfPages(data, signal) : 1;
}

async function imageInput(data: Buffer, format: string, unit: OfficeUnit, signal: AbortSignal) {
  const rotation = unit.rotation ?? 0, crop = unit.crop;
  if (!Number.isFinite(rotation) || Math.abs(rotation) > 360) throw new Error('Invalid rotation.');
  const signature = format === 'jpeg' ? data[0] === 255 && data[1] === 216 : format === 'png' ? data.readUInt32BE(0) === 0x89504e47 : data.toString('latin1', 8, 12) === 'WEBP';
  if (!signature) throw new Error('Invalid image type.');
  const input = sharp(data, { limitInputPixels: 40_000_000, failOn: 'warning' });
  const meta = await input.metadata();
  if (meta.format !== format || (meta.pages ?? 1) !== 1) throw new Error('Expected a single matching image.');
  const oriented = input.autoOrient().flatten({ background: 'white' });
  if (crop) {
    const { left, top, width, height } = crop;
    if (![left, top, width, height].every(Number.isSafeInteger) || left < 0 || top < 0 || width < 1 || height < 1 ||
        left + width > meta.autoOrient.width || top + height > meta.autoOrient.height) throw new Error('Crop is outside the oriented image.');
    oriented.extract({ left, top, width, height });
  }
  const longest = Math.max(crop?.width ?? meta.width, crop?.height ?? meta.height);
  const size = Math.min(2400, longest * 2);
  const { data: pixels, info } = await oriented.resize(size, size, { fit: 'inside' }).raw().toBuffer({ resolveWithObject: true });
  signal.throwIfAborted();
  const jpeg = await sharp(pixels, { raw: info }).rotate(rotation, { background: 'white' }).normalize().jpeg({ quality: 88 }).toBuffer();
  if (jpeg.length > 4 * MiB) throw new Error('Image size limit exceeded; use a smaller crop.');
  return `data:image/jpeg;base64,${jpeg.toString('base64')}`;
}

function checkLimit(exceeded: boolean) {
  if (exceeded) throw new Error('Spreadsheet review limit exceeded. Split the file into smaller parts.');
}

// Check actual inflated bytes before ExcelJS materializes the archive in memory.
async function workbook(data: Buffer, signal: AbortSignal) {
  if (data.toString('latin1', 0, 4) !== 'PK\x03\x04') throw new Error('Invalid XLSX.');
  const archive = await JSZip.loadAsync(data);
  if (!archive.file('xl/workbook.xml') || !archive.file('[Content_Types].xml')) throw new Error('Invalid XLSX.');
  const entries = Object.values(archive.files);
  checkLimit(entries.length > 256);
  let total = 0;
  for (const entry of entries) {
    if (entry.dir) continue;
    for await (const chunk of new Readable().wrap(entry.nodeStream())) {
      signal.throwIfAborted();
      total += chunk.length;
      checkLimit(total > 8 * MiB);
    }
  }
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(Uint8Array.from(data).buffer, { ignoreNodes: ['mergeCells', 'dataValidations', 'conditionalFormatting', 'drawing', 'hyperlinks'] });
  checkLimit(book.worksheets.length > 10);
  return book;
}

function cents(value = ''): number | undefined {
  const s = value.trim();
  if (!s) return 0;
  if (!/^[+-]?\d{1,11}(?:\.\d{1,2})?$/.test(s)) return;
  return Math.round(Number(s) * 100);
}

async function review(data: Buffer, format: string, signal: AbortSignal) {
  let text = '', rows = 0, cells = 0;
  function append(line: string) {
    text += line + '\n';
    checkLimit(text.length > 48000);
  }
  function sheet(name: string) {
    append(`Sheet ${JSON.stringify(name)}`);
    let dr = -1, cr = -1, debit = 0, credit = 0, valid = true, amounts = false;
    return {
      row(n: number, values: string[]) {
        signal.throwIfAborted();
        checkLimit(++rows > 1500 || values.length > 100 || (cells += values.length) > 12000);
        append(`Row ${n}: ${JSON.stringify(values)}`);
        if (dr < 0 || cr < 0) {
          dr = values.findIndex(v => /^(dr\.?|debit)$/i.test(v.trim()));
          cr = values.findIndex(v => /^(cr\.?|credit)$/i.test(v.trim()));
        } else {
          const d = cents(values[dr]), c = cents(values[cr]);
          if (d === undefined || c === undefined) valid = false;
          else {
            amounts ||= !!(values[dr]?.trim() || values[cr]?.trim());
            debit += d; credit += c;
            valid &&= Number.isSafeInteger(debit) && Number.isSafeInteger(credit);
          }
        }
      },
      finish() {
        if (!amounts || !valid || !Number.isSafeInteger(debit - credit)) append('Dr/Cr check unavailable.');
        else append(`Dr ${(debit / 100).toFixed(2)} Cr ${(credit / 100).toFixed(2)}: ${debit === credit ? 'balanced' : `mismatch ${((debit - credit) / 100).toFixed(2)}`}`);
      },
    };
  }
  if (format === 'csv') {
    const csv = new TextDecoder('utf-8', { fatal: true }).decode(data);
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(csv) || !csv.trim()) throw new Error('Invalid CSV.');
    const out = sheet('CSV');
    for await (const row of parseString(csv, { maxRows: 1501 })) out.row(rows + 1, row);
    out.finish();
  } else {
    const book = await workbook(data, signal);
    for (const ws of book.worksheets) {
      if (ws.state !== 'visible') throw new Error('Hidden sheets cannot be reviewed.');
      const out = sheet(ws.name);
      ws.eachRow(row => {
        checkLimit(row.cellCount > 100);
        if (row.hidden) throw new Error('Hidden rows cannot be reviewed.');
        const values = Array<string>(row.cellCount).fill('');
        row.eachCell((cell, column) => {
          if (ws.getColumn(column).hidden) throw new Error('Hidden columns cannot be reviewed.');
          values[column - 1] = cell.type === ExcelJS.ValueType.Formula ? `[formula: ${cell.formula ?? 'shared'}]` : cell.text;
        });
        out.row(row.number, values);
      });
      out.finish();
    }
  }
  if (!rows) throw new Error('Empty spreadsheet.');
  return text;
}

export async function officeInput(cwd: string, unit: OfficeUnit, signal: AbortSignal): Promise<{ image?: string; text?: string }> {
  signal.throwIfAborted();
  const { data, format } = await source(cwd, unit.file, unit.kind);
  signal.throwIfAborted();
  const page = unit.page ?? 1;
  if (!Number.isSafeInteger(page) || page < 1 || page > (format === 'pdf' ? await pdfPages(data, signal) : 1)) throw new Error('Invalid office page.');
  if (unit.kind === 'checker') {
    try { return { text: await review(data, format, signal) }; }
    catch (error) {
      signal.throwIfAborted();
      if (error instanceof Error && error.message.startsWith('Spreadsheet review limit')) throw error;
      throw new Error('Invalid, empty or hidden spreadsheet data.');
    }
  }
  const bytes = format === 'pdf' ? await pdfTool(data, page, signal) : data;
  const image = await imageInput(bytes, format === 'pdf' ? 'jpeg' : format, unit, signal);
  signal.throwIfAborted();
  return { image };
}
