/** "Fill in names" (`src/fill-names.ts`, board Z6, RestoreMemberEngagement #4407). */
import { describe, expect, it } from 'vitest';
import { fillDonorNames, filledFileName, previewFill } from '../../src/fill-names';
import { emptyPerson, type PersonRecord } from '../../src/types';

function donor(code: string, name: string, extra: Partial<PersonRecord> = {}): PersonRecord {
  return { ...emptyPerson(code), code, name, kind: 'donor', ...extra };
}

const PEOPLE = [
  donor('D-4M8QX', 'Jane Example', { address: '1 High Street', postcode: 'AB1 2CD', electoralNumber: 'PD1-123' }),
  donor('D-7K2M9', '=HYPERLINK("x")'),
  // A member whose username looks like a donor code is not a donor.
  { ...emptyPerson('D-ZZZZZ'), name: 'Not A Donor', kind: 'member' as const },
];

const REPORT = ['Date,Donor,Amount', '2026-07-01,D-4M8QX,600.00', '2026-08-01,d-4m8qx,50.00', '2026-08-02,D-ZZZZZ,10.00', '2026-08-03,D-NOPE1,20.00', '2026-08-04,,5.00'].join('\n') + '\n';

describe('previewFill', () => {
  it('counts each different donor code once, and how many of them the list holds', () => {
    expect(previewFill(REPORT, PEOPLE)).toEqual({ codeCount: 3, foundCount: 1, notFoundCount: 2 });
  });

  it('an empty file has no codes', () => {
    expect(previewFill('', PEOPLE)).toEqual({ codeCount: 0, foundCount: 0, notFoundCount: 0 });
  });
});

describe('fillDonorNames', () => {
  it('writes the name in the code cell, for any case of the code, and leaves an unknown code as it is', () => {
    const result = fillDonorNames(REPORT, PEOPLE, ['name']);
    expect(result.text).toBe(
      ['Date,Donor,Amount', '2026-07-01,Jane Example,600.00', '2026-08-01,Jane Example,50.00', '2026-08-02,D-ZZZZZ,10.00', '2026-08-03,D-NOPE1,20.00', '2026-08-04,,5.00'].join('\n') + '\n',
    );
    expect(result.foundCount).toBe(1);
  });

  it('adds an Address and an Electoral number column at the end when the report has none', () => {
    const lines = fillDonorNames(REPORT, PEOPLE, ['address', 'electoralNumber']).text.split('\n');
    expect(lines[0]).toBe('Date,Donor,Amount,Address,Electoral number');
    expect(lines[1]).toBe('2026-07-01,D-4M8QX,600.00,"1 High Street, AB1 2CD",PD1-123');
    expect(lines[3]).toBe('2026-08-02,D-ZZZZZ,10.00,,');
  });

  it('fills an existing column only where the cell is empty', () => {
    const text = 'Donor,address\r\nD-4M8QX,\r\nD-4M8QX,Kept Road\r\n';
    expect(fillDonorNames(text, PEOPLE, ['address']).text).toBe('Donor,address\r\nD-4M8QX,"1 High Street, AB1 2CD"\r\nD-4M8QX,Kept Road\r\n');
  });

  it('puts a quote mark before a value a spreadsheet would run as a formula', () => {
    const text = 'Donor\nD-7K2M9\n';
    expect(fillDonorNames(text, PEOPLE, ['name']).text).toBe('Donor\n"\'=HYPERLINK(""x"")"\n');
  });

  it('with no fields ticked the copy holds the same rows', () => {
    expect(fillDonorNames(REPORT, PEOPLE, []).text).toBe(REPORT);
  });

  it('an empty file comes back empty', () => {
    expect(fillDonorNames('', PEOPLE, ['name']).text).toBe('');
  });
});

describe('filledFileName', () => {
  it.each([
    ['ec-report-q3-2026.csv', 'ec-report-q3-2026-filled.csv'],
    ['REPORT.CSV', 'REPORT-filled.csv'],
    ['report', 'report-filled.csv'],
  ])('%s becomes %s', (input, output) => {
    expect(filledFileName(input)).toBe(output);
  });
});
