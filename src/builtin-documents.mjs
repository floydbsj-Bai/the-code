import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { validateWorkspacePath } from './workspace-files.mjs';

export const DOCUMENT_LIMITS = Object.freeze({
  maxFileBytes: 16 * 1024 * 1024,
  maxZipEntries: 2048,
  maxExpandedBytes: 64 * 1024 * 1024,
  maxEntryBytes: 32 * 1024 * 1024,
  maxPages: 50,
  maxCells: 5000,
  maxTextChars: 1_000_000,
  maxResultChars: 60_000,
  maxCreateChars: 500_000,
  parseTimeoutMs: 15_000,
  parserHeapMiB: 256,
});

const blockedSegments = new Set(['.ssh', '.aws', '.azure', '.gnupg', '.npm', '.config', '.kube', '.agents']);
const fail = (code, message) => Object.assign(new Error(message), { code });
const sameFile = (a, b) => a?.dev === b?.dev && a?.ino === b?.ino;
const sameVersion = (a, b) => sameFile(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;

async function locationFor(workspaceRoot, input, allowMissingLeaf = false) {
  const location = await validateWorkspacePath(workspaceRoot, input, { allowMissingLeaf });
  // Keep document tools away from conventional credential directories even if
  // one was selected as the workspace root. The shared helper blocks app data.
  if (location.absolute.split(/[\\/]/).some(segment => blockedSegments.has(segment.toLowerCase()))) {
    throw fail('WORKSPACE_PROTECTED', '凭据或应用配置目录不能通过文档工具访问');
  }
  return location;
}

async function readBytes(workspaceRoot, input) {
  const location = await locationFor(workspaceRoot, input);
  if (!location.stat.isFile()) throw fail('DOCUMENT_FILE', '只能读取普通文档文件');
  if (location.stat.nlink > 1) throw fail('WORKSPACE_HARDLINK', '不能读取存在多个硬链接的文档');
  if (location.stat.size > DOCUMENT_LIMITS.maxFileBytes) throw fail('DOCUMENT_SIZE', '文档超过 16 MiB 上限');
  const handle = await fs.open(location.absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = await handle.stat();
    if (!sameVersion(before, location.stat)) throw fail('WORKSPACE_CONFLICT', '文档在打开时发生变化，请重读');
    const data = Buffer.alloc(Math.min(before.size + 1, DOCUMENT_LIMITS.maxFileBytes + 1));
    let length = 0;
    while (length < data.length) {
      const { bytesRead } = await handle.read(data, length, data.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const after = await handle.stat();
    const current = await locationFor(workspaceRoot, input);
    if (!sameVersion(before, after) || !sameVersion(after, current.stat) || length !== before.size) {
      throw fail('WORKSPACE_CONFLICT', '文档在读取时发生变化，请重读');
    }
    return { location, bytes: data.subarray(0, length) };
  } finally { await handle.close(); }
}

// OOXML is a ZIP container. Check its directory and actual expanded entry sizes
// before passing it to a format parser. No files are extracted to disk.
function inspectOfficeZip(bytes, format) {
  let end = -1;
  for (let cursor = bytes.length - 22; cursor >= Math.max(0, bytes.length - 65557); cursor--) {
    if (bytes.readUInt32LE(cursor) === 0x06054b50 && cursor + 22 + bytes.readUInt16LE(cursor + 20) === bytes.length) { end = cursor; break; }
  }
  if (end < 0) throw fail('DOCUMENT_FORMAT', '不是有效的 DOCX/XLSX 压缩包');
  const count = bytes.readUInt16LE(end + 10), directorySize = bytes.readUInt32LE(end + 12), directoryOffset = bytes.readUInt32LE(end + 16);
  if (bytes.readUInt16LE(end + 4) || bytes.readUInt16LE(end + 6) || bytes.readUInt16LE(end + 8) !== count || count === 65535 || directoryOffset + directorySize !== end) {
    throw fail('DOCUMENT_FORMAT', '不支持分卷、ZIP64 或异常的 Office 文档');
  }
  if (count > DOCUMENT_LIMITS.maxZipEntries) throw fail('DOCUMENT_SIZE', 'Office 文档包含过多压缩条目');
  let cursor = directoryOffset, total = 0, cells = 0;
  const names = new Set();
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > end || bytes.readUInt32LE(cursor) !== 0x02014b50) throw fail('DOCUMENT_FORMAT', 'Office 文档的压缩目录损坏');
    const flags = bytes.readUInt16LE(cursor + 8), method = bytes.readUInt16LE(cursor + 10);
    const compressed = bytes.readUInt32LE(cursor + 20), expanded = bytes.readUInt32LE(cursor + 24);
    const nameSize = bytes.readUInt16LE(cursor + 28), extraSize = bytes.readUInt16LE(cursor + 30), commentSize = bytes.readUInt16LE(cursor + 32);
    const offset = bytes.readUInt32LE(cursor + 42), next = cursor + 46 + nameSize + extraSize + commentSize;
    if (next > end || offset + 30 > directoryOffset || bytes.readUInt32LE(offset) !== 0x04034b50) throw fail('DOCUMENT_FORMAT', 'Office 文档的压缩条目损坏');
    const name = bytes.subarray(cursor + 46, cursor + 46 + nameSize).toString('utf8');
    if (!name || names.has(name) || name.includes('\\') || name.startsWith('/') || name.split('/').some(segment => segment === '..') || /vbaProject\.bin$/i.test(name)) {
      throw fail('DOCUMENT_FORMAT', 'Office 文档包含不支持的重复、宏或异常条目');
    }
    names.add(name);
    if ((flags & 1) || ![0, 8].includes(method) || expanded > DOCUMENT_LIMITS.maxEntryBytes || (total += expanded) > DOCUMENT_LIMITS.maxExpandedBytes) {
      throw fail('DOCUMENT_SIZE', '文档加密、压缩格式不支持或展开体积超限');
    }
    const localNameSize = bytes.readUInt16LE(offset + 26), localExtraSize = bytes.readUInt16LE(offset + 28);
    const start = offset + 30 + localNameSize + localExtraSize;
    const localName = bytes.subarray(offset + 30, offset + 30 + localNameSize).toString('utf8');
    if (localName !== name || bytes.readUInt16LE(offset + 8) !== method || start + compressed > directoryOffset) throw fail('DOCUMENT_FORMAT', 'Office 文档的条目范围或名称不一致');
    // Verify all entries, so understated metadata cannot evade the size cap.
    let data;
    try { data = method === 0 ? bytes.subarray(start, start + compressed) : inflateRawSync(bytes.subarray(start, start + compressed), { maxOutputLength: DOCUMENT_LIMITS.maxEntryBytes }); }
    catch { throw fail('DOCUMENT_SIZE', 'Office 压缩条目损坏或实际展开体积超限'); }
    if (data.length !== expanded) throw fail('DOCUMENT_FORMAT', 'Office 压缩条目实际大小与目录不一致');
    if (/\.xml$/i.test(name)) {
      const xml = data.toString('utf8');
      if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw fail('DOCUMENT_FORMAT', '不支持包含外部实体或 DTD 的 Office 文档');
      if (format === 'xlsx' && /^xl\/worksheets\/[^/]+\.xml$/.test(name)) {
        for (const _ of xml.matchAll(/<(?:\w+:)?c(?:\s|\/?>)/g)) {
          if (++cells > DOCUMENT_LIMITS.maxCells) throw fail('DOCUMENT_CELLS', '表格超过 5000 个单元格上限');
        }
      }
    }
    cursor = next;
  }
  if (cursor !== end || !names.has('[Content_Types].xml') || !names.has(format === 'docx' ? 'word/document.xml' : 'xl/workbook.xml')) {
    throw fail('DOCUMENT_FORMAT', `文件不包含有效的 ${format.toUpperCase()} 文档结构`);
  }
}

function cellText(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value instanceof Date) return value.toISOString();
  if (value.formula !== undefined || value.sharedFormula !== undefined) {
    const formula = value.formula ?? `[shared ${value.sharedFormula}]`;
    return `=${formula}${value.result === undefined ? '' : ` [cached: ${cellText(value.result)}]`}`;
  }
  if (Array.isArray(value.richText)) return value.richText.map(part => part.text ?? '').join('');
  if (value.text !== undefined) return String(value.text);
  if (value.error !== undefined) return String(value.error);
  return '';
}

async function extract(bytes, format) {
  if (format === 'docx') {
    inspectOfficeZip(bytes, format);
    const { default: mammoth } = await import('mammoth');
    const result = await mammoth.extractRawText({ buffer: bytes }, { externalFileAccess: false });
    return { text: result.value.slice(0, DOCUMENT_LIMITS.maxTextChars), contentTruncated: result.value.length > DOCUMENT_LIMITS.maxTextChars };
  }
  if (format === 'xlsx') {
    inspectOfficeZip(bytes, format);
    const { default: ExcelJS } = await import('exceljs');
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(bytes, { ignoreNodes: ['drawing', 'picture', 'extLst'] });
    const lines = [], sheets = [], max = DOCUMENT_LIMITS.maxTextChars;
    let length = 0, cells = 0, contentTruncated = false;
    for (const sheet of workbook.worksheets) {
      sheets.push({ name: sheet.name, state: sheet.state });
      const heading = `--- ${sheet.name}${sheet.state === 'visible' ? '' : ` (${sheet.state})`} ---`;
      lines.push(heading); length += heading.length + 1;
      sheet.eachRow({ includeEmpty: false }, row => row.eachCell({ includeEmpty: false }, cell => {
        if (++cells > DOCUMENT_LIMITS.maxCells) throw fail('DOCUMENT_CELLS', '表格超过 5000 个单元格上限');
        const line = `${cell.address}: ${cellText(cell.value)}`;
        if (length + line.length + 1 > max) { contentTruncated = true; return; }
        lines.push(line); length += line.length + 1;
      }));
    }
    return { text: lines.join('\n').slice(0, max), sheets, cells, contentTruncated };
  }
  if (!bytes.subarray(0, 1024).includes(Buffer.from('%PDF-'))) throw fail('DOCUMENT_FORMAT', '不是有效 PDF 文件');
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const loading = pdfjs.getDocument({
    data: Uint8Array.from(bytes), isEvalSupported: false, useSystemFonts: false,
    disableFontFace: true, useWorkerFetch: false, isOffscreenCanvasSupported: false,
    enableXfa: false, stopAtErrors: true, verbosity: 0,
  });
  try {
    const pdf = await loading.promise;
    const pagesRead = Math.min(pdf.numPages, DOCUMENT_LIMITS.maxPages), lines = [];
    let length = 0, contentTruncated = pdf.numPages > pagesRead;
    for (let pageIndex = 1; pageIndex <= pagesRead; pageIndex++) {
      const page = await pdf.getPage(pageIndex);
      const content = await page.getTextContent();
      let pageText = `--- Page ${pageIndex} ---\n`;
      for (const item of content.items) {
        if (!('str' in item)) continue;
        pageText += item.str + (item.hasEOL ? '\n' : ' ');
        if (length + pageText.length >= DOCUMENT_LIMITS.maxTextChars) { contentTruncated = true; break; }
      }
      lines.push(pageText); length += pageText.length + 1;
      page.cleanup();
      if (length >= DOCUMENT_LIMITS.maxTextChars) break;
    }
    return { text: lines.join('\n').slice(0, DOCUMENT_LIMITS.maxTextChars), pages: pdf.numPages, pagesRead: lines.length, contentTruncated, note: '仅提取已有文本层；扫描件不含 OCR，版面顺序可能不同于视觉阅读。' };
  } finally { await loading.destroy(); }
}

async function extractIsolated(bytes, format) {
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { purpose: 'independent-document-extract-v1', bytes, format },
    resourceLimits: { maxOldGenerationSizeMb: DOCUMENT_LIMITS.parserHeapMiB, stackSizeMb: 4 },
    execArgv: [],
  });
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(fail('DOCUMENT_TIMEOUT', '文档解析超过 15 秒，已终止解析线程；请拆分文档后重试')), DOCUMENT_LIMITS.parseTimeoutMs);
      worker.once('message', message => {
        if (message.error) reject(fail(message.error.code, message.error.message));
        else resolve(message.result);
      });
      worker.once('error', error => reject(fail('DOCUMENT_PARSE', error.code === 'ERR_WORKER_OUT_OF_MEMORY' ? '文档解析超过线程内存上限，请拆分文档后重试' : '文档解析线程失败；文件可能损坏或不受支持')));
      worker.once('exit', code => reject(fail('DOCUMENT_PARSE', `文档解析线程已退出（${code}），未返回完整结果`)));
    });
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}

if (!isMainThread && workerData?.purpose === 'independent-document-extract-v1') {
  extract(Buffer.from(workerData.bytes), workerData.format).then(
    result => parentPort.postMessage({ result }),
    error => parentPort.postMessage({ error: { code: error.code ?? 'DOCUMENT_PARSE', message: error.code ? error.message : '文档损坏、已加密或不受当前解析器支持' } }),
  );
}

export async function documentRead({ path: input, maxChars = 20_000, offset = 0 } = {}, { workspaceRoot } = {}) {
  if (!Number.isSafeInteger(maxChars) || maxChars < 1 || maxChars > DOCUMENT_LIMITS.maxResultChars || !Number.isSafeInteger(offset) || offset < 0 || offset > DOCUMENT_LIMITS.maxTextChars) {
    throw fail('DOCUMENT_INPUT', 'maxChars 应为 1–60000 的整数，offset 应为 0–1000000 的整数');
  }
  const format = path.extname(typeof input === 'string' ? input : '').slice(1).toLowerCase();
  if (!['docx', 'xlsx', 'pdf'].includes(format)) throw fail('DOCUMENT_FORMAT', '只支持 DOCX、XLSX 和 PDF；旧版 DOC/XLS、加密文档及宏文档不支持');
  const { location, bytes } = await readBytes(workspaceRoot, input);
  const result = await extractIsolated(bytes, format);
  const { text, ...metadata } = result;
  const end = Math.min(offset + maxChars, text.length);
  return {
    path: location.path, format, bytes: bytes.length, ...metadata,
    text: text.slice(offset, end), offset, totalChars: text.length,
    truncated: result.contentTruncated || end < text.length,
    nextOffset: end < text.length ? end : null,
  };
}

function contentFor({ title = '', paragraphs = [], rows = [] }) {
  if (typeof title !== 'string' || title.length > 500 || !Array.isArray(paragraphs) || paragraphs.length > 1000 || paragraphs.some(item => typeof item !== 'string') || !Array.isArray(rows) || rows.length > 1000) {
    throw fail('DOCUMENT_INPUT', 'title 应为最多 500 字符的文本，paragraphs 应为最多 1000 段文本，rows 应为最多 1000 行数组');
  }
  let chars = title.length, cells = 0;
  for (const paragraph of paragraphs) chars += paragraph.length;
  for (const row of rows) {
    if (!Array.isArray(row) || row.length > 100) throw fail('DOCUMENT_INPUT', '每行必须为最多 100 列的数组');
    cells += row.length;
    for (const cell of row) {
      if (cell !== null && !['string', 'number', 'boolean'].includes(typeof cell) || typeof cell === 'number' && !Number.isFinite(cell)) throw fail('DOCUMENT_INPUT', '单元格只接受文本、有限数值、布尔值或 null；不接受公式对象');
      chars += String(cell ?? '').length;
    }
  }
  if (cells + paragraphs.length + Number(Boolean(title)) > DOCUMENT_LIMITS.maxCells || chars > DOCUMENT_LIMITS.maxCreateChars) throw fail('DOCUMENT_SIZE', '新文档超过 5000 单元格或 500000 字符上限');
  if (!title && !paragraphs.length && !rows.length) throw fail('DOCUMENT_INPUT', '新文档至少需要标题、段落或表格内容');
  return { title, paragraphs, rows, chars };
}

async function buildDocument(format, { title, paragraphs, rows }) {
  if (format === 'docx') {
    const { Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell, HeadingLevel } = await import('docx');
    const children = [];
    if (title) children.push(new Paragraph({ text: title, heading: HeadingLevel.HEADING_1 }));
    children.push(...paragraphs.map(text => new Paragraph({ children: [new TextRun(text)] })));
    if (rows.length) children.push(new Table({ rows: rows.map(row => new TableRow({ children: (row.length ? row : ['']).map(cell => new TableCell({ children: [new Paragraph(String(cell ?? ''))] })) })) }));
    return Packer.toBuffer(new Document({ creator: 'Independent Agent', title, styles: { default: { document: { run: { font: 'Microsoft YaHei', size: 22 } } } }, sections: [{ children }] }));
  }
  if (format === 'xlsx') {
    if ([title, ...paragraphs, ...rows.flat()].some(value => typeof value === 'string' && value.length > 32767)) {
      throw fail('DOCUMENT_INPUT', 'XLSX 单个单元格不能超过 32767 字符；请拆分到多行或创建 DOCX');
    }
    const { default: ExcelJS } = await import('exceljs');
    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'Independent Agent';
    const sheet = workbook.addWorksheet('Sheet1');
    if (title) { const row = sheet.addRow([title]); row.font = { bold: true, size: 14 }; }
    for (const paragraph of paragraphs) sheet.addRow([paragraph]);
    for (const row of rows) sheet.addRow(row);
    sheet.columns.forEach(column => { column.width = 24; });
    return Buffer.from(await workbook.xlsx.writeBuffer());
  }
  const { PDFDocument, StandardFonts } = await import('pdf-lib');
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const blocks = [title, ...paragraphs, ...rows.map(row => row.map(cell => String(cell ?? '')).join(' | '))].filter(Boolean);
  // Standard fonts have no CJK glyphs. Never silently create unreadable output.
  try { for (const block of blocks) font.encodeText(block.replace(/[\r\n\t]/g, ' ')); }
  catch { throw fail('DOCUMENT_PDF_FONT', '基础 PDF 字体不支持此文本（例如中文）；请创建 DOCX/XLSX，或使用带字体嵌入的专用 PDF 工具'); }
  let page, y;
  const newPage = () => {
    if (pdf.getPageCount() >= DOCUMENT_LIMITS.maxPages) throw fail('DOCUMENT_SIZE', '新 PDF 超过 50 页上限');
    page = pdf.addPage([595.28, 841.89]); y = 790;
  };
  newPage();
  for (const block of blocks) {
    for (const raw of block.replaceAll('\r', '').split('\n')) {
      let line = '';
      for (const char of raw.replaceAll('\t', '    ')) {
        if (font.widthOfTextAtSize(line + char, 11) > 495) {
          if (y < 50) newPage();
          page.drawText(line, { x: 50, y, size: 11, font }); y -= 16; line = '';
        }
        line += char;
      }
      if (y < 50) newPage();
      if (line) page.drawText(line, { x: 50, y, size: 11, font });
      y -= 16;
    }
    y -= 6;
  }
  pdf.setTitle(title || 'Document');
  pdf.setCreator('Independent Agent');
  return Buffer.from(await pdf.save());
}

export async function documentCreate({ path: input, format, title, paragraphs, rows } = {}, { workspaceRoot } = {}) {
  if (!['docx', 'xlsx', 'pdf'].includes(format) || path.extname(typeof input === 'string' ? input : '').toLowerCase() !== `.${format}`) {
    throw fail('DOCUMENT_FORMAT', 'format 必须是 docx、xlsx 或 pdf，且与文件扩展名一致');
  }
  const content = contentFor({ title, paragraphs, rows });
  const location = await locationFor(workspaceRoot, input, true);
  if (location.stat) throw fail('DOCUMENT_EXISTS', '目标已存在；文档创建工具不会覆盖已有文件，请选择新文件名');
  const parent = path.posix.dirname(location.path);
  const checkedParent = await validateWorkspacePath(workspaceRoot, parent === '.' ? '' : parent, { allowEmpty: true });
  if (!checkedParent.stat.isDirectory()) throw fail('WORKSPACE_PATH', '目标上级不是已有目录');
  const bytes = await buildDocument(format, content);
  if (bytes.length > DOCUMENT_LIMITS.maxFileBytes) throw fail('DOCUMENT_SIZE', '生成文档超过 16 MiB 上限');
  await locationFor(workspaceRoot, input, true);
  let handle, created;
  try {
    handle = await fs.open(location.absolute, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    created = await handle.stat();
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close(); handle = null;
    const result = await locationFor(workspaceRoot, input);
    if (!sameFile(created, result.stat) || result.stat.size !== bytes.length || result.stat.nlink !== 1) throw fail('WORKSPACE_CONFLICT', '创建期间文件发生变化，请检查目标文件');
    return { path: location.path, format, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), created: true, note: '已创建基础文档；尚未通过 Office/PDF 阅读器检查视觉排版。' };
  } catch (error) {
    await handle?.close();
    if (created) {
      const current = await fs.lstat(location.absolute).catch(() => null);
      if (sameFile(created, current)) await fs.unlink(location.absolute).catch(() => {});
    }
    if (error.code === 'EEXIST') throw fail('DOCUMENT_EXISTS', '目标已存在；不会覆盖已有文件');
    throw error;
  }
}

export const document_read = documentRead;
export const document_create = documentCreate;
