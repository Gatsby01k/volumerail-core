// CSV, read strictly: a file that is not one table is refused with the line, and never repaired. A row that was shifted by one
// cell would put an amount where a balance is expected, and the report would be wrong without anybody noticing.

export interface Row {
  /** the line of the file where the row begins, counted from 1 */
  line: number;
  cells: string[];
}

export interface Table {
  header: string[];
  rows: Row[];
}

export class CsvError extends Error {
  override name = 'CsvError';
}

/** RFC 4180, with a comma, a semicolon or a tab between the cells: whichever the first line has most of. */
export function parseCsv(input: string): Table {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const head = text.slice(0, text.search(/[\r\n]|$/)).replace(/"[^"]*"/g, '');
  const separator = [',', ';', '\t'].reduce((a, b) => (head.split(b).length > head.split(a).length ? b : a));
  const rows: Row[] = [];
  let cells: string[] = [];
  let line = 1;
  let start = 1;
  for (let at = 0; at < text.length || cells.length > 0;) {
    let value = '';
    if (text[at] === '"') {
      at++;
      for (;;) {
        const quote = text.indexOf('"', at);
        if (quote < 0) throw new CsvError(`line ${start}: a quotation mark is never closed`);
        value += text.slice(at, quote);
        at = quote + 1;
        if (text[at] !== '"') break;
        value += '"';
        at++;
      }
      line += value.split('\n').length - 1;
      if (at < text.length && text[at] !== separator && text[at] !== '\r' && text[at] !== '\n') {
        throw new CsvError(`line ${line}: there is text after a closing quotation mark`);
      }
    } else {
      const from = at;
      while (at < text.length && text[at] !== separator && text[at] !== '\r' && text[at] !== '\n') at++;
      value = text.slice(from, at);
    }
    cells.push(value.trim());
    if (text[at] === separator) {
      at++;
      continue;
    }
    if (cells.length > 1 || cells[0] !== '') rows.push({ line: start, cells }); // a blank line is not a row
    cells = [];
    at += text[at] === '\r' && text[at + 1] === '\n' ? 2 : 1;
    line++;
    start = line;
  }
  const first = rows.shift();
  if (!first) throw new CsvError('the file is empty');
  const twice = first.cells.find((name, i) => name !== '' && first.cells.indexOf(name) !== i);
  if (twice !== undefined) throw new CsvError(`line ${first.line}: two columns are called ${JSON.stringify(twice)}`);
  const odd = rows.find((r) => r.cells.length !== first.cells.length);
  if (odd) throw new CsvError(`line ${odd.line}: ${odd.cells.length} cells, but the header has ${first.cells.length}`);
  return { header: first.cells, rows };
}

/** One cell. Text that a spreadsheet would run as a formula stays text; a number stays a number. */
function cell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) && !/^-?\d+(?:\.\d+)?$/.test(value) ? `'${value}` : value;
  return /[",;\t\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

export const writeCsv = (rows: readonly (readonly string[])[]): string => rows.map((r) => `${r.map(cell).join(',')}\r\n`).join('');
