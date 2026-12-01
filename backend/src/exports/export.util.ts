import ExcelJS from 'exceljs';
import type { Response } from 'express';
import PDFDocument from 'pdfkit';
import { businessDateIn, dateTimeIn } from '../common/business-date.js';
import { badRequest } from '../common/errors.js';
import { env } from '../config/env.js';

export type ColumnType = 'text' | 'money' | 'qty' | 'number' | 'percent' | 'date' | 'datetime';
export interface TableColumn {
  key: string;
  label: string;
  type?: ColumnType;
}
/** Format-neutral tabular result used by every report and export. */
export interface TableData {
  title: string;
  subtitle?: string;
  columns: TableColumn[];
  rows: Record<string, unknown>[];
  totals?: Record<string, unknown>;
  generatedAt?: string;
}
export type ExportFormat = 'csv' | 'xlsx' | 'pdf';
export const EXPORT_FORMATS: ExportFormat[] = ['csv', 'xlsx', 'pdf'];

const isNumeric = (t?: ColumnType) => t === 'money' || t === 'qty' || t === 'number' || t === 'percent';
const decimals = (t?: ColumnType) => (t === 'qty' ? 3 : t === 'number' ? 0 : 2);

function display(value: unknown, type?: ColumnType): string {
  if (value === null || value === undefined) return '';
  if (isNumeric(type)) {
    const n = Number(value);
    if (!Number.isFinite(n)) return String(value);
    return n.toLocaleString('en-US', { minimumFractionDigits: decimals(type), maximumFractionDigits: decimals(type) });
  }
  if (type === 'datetime') {
    const d = value instanceof Date ? value : new Date(String(value));
    // Instants are printed in the business timezone, never in UTC.
    return Number.isNaN(d.getTime()) ? String(value) : dateTimeIn(env().defaultTimezone, d);
  }
  if (value instanceof Date) return businessDateIn(env().defaultTimezone, value);
  return String(value);
}

/** Neutralises spreadsheet formula injection in exported text cells. */
const safeText = (s: string) => (/^[=+\-@\t\r]/.test(s) ? `'${s}` : s);

function toCsv(data: TableData): Buffer {
  const esc = (s: string) => (/[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  const cell = (row: Record<string, unknown>, c: TableColumn) => {
    const v = row[c.key];
    if (v === null || v === undefined) return '';
    if (isNumeric(c.type)) return String(v);
    return esc(safeText(display(v, c.type)));
  };
  const lines = [data.columns.map((c) => esc(c.label)).join(',')];
  for (const row of data.rows) lines.push(data.columns.map((c) => cell(row, c)).join(','));
  if (data.totals) lines.push(data.columns.map((c) => cell(data.totals!, c)).join(','));
  // BOM so Excel opens UTF-8 (e.g. Bangla names) correctly.
  return Buffer.from('﻿' + lines.join('\r\n') + '\r\n', 'utf8');
}

async function toXlsx(data: TableData): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Ananta Fair Price Shop';
  wb.created = new Date();
  const ws = wb.addWorksheet(data.title.replace(/[\\/?*[\]:]/g, ' ').slice(0, 31) || 'Report');
  ws.addRow([data.title]).font = { bold: true, size: 14 };
  ws.addRow([data.subtitle ?? '']);
  ws.addRow([]);
  const header = ws.addRow(data.columns.map((c) => c.label));
  header.font = { bold: true };
  header.eachCell((cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE5E7EB' } };
    cell.border = { bottom: { style: 'thin' } };
  });
  const toCell = (row: Record<string, unknown>, c: TableColumn) => {
    const v = row[c.key];
    if (v === null || v === undefined || v === '') return null;
    if (isNumeric(c.type)) {
      const n = Number(v);
      return Number.isFinite(n) ? n : String(v);
    }
    return safeText(display(v, c.type));
  };
  for (const row of data.rows) ws.addRow(data.columns.map((c) => toCell(row, c)));
  if (data.totals) ws.addRow(data.columns.map((c) => toCell(data.totals!, c))).font = { bold: true };
  data.columns.forEach((c, i) => {
    const col = ws.getColumn(i + 1);
    const longest = Math.max(c.label.length, ...data.rows.slice(0, 500).map((r) => display(r[c.key], c.type).length));
    col.width = Math.min(50, Math.max(10, longest + 2));
    if (isNumeric(c.type)) {
      col.numFmt = c.type === 'qty' ? '#,##0.000' : c.type === 'number' ? '#,##0' : '#,##0.00';
      col.alignment = { horizontal: 'right' };
    }
  });
  ws.views = [{ state: 'frozen', ySplit: 4 }];
  return Buffer.from(await wb.xlsx.writeBuffer());
}

function toPdf(data: TableData): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 30, bufferPages: true });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    // The standard PDF fonts only cover Latin-1; replace anything else so rendering never fails.
    const latin = (s: string) => s.replace(/[^\x20-\x7E\xA0-\xFF]/g, '?');
    const width = doc.page.width - 60;
    const weights = data.columns.map((c) => (isNumeric(c.type) ? 1 : c.type === 'date' ? 1 : 1.6));
    const total = weights.reduce((a, b) => a + b, 0);
    const widths = weights.map((w) => (w / total) * width);
    const fontSize = data.columns.length > 10 ? 6.5 : data.columns.length > 7 ? 7.5 : 8.5;
    const rowHeight = fontSize + 7;

    doc.font('Helvetica-Bold').fontSize(14).text(latin(data.title), 30, 30);
    if (data.subtitle) doc.font('Helvetica').fontSize(9).fillColor('#444').text(latin(data.subtitle));
    doc.fillColor('#000').moveDown(0.5);
    let y = doc.y;

    const drawRow = (values: string[], bold: boolean, shaded: boolean) => {
      if (y + rowHeight > doc.page.height - 40) {
        doc.addPage();
        y = 30;
        if (!shaded) drawRow(data.columns.map((c) => c.label), true, true);
      }
      if (shaded) doc.rect(30, y - 2, width, rowHeight).fill('#E5E7EB').fillColor('#000');
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(fontSize);
      let x = 30;
      values.forEach((v, i) => {
        doc.text(latin(v), x + 2, y, {
          width: widths[i] - 4,
          height: rowHeight - 2,
          align: isNumeric(data.columns[i].type) ? 'right' : 'left',
          lineBreak: false,
          ellipsis: true,
        });
        x += widths[i];
      });
      y += rowHeight;
    };

    drawRow(data.columns.map((c) => c.label), true, true);
    for (const row of data.rows) drawRow(data.columns.map((c) => display(row[c.key], c.type)), false, false);
    if (data.totals) {
      doc.moveTo(30, y - 1).lineTo(30 + width, y - 1).stroke('#666');
      drawRow(data.columns.map((c) => display(data.totals![c.key], c.type)), true, false);
    }
    if (data.rows.length === 0) doc.font('Helvetica').fontSize(9).text('No records for the selected filters.', 30, y + 6);

    const range = doc.bufferedPageRange();
    const stamp = `Generated ${data.generatedAt ?? dateTimeIn(env().defaultTimezone)} (${env().defaultTimezone})`;
    for (let i = 0; i < range.count; i++) {
      doc.switchToPage(range.start + i);
      doc.font('Helvetica').fontSize(7).fillColor('#666')
        .text(`${stamp}   -   Page ${i + 1} of ${range.count}`, 30, doc.page.height - 28, { lineBreak: false });
    }
    doc.end();
  });
}

export interface RenderedFile {
  buffer: Buffer;
  contentType: string;
  extension: string;
}

export async function renderTable(data: TableData, format: string): Promise<RenderedFile> {
  switch (format) {
    case 'csv':
      return { buffer: toCsv(data), contentType: 'text/csv; charset=utf-8', extension: 'csv' };
    case 'xlsx':
      return {
        buffer: await toXlsx(data),
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        extension: 'xlsx',
      };
    case 'pdf':
      return { buffer: await toPdf(data), contentType: 'application/pdf', extension: 'pdf' };
    default:
      throw badRequest('INVALID_FORMAT', 'format must be one of csv, xlsx, pdf');
  }
}

export function sendFile(res: Response, file: RenderedFile, baseName: string) {
  const name = `${baseName.replace(/[^A-Za-z0-9._-]+/g, '-')}.${file.extension}`;
  res.setHeader('Content-Type', file.contentType);
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.end(file.buffer);
}
