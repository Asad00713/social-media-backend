import { toCsv } from './contacts-csv';

const BOM = '\uFEFF';

describe('toCsv', () => {
  it('writes a BOM, CRLF lines and quotes commas and quotes', () => {
    expect(toCsv(['Name'], [['a,"b"']])).toBe(`${BOM}Name\r\n"a,""b"""\r\n`);
  });

  it('writes only the header when there are no rows', () => {
    expect(toCsv(['Name', 'Phone'], [])).toBe(`${BOM}Name,Phone\r\n`);
  });

  it('turns null into an empty cell', () => {
    expect(toCsv(['A', 'B', 'C'], [['x', null, 'z']])).toBe(
      `${BOM}A,B,C\r\nx,,z\r\n`,
    );
  });

  it('quotes a cell with a line break', () => {
    expect(toCsv(['N'], [['a\nb']])).toBe(`${BOM}N\r\n"a\nb"\r\n`);
  });

  describe('formula guard', () => {
    it.each([
      ['=HYPERLINK(1)', "'=HYPERLINK(1)"],
      ['+SUM(1)', "'+SUM(1)"],
      ['-1+1', "'-1+1"],
      ['@cmd', "'@cmd"],
    ])('prefixes %s with an apostrophe', (cell, expected) => {
      expect(toCsv(['N'], [[cell]])).toBe(`${BOM}N\r\n${expected}\r\n`);
    });

    it('prefixes a leading tab and quotes it', () => {
      expect(toCsv(['N'], [['\tx']])).toBe(`${BOM}N\r\n'\tx\r\n`);
    });

    it('prefixes a leading CR and quotes it', () => {
      expect(toCsv(['N'], [['\rx']])).toBe(`${BOM}N\r\n"'\rx"\r\n`);
    });

    it('guards and then quotes when the cell also has a comma', () => {
      expect(toCsv(['N'], [['=1,2']])).toBe(`${BOM}N\r\n"'=1,2"\r\n`);
    });

    it('leaves an E.164 phone alone', () => {
      expect(toCsv(['Phone'], [['+923001234567']])).toBe(
        `${BOM}Phone\r\n+923001234567\r\n`,
      );
    });

    it('still guards a plus that is not a bare E.164 number', () => {
      expect(toCsv(['N'], [['+92 300 1234567']])).toBe(
        `${BOM}N\r\n'+92 300 1234567\r\n`,
      );
      expect(toCsv(['N'], [['+1234567890123456']])).toBe(
        `${BOM}N\r\n'+1234567890123456\r\n`,
      );
      expect(toCsv(['N'], [['+1+1']])).toBe(`${BOM}N\r\n'+1+1\r\n`);
    });

    it('does not guard a sign in the middle of a cell', () => {
      expect(toCsv(['N'], [['a=b']])).toBe(`${BOM}N\r\na=b\r\n`);
    });

    it('guards the header cells too', () => {
      expect(toCsv(['=x'], [])).toBe(`${BOM}'=x\r\n`);
    });
  });
});
