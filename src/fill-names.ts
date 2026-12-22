/**
 * "Fill in names" (board Z6) and the "Fill donor names into the CSV files"
 * step of the bulk export (board F8, #4407). A report the platform writes for
 * a Zero Trust branch holds donor codes such as `D-4M8QX`, never a donor's
 * name. This writes a copy of the report with the name, and the address and
 * the electoral number when asked, from the donors in the list on this
 * computer. Nothing here touches storage or the network.
 */
import { normaliseHeader, parseCsvRows } from './csv';
import { isDonorCode } from './finance-crypto';
import type { PersonRecord } from './types';

export type FillField = 'name' | 'address' | 'electoralNumber';

export const FILL_FIELDS: readonly FillField[] = ['name', 'address', 'electoralNumber'];

export const FILL_FIELD_LABELS: Record<FillField, string> = { name: 'Name', address: 'Address', electoralNumber: 'Electoral number' };

export interface FillCounts {
  /** Different donor codes in the file. */
  codeCount: number;
  /** How many of them the list holds. */
  foundCount: number;
  notFoundCount: number;
}

export interface FillResult extends FillCounts {
  text: string;
}

/**
 * A cell this step writes. A value that starts with `=`, `+`, `-`, `@`, a tab
 * or a carriage return gets a leading `'`, so a spreadsheet does not run it
 * as a formula: the same rule as the platform's own CSV files.
 */
function guarded(value: string): string {
  return /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
}

function csvCell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

function donorsByCode(people: readonly PersonRecord[]): Map<string, PersonRecord> {
  const map = new Map<string, PersonRecord>();
  for (const person of people) {
    if (person.kind === 'donor' && isDonorCode(person.username)) map.set(person.username.trim().toUpperCase(), person);
  }
  return map;
}

/** The first cell of the row that is a donor code, or -1. */
function codeColumn(row: readonly string[]): number {
  return row.findIndex((cell) => isDonorCode(cell));
}

function countCodes(rows: readonly string[][], donors: Map<string, PersonRecord>): FillCounts {
  const codes = new Set<string>();
  for (const row of rows.slice(1)) {
    const column = codeColumn(row);
    if (column >= 0) codes.add(row[column]!.trim().toUpperCase());
  }
  const foundCount = [...codes].filter((code) => donors.has(code)).length;
  return { codeCount: codes.size, foundCount, notFoundCount: codes.size - foundCount };
}

export function previewFill(text: string, people: readonly PersonRecord[]): FillCounts {
  return countCodes(parseCsvRows(text), donorsByCode(people));
}

function valueOf(donor: PersonRecord, field: FillField): string {
  if (field === 'name') return donor.name;
  if (field === 'address') return [donor.address, donor.postcode].filter((part) => part.trim() !== '').join(', ');
  return donor.electoralNumber ?? '';
}

/**
 * Writes the copy. The name goes into the cell that holds the code. The
 * address and the electoral number go into the column of that name when the
 * report has one, and into a new column at the end when it does not. A cell
 * that already holds a value keeps it.
 */
export function fillDonorNames(text: string, people: readonly PersonRecord[], fields: readonly FillField[]): FillResult {
  const rows = parseCsvRows(text);
  const donors = donorsByCode(people);
  const counts = countCodes(rows, donors);
  if (rows.length === 0) return { ...counts, text };
  const header = [...rows[0]!];
  const columnOf = new Map<FillField, number>();
  for (const field of fields) {
    if (field === 'name') continue;
    const label = FILL_FIELD_LABELS[field];
    let index = header.findIndex((cell) => normaliseHeader(cell) === normaliseHeader(label));
    if (index < 0) {
      header.push(label);
      index = header.length - 1;
    }
    columnOf.set(field, index);
  }
  const out = [header];
  for (const source of rows.slice(1)) {
    const row = [...source];
    while (row.length < header.length) row.push('');
    const column = codeColumn(row);
    const donor = column >= 0 ? donors.get(row[column]!.trim().toUpperCase()) : undefined;
    if (donor) {
      if (fields.includes('name') && donor.name.trim() !== '') row[column] = guarded(donor.name);
      for (const [field, index] of columnOf) {
        const value = valueOf(donor, field);
        if (value !== '' && (row[index] ?? '').trim() === '') row[index] = guarded(value);
      }
    }
    out.push(row);
  }
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  return { ...counts, text: out.map((row) => row.map(csvCell).join(',')).join(newline) + newline };
}

/** `ec-report-q3-2026.csv` to `ec-report-q3-2026-filled.csv`. */
export function filledFileName(fileName: string): string {
  const dot = fileName.toLowerCase().endsWith('.csv') ? fileName.length - 4 : fileName.length;
  return `${fileName.slice(0, dot)}-filled.csv`;
}
