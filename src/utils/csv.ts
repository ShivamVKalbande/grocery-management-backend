/**
 * Minimal CSV reading and writing (RFC 4180): quoted cells, commas and line breaks inside quotes, "" for a quote,
 * CRLF or LF line ends, a UTF-8 byte-order mark, and semicolon-separated files (what Excel writes in some regions).
 */

export function parseCsv(text: string): string[][] {
  const src = text.replace(/^﻿/, '');
  const firstLine = src.slice(0, src.search(/\r?\n|$/));
  const sep = !firstLine.includes(',') && firstLine.includes(';') ? ';' : ',';
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i++;
        } else inQuotes = false;
      } else cell += ch;
    } else if (ch === '"' && cell === '') inQuotes = true;
    else if (ch === sep) {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  // Drop completely empty lines (Excel often leaves some at the end).
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

const needsQuotes = /[",\r\n;]|^\s|\s$/;

/** Text that a spreadsheet would run as a formula (=, +, -, @) is prefixed with ' so it opens as plain text. */
function safeCell(v: string): string {
  return /^[=+\-@\t\r]/.test(v) && !/^-?\d+(\.\d+)?$/.test(v) ? `'${v}` : v;
}

export function toCsv(rows: (string | number | null | undefined)[][]): string {
  const lines = rows.map((r) =>
    r
      .map((v) => {
        const s = safeCell(v === null || v === undefined ? '' : String(v));
        return needsQuotes.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      })
      .join(',')
  );
  // The byte-order mark makes Excel open Hindi and Marathi text correctly.
  return `﻿${lines.join('\r\n')}\r\n`;
}
