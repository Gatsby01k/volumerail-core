// A report about one month of a merchant's payments, from files that the merchant exported (README, "A month of a merchant's payments").
//
//   npm run month -- FOLDER        read FOLDER/month.json and the files that it names; write report.html and findings.csv there
//   npm run month -- --example     the same for an invented month, in .tmp/month-example/
//
// It reads files and writes files. It knows no database, no processor and no network, and it changes nothing at the merchant's.
// A merchant's data must never be committed. So a folder in a git repository is refused, but for .tmp/ of this one, which git ignores.

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkMonth, standing } from '../modules/month-check/check.ts';
import { parseCsv } from '../modules/month-check/csv.ts';
import { readFiles, Refused } from '../modules/month-check/files.ts';
import { NOTES, renderList, renderPage } from '../modules/month-check/page.ts';
import { inventMonth } from '../tests/fixtures/month.ts';

/** As the disk writes it. Another spelling may lead to the same folder, and would look like another one. */
const real = (path: string): string => realpathSync.native(path);
const ROOT = real(resolve(dirname(fileURLToPath(import.meta.url)), '..'));
const PAGE = 'report.html';
const LIST = 'findings.csv';

/** Whether git could take a folder into a repository: this one, which is public, or any other. */
export function committable(folder: string): boolean {
  const path = relative(ROOT, folder);
  if (path === '.tmp' || path.startsWith(`.tmp${sep}`)) return false;
  if (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path)) return true;
  for (let at = folder; ; at = dirname(at)) {
    if (existsSync(resolve(at, '.git'))) return true;
    if (at === dirname(at)) return false;
  }
}

/** Whether somebody has written into the list of an earlier run what they found out, or it is no list of this program at all. */
function noted(list: string): boolean {
  if (!existsSync(list)) return false;
  try {
    const { header, rows } = parseCsv(readFileSync(list, 'utf8'));
    const notes = header.indexOf(NOTES);
    return notes < 0 || rows.some((r) => r.cells[notes] !== '');
  } catch {
    return true;
  }
}

/** The text of a file in the merchant's folder. A name may not lead out of it, and what is not UTF-8 is not read as if it were. */
function reader(folder: string): (file: string) => string {
  return (file) => {
    if (file !== basename(file)) throw new Refused([`${file}: a file has to lie in the folder itself`]);
    if (file === PAGE || file === LIST) throw new Refused([`${file}: the program writes a file of this name. Give yours another one`]);
    let bytes: Buffer;
    try {
      bytes = readFileSync(resolve(folder, file));
    } catch {
      throw new Refused([`${file} is not in the folder`]);
    }
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new Refused([`${file} is not a text in UTF-8. Export it again as "CSV UTF-8"`]);
    }
  };
}

export function run(folder: string, say: (line: string) => void): void {
  if (!existsSync(folder)) throw new Refused([`there is no folder ${folder}`]);
  const path = real(folder);
  if (committable(path)) throw new Refused(['this folder lies in a git repository, and a merchant\'s files must never be committed. Keep them outside of any, or in .tmp/ of this one']);
  if (noted(resolve(path, LIST))) throw new Refused([`${LIST} has notes in it, which a new list would erase. Give it another name first`]);
  const read = reader(path);
  const report = checkMonth(readFiles(read('month.json'), read));
  writeFileSync(resolve(path, PAGE), renderPage(report));
  writeFileSync(resolve(path, LIST), `\uFEFF${renderList(report)}`); // a spreadsheet takes it for another alphabet without the mark
  const number = (of: string): number => report.items.filter((i) => standing(i) === of).length;
  say(`${report.items.length} payments: ${number('agreed')} agree, ${number('contradicted')} contradict, ${number('open')} without an answer, `
    + `${number('unproved')} not provable; ${report.unexplained.length} movements without an order; ${report.account.gaps.length} gaps in the statement`);
  say(`written: ${resolve(folder, PAGE)} and ${LIST}`);
}

if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  const [folder, ...others] = process.argv.slice(2);
  try {
    if (!folder || others.length) throw new Refused(['usage: npm run month -- FOLDER, or npm run month -- --example']);
    if (folder === '--example') {
      const place = resolve(ROOT, '.tmp/month-example');
      const month = inventMonth(7, { payouts: 420, deposits: 760, troubles: 3 });
      mkdirSync(place, { recursive: true });
      for (const [file, text] of Object.entries(month.files)) writeFileSync(resolve(place, file), text);
      writeFileSync(resolve(place, 'month.json'), `${JSON.stringify(month.settings, null, 2)}\n`);
      run(place, console.log);
    } else {
      run(folder, console.log);
    }
  } catch (err) {
    if (!(err instanceof Refused)) throw err;
    console.error(`No report: ${err.message}`);
    process.exitCode = 2;
  }
}
