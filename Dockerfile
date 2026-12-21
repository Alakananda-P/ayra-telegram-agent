FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:22-bookworm-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends \
    bash ca-certificates curl git ripgrep python3 python3-venv python3-pip \
    build-essential gosu tini unzip ffmpeg poppler-utils \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --include=optional --ignore-scripts --no-audit --no-fund \
    && ./node_modules/.bin/codex --version
COPY --from=build /app/dist ./dist
# Exercise Poppler stdin/stdout and Sharp with a single-page PDF containing a black square.
RUN gosu node node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import sharp from 'sharp';
import { officeInput, officePages } from './dist/office-input.js';
const cwd = await mkdtemp('/tmp/office-');
const file = 'uploads/smoke.pdf';
await mkdir(`${cwd}/uploads`);
const drawing = '25 25 50 50 re f\n';
let pdf = '%PDF-1.4\n', xref = 'xref\n0 5\n0000000000 65535 f \n';
for (const [i, object] of [
  '<< /Type /Catalog /Pages 2 0 R >>',
  '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
  '<< /Type /Page /Parent 2 0 R /Resources <<>> /MediaBox [0 0 100 100] /Contents 4 0 R >>',
  `<< /Length ${drawing.length} >>\nstream\n${drawing}endstream`,
].entries()) {
  xref += `${String(pdf.length).padStart(10, '0')} 00000 n \n`;
  pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
}
await writeFile(`${cwd}/${file}`, `${pdf}${xref}trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`);
assert.equal(await officePages(cwd, file), 1);
const { image } = await officeInput(cwd, { file, kind: 'printed', page: 1 }, AbortSignal.timeout(30000));
assert.match(image, /^data:image\/jpeg;base64,.+/);
const { channels } = await sharp(Buffer.from(image.split(',')[1], 'base64')).stats();
assert.ok(channels[0].min < 10 && channels[0].max > 245);
await rm(cwd, { recursive: true });
JS
COPY docker-entrypoint.sh /usr/local/bin/telegram-agent-entrypoint
RUN chmod 755 /usr/local/bin/telegram-agent-entrypoint && mkdir -p /ayra-data
ENV NODE_ENV=production AYRA_DATA_DIR=/ayra-data HOME=/ayra-data/home \
    VIRTUAL_ENV=/ayra-data/venv \
    PATH=/app/node_modules/.bin:/ayra-data/venv/bin:/ayra-data/home/.npm-global/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
# Root is used only for mounted-volume ownership, then entrypoint drops to node.
ENTRYPOINT ["/usr/local/bin/telegram-agent-entrypoint"]
CMD ["/usr/local/bin/node", "dist/main.js"]
