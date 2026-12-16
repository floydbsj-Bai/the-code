import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { documentRead, documentCreate, DOCUMENT_LIMITS } from '../src/builtin-documents.mjs';

async function directory(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'independent-documents-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return fs.realpath(root);
}

test('document tools create Unicode DOCX and extract paragraphs and table text with paging', async t => {
  const root = await directory(t), context = { workspaceRoot: root };
  const created = await documentCreate({ path: '中文报告.docx', format: 'docx', title: '松桥项目', paragraphs: ['第一段中文与 emoji 🌲', '第二段内容'], rows: [['姓名', '结论'], ['测试员', '通过']] }, context);
  assert.equal(created.created, true);
  assert.match(created.sha256, /^[a-f0-9]{64}$/);
  const read = await documentRead({ path: created.path }, context);
  for (const text of ['松桥项目', '第一段中文与 emoji 🌲', '第二段内容', '姓名', '通过']) assert.ok(read.text.includes(text));
  assert.equal(read.truncated, false);
  const first = await documentRead({ path: created.path, maxChars: 7 }, context);
  const second = await documentRead({ path: created.path, offset: first.nextOffset, maxChars: 7 }, context);
  assert.equal(first.text + second.text, read.text.slice(0, 14));
  assert.equal(first.truncated, true);
});

test('document tools read actual XLSX cached formulas without evaluation and create literal cells', async t => {
  const root = await directory(t), context = { workspaceRoot: root };
  const workbook = new ExcelJS.Workbook(), sheet = workbook.addWorksheet('中文表');
  sheet.addRow(['项目', '数量', '结果']);
  sheet.addRow(['测试', 3, { formula: 'B2*2', result: 6 }]);
  sheet.getCell('D2').value = { text: '链接文字', hyperlink: 'https://example.invalid/must-not-fetch' };
  sheet.getCell('E2').value = { richText: [{ text: '富文本' }, { text: '内容' }] };
  await workbook.xlsx.writeFile(path.join(root, '来源.xlsx'));
  const read = await documentRead({ path: '来源.xlsx' }, context);
  assert.match(read.text, /--- 中文表 ---/);
  assert.match(read.text, /C2: =B2\*2 \[cached: 6\]/);
  assert.match(read.text, /D2: 链接文字/);
  assert.match(read.text, /E2: 富文本内容/);
  assert.doesNotMatch(read.text, /example\.invalid/);
  await documentCreate({ path: '新表.xlsx', format: 'xlsx', title: '中文', rows: [['=1+2', 7, true, null]] }, context);
  const reopened = new ExcelJS.Workbook();
  await reopened.xlsx.readFile(path.join(root, '新表.xlsx'));
  assert.equal(reopened.worksheets[0].getCell('A2').value, '=1+2');
  assert.equal(reopened.worksheets[0].getCell('B2').value, 7);
  assert.match((await documentRead({ path: '新表.xlsx' }, context)).text, /A2: =1\+2/);
});

test('document tools create and read a real basic PDF, while refusing unsupported CJK output', async t => {
  const root = await directory(t), context = { workspaceRoot: root };
  await documentCreate({ path: 'report.pdf', format: 'pdf', title: 'Delivery Report', paragraphs: ['Verified 9 tests.', 'Second paragraph.'] }, context);
  const read = await documentRead({ path: 'report.pdf' }, context);
  assert.match(read.text, /Delivery Report/);
  assert.match(read.text, /Verified 9 tests\./);
  assert.equal(read.pages, 1);
  assert.equal(read.pagesRead, 1);
  await assert.rejects(documentCreate({ path: '中文.pdf', format: 'pdf', paragraphs: ['中文必须可读'] }, context), { code: 'DOCUMENT_PDF_FONT' });
  await assert.rejects(fs.stat(path.join(root, '中文.pdf')), { code: 'ENOENT' });
});

test('PDF reads are capped at fifty pages and report the omitted pages', async t => {
  const root = await directory(t), pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (let index = 1; index <= 51; index++) pdf.addPage().drawText(`unique-page-${index}`, { font });
  await fs.writeFile(path.join(root, 'pages.pdf'), await pdf.save());
  const read = await documentRead({ path: 'pages.pdf', maxChars: 60000 }, { workspaceRoot: root });
  assert.equal(read.pages, 51);
  assert.equal(read.pagesRead, 50);
  assert.equal(read.contentTruncated, true);
  assert.equal(read.truncated, true);
  assert.doesNotMatch(read.text, /unique-page-51/);
});

test('document creation never overwrites existing files or concurrent creations', async t => {
  const root = await directory(t), context = { workspaceRoot: root };
  await fs.writeFile(path.join(root, 'keep.docx'), 'unchanged');
  await assert.rejects(documentCreate({ path: 'keep.docx', format: 'docx', paragraphs: ['new'] }, context), { code: 'DOCUMENT_EXISTS' });
  assert.equal(await fs.readFile(path.join(root, 'keep.docx'), 'utf8'), 'unchanged');
  const outcomes = await Promise.allSettled([1, 2].map(index => documentCreate({ path: 'race.xlsx', format: 'xlsx', rows: [[index]] }, context)));
  assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(outcomes.find(result => result.status === 'rejected').reason.code, 'DOCUMENT_EXISTS');
  const read = await documentRead({ path: 'race.xlsx' }, context);
  assert.match(read.text, /A1: [12]/);
});

test('document tools reject path traversal, credential directories, links and missing parents', async t => {
  const root = await directory(t), outside = await directory(t), context = { workspaceRoot: root };
  for (const input of ['../escape.docx', 'C:/escape.docx', '.codex/data.docx', '.ssh/report.docx', '.env/report.docx', 'node_modules/report.docx']) {
    await assert.rejects(documentCreate({ path: input, format: 'docx', paragraphs: ['no'] }, context), error => ['WORKSPACE_PATH', 'WORKSPACE_PROTECTED', 'ENOENT'].includes(error.code), input);
  }
  await fs.mkdir(path.join(root, '.ssh'));
  await assert.rejects(documentCreate({ path: '.ssh/report.docx', format: 'docx', paragraphs: ['no'] }, context), { code: 'WORKSPACE_PROTECTED' });
  await fs.symlink(outside, path.join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(documentCreate({ path: 'linked/report.docx', format: 'docx', paragraphs: ['no'] }, context), { code: 'WORKSPACE_SYMLINK' });
  await assert.rejects(documentCreate({ path: 'missing/report.docx', format: 'docx', paragraphs: ['no'] }, context), { code: 'ENOENT' });
  await fs.writeFile(path.join(outside, 'original.docx'), 'outside');
  await fs.link(path.join(outside, 'original.docx'), path.join(root, 'hardlink.docx'));
  await assert.rejects(documentRead({ path: 'hardlink.docx' }, context), { code: 'WORKSPACE_HARDLINK' });
  assert.deepEqual(await fs.readdir(outside), ['original.docx']);
});

test('document tools bound file size, cells, content and reject unsupported document formats', async t => {
  const root = await directory(t), context = { workspaceRoot: root };
  const handle = await fs.open(path.join(root, 'huge.pdf'), 'w');
  await handle.truncate(DOCUMENT_LIMITS.maxFileBytes + 1); await handle.close();
  await assert.rejects(documentRead({ path: 'huge.pdf' }, context), { code: 'DOCUMENT_SIZE' });
  await assert.rejects(documentRead({ path: 'legacy.doc' }, context), { code: 'DOCUMENT_FORMAT' });
  await assert.rejects(documentRead({ path: 'a.docx', maxChars: 60001 }, context), { code: 'DOCUMENT_INPUT' });
  await assert.rejects(documentRead({ path: 'a.docx', offset: -1 }, context), { code: 'DOCUMENT_INPUT' });
  await assert.rejects(documentCreate({ path: 'x.xlsx', format: 'docx', paragraphs: ['no'] }, context), { code: 'DOCUMENT_FORMAT' });
  await assert.rejects(documentCreate({ path: 'x.xlsx', format: 'xlsx', rows: [[{ formula: '1+1' }]] }, context), { code: 'DOCUMENT_INPUT' });
  await assert.rejects(documentCreate({ path: 'x.xlsx', format: 'xlsx', rows: [['x'.repeat(32768)]] }, context), { code: 'DOCUMENT_INPUT' });
  await assert.rejects(documentCreate({ path: 'x.docx', format: 'docx', paragraphs: ['x'.repeat(500001)] }, context), { code: 'DOCUMENT_SIZE' });
  const workbook = new ExcelJS.Workbook(), sheet = workbook.addWorksheet('large');
  for (let index = 1; index <= 5001; index++) sheet.getCell(index, 1).value = index;
  await workbook.xlsx.writeFile(path.join(root, 'cells.xlsx'));
  await assert.rejects(documentRead({ path: 'cells.xlsx' }, context), { code: 'DOCUMENT_CELLS' });
});

test('Office preflight rejects forged expanded sizes before a document parser loads the container', async t => {
  const root = await directory(t), context = { workspaceRoot: root };
  await documentCreate({ path: 'source.docx', format: 'docx', paragraphs: ['valid'] }, context);
  const bytes = await fs.readFile(path.join(root, 'source.docx'));
  const central = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  assert.ok(central > 0);
  bytes.writeUInt32LE(DOCUMENT_LIMITS.maxEntryBytes + 1, central + 24);
  await fs.writeFile(path.join(root, 'forged.docx'), bytes);
  await assert.rejects(documentRead({ path: 'forged.docx' }, context), { code: 'DOCUMENT_SIZE' });
});

test('format parsing runs outside the service event loop and rejects malformed documents cleanly', async t => {
  const root = await directory(t), context = { workspaceRoot: root };
  await documentCreate({ path: 'async.docx', format: 'docx', paragraphs: ['可读取'] }, context);
  let timerFired = false;
  const reading = documentRead({ path: 'async.docx' }, context);
  setTimeout(() => { timerFired = true; }, 0);
  const result = await reading;
  assert.equal(timerFired, true);
  assert.match(result.text, /可读取/);
  await fs.writeFile(path.join(root, 'bad.pdf'), '%PDF-1.7\ninvalid');
  await assert.rejects(documentRead({ path: 'bad.pdf' }, context), { code: 'DOCUMENT_PARSE' });
});

test('parser deadline terminates its worker and subsequent document reads still succeed', async t => {
  const root = await directory(t), context = { workspaceRoot: root };
  await documentCreate({ path: 'deadline.docx', format: 'docx', paragraphs: ['保留原文件'] }, context);
  const before = await fs.readFile(path.join(root, 'deadline.docx'));
  const originalTimeout = globalThis.setTimeout;
  const timer = t.mock.method(globalThis, 'setTimeout', (callback, milliseconds, ...args) => originalTimeout(callback, milliseconds === DOCUMENT_LIMITS.parseTimeoutMs ? 1 : milliseconds, ...args));
  try { await assert.rejects(documentRead({ path: 'deadline.docx' }, context), { code: 'DOCUMENT_TIMEOUT' }); }
  finally { timer.mock.restore(); }
  assert.deepEqual(await fs.readFile(path.join(root, 'deadline.docx')), before);
  assert.match((await documentRead({ path: 'deadline.docx' }, context)).text, /保留原文件/);
});
