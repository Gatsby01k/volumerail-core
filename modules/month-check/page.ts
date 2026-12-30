// The report as one page that can be read, printed and sent: no script, no picture and no address of another server in it. Whatever
// came out of a merchant's file is escaped, because an order ID can hold anything. The list beside it is for the merchant's team,
// with an empty column for what they find out about each line.

import { standing, type Code, type Item, type Report, type Settlement, type Standing } from './check.ts';
import { writeCsv } from './csv.ts';
import { DAY, HOUR, USUAL, type MovementKind, type Said, type StatementLine } from './files.ts';
import { movements, type Doubt, type Gap } from './statement.ts';

/** What each finding is called, what it means, and what to do about it. The order is the order in which to look at them. */
const FINDINGS: [Exclude<Code, 'AGREED'>, title: string, means: string, next: string][] = [
  ['PAID_TWICE', 'Paid more than once',
    'More money left the account than the order asked for. Either one request was carried out twice, or a payout that seemed to have failed was made again.',
    'Ask the provider whether each payment reached the player. If you split large payouts on purpose, these may be right.'],
  ['FAILED_BUT_LEFT', 'Failed in your system, but the money left',
    'Your system says that these payouts failed. The account shows that the money went out and did not come back.',
    'Do not pay them again before the provider has told you in writing what became of them.'],
  ['PAID_NOT_THERE', 'Paid in your system, but not on the account',
    'Your system says that these payouts were made. The account never paid them, so no player got this money from it.',
    'If they went through another provider or account, tell us and we will take them out. If not, the player is still owed the money.'],
  ['PAID_CAME_BACK', 'Paid in your system, but the money came back',
    'The money left the account and was returned, so the player did not get it. Your system still says paid.',
    'Check whether the player was paid in another way. If not, the money is still owed.'],
  ['CREDITED_NO_MONEY', 'Deposits counted, but the money never arrived',
    'Your system took these deposits for paid. The account never received them.',
    'If they came through another provider or account, tell us and we will take them out. If not, find out why your system counted them.'],
  ['TAKEN_BACK', 'Deposits taken back by the provider',
    'The money arrived, and later the provider took the same amount out of the account again.',
    'Ask the provider for the reason. The player may still have the credit.'],
  ['ARRIVED_UNNOTICED', 'The player paid, and your system does not know',
    'The money of these deposits is on the account. Your system says that they failed, or still waits for them.',
    'The player is owed the credit or the money.'],
  ['RECEIVED_TWICE', 'Deposits received more than once',
    'More money arrived than the player was asked for.',
    'Ask the provider about the surplus before you use it or send it back.'],
  ['OTHER_AMOUNT', 'Another amount than the one ordered',
    'The account shows another amount for these payments than your system does.',
    'One of the two is wrong. Compare the payment with the provider\'s own record of it.'],
  ['OPEN_LEFT', 'The money left, and nobody has said whether it arrived',
    'Your system has no final answer. The account shows that the money went out and has not come back.',
    'Ask the provider for the final status of each one. Do not pay again before you have it.'],
  ['OPEN_CAME_BACK', 'The money came back, and your system still waits',
    'The account got the money back, so these payouts did not go through. Your system has not noticed.',
    'Ask the provider to confirm that each one is final. Then it can be closed, and the player can be paid.'],
  ['OPEN_NEVER_LEFT', 'Your system still waits, but no money has left',
    'The account shows nothing for these payouts.',
    'Ask the provider whether the request can still be carried out. Pay again only when it cannot.'],
  ['OPEN_NOTHING_CAME', 'Deposits without an answer, and without money',
    'Your system still waits for these deposits. Nothing arrived for them, so no money is at stake.',
    'They can be closed once the provider confirms that they have ended.'],
];

const STANDINGS: [Standing, color: string, label: string][] = [
  ['agreed', '#6f8f00', 'Your records and the account agree'],
  ['contradicted', '#c92a2a', 'They contradict each other'],
  ['open', '#e8a200', 'Your system has no final answer'],
  ['unproved', '#a3adb0', 'These files cannot prove it'],
];

const KINDS: [MovementKind | 'missing', string][] = [
  ['collection', 'Deposits'], ['collection_return', 'Deposits taken back'], ['payout', 'Payouts'], ['payout_return', 'Payouts that came back'],
  ['refund', 'Refunds'], ['refund_return', 'Refunds that came back'], ['fee', 'Fees and taxes'], ['fee_return', 'Fees given back'],
  ['settlement', 'Sent to your bank'], ['settlement_return', 'Came back instead of reaching your bank'], ['topup', 'Added by you'],
  ['transfer', 'Moved between your accounts'], ['other', 'Corrections by the provider'], ['missing', 'Lines that are missing from the file'],
];
/** Why something is not proved, and what would prove it. */
const DOUBTS: Record<Doubt, [why: string, settles: string]> = {
  account: ['The statement shows no payment of this kind at all, so they may be on another account', 'The statement of that account'],
  balances: ['The statement has no balances, so a missing line would not show', 'A statement with the balance on every line'],
  early: ['It was ordered before the statement begins, or so soon after that a missing line would not show', 'A statement that begins earlier'],
  gap: ['Lines are missing from the statement, and they could be from after it was ordered', 'A new export without the gaps'],
  late: ['The statement ends too soon after it was ordered or finished', 'A statement that goes on for a few days more'],
  half: ['Money came back, but the statement does not show that it left', 'A statement that begins earlier'],
  stranger: ['A movement that names no order has the same amount, and could belong to it', 'The provider\'s answer about that movement'],
};
const SAID: Record<Said, string> = { paid: 'paid', failed: 'failed', open: 'no answer yet' };
const OUTCOMES: Record<Settlement['outcome'], string> = {
  received: 'arrived', late: 'arrived late', differs: 'another amount arrived', missing: 'not in the bank\'s file', returned: 'came back to the account',
  early: 'too early to say', unknown: 'unknown',
};
const AMISS: ReadonlySet<Settlement['outcome']> = new Set(['late', 'differs', 'missing', 'returned']);
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** More lines than this are for the list, not for the page. */
const SHOWN = 12;

const h = (text: string): string => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const count = (n: number): string => String(n).replace(/\B(?=(\d{3})+$)/g, ',');
const many = (n: number, one: string, more = `${one}s`): string => `${count(n)} ${n === 1 ? one : more}`;
const sum = <T>(all: readonly T[], of: (x: T) => bigint): bigint => all.reduce((s, x) => s + of(x), 0n);
/** Rounded to the nearest unit; half goes up. */
const share = (n: bigint, of: bigint): bigint => (2n * n + of) / (2n * of);

function plain(n: bigint, decimals: number): string {
  const digits = (n < 0n ? -n : n).toString().padStart(decimals + 1, '0');
  const whole = digits.slice(0, digits.length - decimals);
  return `${n < 0n ? '-' : ''}${whole}${decimals ? `.${digits.slice(-decimals)}` : ''}`;
}
const grouped = (n: bigint, decimals: number): string => {
  const [whole, fraction] = plain(n < 0n ? -n : n, decimals).split('.') as [string, string?];
  return `${n < 0n ? '−' : ''}${whole.replace(/\B(?=(\d{3})+$)/g, ',')}${fraction === undefined ? '' : `.${fraction}`}`;
};
const date = (t: number): string => { const d = new Date(t); return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]!.slice(0, 3)}`; };
const moment = (t: number): string => `${date(t)}, ${new Date(t).toISOString().slice(11, 16)}`;
const iso = (t: number): string => new Date(t).toISOString().slice(0, 19).replace('T', ' ');
function duration(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (ms >= 2 * DAY) return many(Math.floor(ms / DAY), 'day');
  if (ms >= HOUR) return `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ''}`;
  return minutes ? `${minutes} min` : `${Math.floor(ms / 1000)} s`;
}

/** What the account shows of a payment, in words. An amount is said only where it is another one than ordered. */
function story({ order, lines }: Item, money: (n: bigint) => string): string {
  const [went, back] = order.kind === 'collection' ? ['arrived', 'taken back'] : ['left', 'came back'];
  let times = 0;
  return lines.toSorted((a, b) => a.time - b.time).map((l) => {
    const what = l.sign !== USUAL[order.kind] ? back : times++ ? `${went} again` : went;
    return `${what} ${moment(l.time)}${l.amount === order.amount ? '' : ` (${money(l.amount)})`}${l.kind === 'other' ? `, as ${h(l.type)}` : ''}`;
  }).join('<br>') || 'nothing';
}

type Cell = string | { n: string } | { wide: string };
function table(head: Cell[], rows: Cell[][], options: { foot?: Cell[]; className?: string } = {}): string {
  const cell = (tag: 'td' | 'th', c: Cell): string => typeof c === 'string' ? `<${tag}>${c}</${tag}>` : 'n' in c ? `<${tag} class="n">${c.n}</${tag}>` : `<${tag} class="wide">${c.wide}</${tag}>`;
  const row = (tag: 'td' | 'th', cells: Cell[]): string => `<tr>${cells.map((c) => cell(tag, c)).join('')}</tr>`;
  return `<div class="scroll"><table${options.className ? ` class="${options.className}"` : ''}><thead>${row('th', head)}</thead><tbody>${rows.map((r) => row('td', r)).join('\n')}</tbody>${
    options.foot ? `<tfoot>${row('td', options.foot)}</tfoot>` : ''}</table></div>`;
}

export function renderPage(r: Report): string {
  const { settings: s, account, items } = r;
  const money = (n: bigint): string => grouped(n, s.decimals);
  const cash = (n: bigint): string => `${h(s.currency)} ${money(n)}`;
  const signed = (n: bigint): string => (n > 0n ? `+${money(n)}` : money(n));
  const start = new Date(s.from);
  const month = `${MONTHS[start.getUTCMonth()]} ${start.getUTCFullYear()}`;
  const provider = h(s.provider);

  const by = Object.groupBy(items, standing);
  const amount = (all: readonly Item[]): bigint => sum(all, (i) => i.order.amount);
  // What needs an answer: money is at stake, and the files prove it.
  const doubtful = [...by.contradicted ?? [], ...by.open ?? []].filter((i) => i.amount > 0n);
  const idle = (by.contradicted?.length ?? 0) + (by.open?.length ?? 0) - doubtful.length;
  const strangers = r.unexplained.length;
  const questions = doubtful.length + strangers;
  const stake = sum(doubtful, (i) => i.amount) + sum(r.unexplained, (l) => l.amount);
  const agreed = by.agreed?.length ?? 0;
  const unproved = by.unproved?.length ?? 0;

  // The first thing that is read has to be the right one, also when the files prove little. Its numbers add up to the payments of the month.
  const inMonth = `ordered in ${MONTHS[start.getUTCMonth()]}`;
  const headline = [
    questions > 0 ? `<h1>${many(questions, 'payment')} ${questions === 1 ? 'needs' : 'need'} an answer</h1><p class="lead"><b>${cash(stake)}</b> is at stake.</p>`
      : agreed > 0 ? '<h1>Nothing contradicts your records</h1>' : '<h1>These files cannot prove what became of your payments</h1>',
    strangers > 0 ? `<p>${doubtful.length > 0 ? `${count(doubtful.length)} of them ${doubtful.length === 1 ? 'was' : 'were'} ${inMonth}. ${strangers === 1 ? 'One more is' : `The other ${count(strangers)} are`}` : strangers === 1 ? 'It is' : 'They are'} on the account, and your file has no order for ${strangers === 1 ? 'it' : 'them'}.</p>` : '',
    agreed > 0 ? `<p>For ${count(agreed)} of the ${many(items.length, 'payment')} that ${items.length === 1 ? 'was' : 'were'} ${inMonth}, your records and the account agree.</p>` : '',
    unproved > 0 ? `<p>For ${count(unproved)}, worth ${cash(amount(by.unproved!))}, these files cannot prove what became of ${unproved === 1 ? 'it' : 'them'}. We do not call ${unproved === 1 ? 'it' : 'them'} right or wrong.</p>` : '',
    idle > 0 ? `<p>${many(idle, 'deposit')} ${idle === 1 ? 'has' : 'have'} no final answer, but no money is at stake.</p>` : '',
  ].join('');

  const kinds: [string, Item[]][] = [
    ['Payouts and refunds', items.filter((i) => i.order.kind !== 'collection')],
    ['Deposits', items.filter((i) => i.order.kind === 'collection')],
  ];
  const whole = amount(items);
  const parts = STANDINGS.map(([key, color, label]) => ({ key, color, label, all: by[key] ?? [] })).filter((p) => p.all.length > 0);
  const percent = (n: bigint, of: bigint): string => (of === 0n ? '0' : plain(share(n * 1000n, of), 1));
  const bar = `<div class="bar" role="img" aria-label="${h(parts.map((p) => `${p.label}: ${s.currency} ${money(amount(p.all))}, ${percent(amount(p.all), whole)} %`).join('. '))}">${
    parts.map((p) => `<span style="flex:${percent(amount(p.all), whole)} 0 3px;background:${p.color}" title="${h(`${p.label}: ${percent(amount(p.all), whole)} % of the money`)}"></span>`).join('')}</div>`;
  const overview = table(
    ['', ...kinds.flatMap(([name]) => [{ n: name }, { n: h(s.currency) }])],
    parts.map((p) => [`<i style="background:${p.color}"></i>${p.label}`, ...kinds.flatMap(([, all]) => {
      const some = all.filter((i) => standing(i) === p.key);
      return [{ n: count(some.length) }, { n: money(amount(some)) }];
    })]),
    { foot: ['Ordered in the month', ...kinds.flatMap(([, all]) => [{ n: count(all.length) }, { n: money(amount(all)) }])] });

  const findings = FINDINGS.map(([code, title, means, next]) => ({
    code, title, means, next,
    sure: items.filter((i) => i.code === code && !i.doubt).sort((a, b) => (a.amount < b.amount ? 1 : a.amount > b.amount ? -1 : a.order.created - b.order.created)),
    unsure: items.filter((i) => i.code === code && i.doubt).sort((a, b) => (a.amount < b.amount ? 1 : a.amount > b.amount ? -1 : a.order.created - b.order.created)),
  }));
  const reasons = (Object.entries(DOUBTS) as [Doubt, [string, string]][]).map(([doubt, words]) => ({ words, all: items.filter((i) => i.doubt === doubt) }))
    .filter((d) => d.all.length > 0).map(({ words, all }): Cell[] => [words[0], { n: count(all.length) }, { n: money(amount(all)) }, words[1]]);
  const doubts = findings.some((f) => f.unsure.length > 0);
  const figures = (all: number, stakes: bigint): Cell[] => (all ? [{ n: count(all) }, { n: money(stakes) }] : ['', '']);
  const first: Cell[][] = [
    ...findings.filter((f) => f.sure.length + f.unsure.length > 0).map((f): Cell[] => [`<a href="#${f.code}">${f.title}</a>`,
      ...figures(f.sure.length, sum(f.sure, (i) => i.amount)), ...(doubts ? figures(f.unsure.length, sum(f.unsure, (i) => i.amount)) : [])]),
    ...(r.unexplained.length ? [['<a href="#unexplained">Movements that no order explains</a>', ...figures(r.unexplained.length, sum(r.unexplained, (l) => l.amount)), ...(doubts ? ['', ''] : [])]] : []),
  ];
  const FIRST: Cell[] = ['Finding', { n: doubts ? 'Proved' : 'Payments' }, { n: `${h(s.currency)} at stake` }, ...(doubts ? [{ n: 'Not proved' }, { n: `${h(s.currency)} at stake` }] : [])];

  const item = (i: Item): Cell[] => [
    `${h(i.order.order)}<small>${h(i.order.transaction)}</small>${i.others.length ? `<small>also paid as ${i.others.map(h).join(', ')}</small>` : ''}`,
    { n: money(i.order.amount) }, SAID[i.order.said], { wide: story(i, money) }, { n: money(i.amount) }, { n: duration(Math.max(0, r.asOf - i.order.created)) },
  ];
  const HEAD: Cell[] = ['Order and transaction', { n: 'Ordered' }, 'Your system', 'The account', { n: 'At stake' }, { n: 'Open for' }];
  const more = (n: number): string => (n > SHOWN ? `<p class="more">${count(n - SHOWN)} more in findings.csv.</p>` : '');
  const details = findings.filter((f) => f.sure.length > 0 || f.unsure.length > 0).map((f) => `
<section id="${f.code}">
<h3>${f.title}</h3>
<p>${f.means}</p>
${f.sure.length ? `${table(HEAD, f.sure.slice(0, SHOWN).map(item))}${more(f.sure.length)}` : ''}
${f.unsure.length ? `<p>${many(f.unsure.length, f.sure.length ? 'more payment' : 'payment')} ${f.unsure.length === 1 ? 'looks' : 'look'} like this, but these files cannot prove it:</p>
${table(HEAD, f.unsure.slice(0, SHOWN).map(item))}${more(f.unsure.length)}` : ''}
<p class="next">${f.next}</p>
</section>`).join('\n');

  const movement = (l: StatementLine): Cell[] => [moment(l.time), h(l.type), `<span class="id">${h(l.transaction) || 'none'}</span>`, { n: signed(BigInt(l.sign) * l.amount) }];
  const MOVED: Cell[] = ['When', 'The provider calls it', 'Transaction', { n: h(s.currency) }];
  const largest = (all: StatementLine[]): StatementLine[] => all.toSorted((a, b) => (a.amount < b.amount ? 1 : a.amount > b.amount ? -1 : a.time - b.time)).slice(0, SHOWN);
  const unexplained = `${r.unexplained.length ? `
<section id="unexplained">
<h3>Movements that no order explains</h3>
<p>These payments are on the account, and your file has no order for them.</p>
${table(MOVED, largest(r.unexplained).map(movement))}${more(r.unexplained.length)}
<p class="next">Find out who ordered each payout. A deposit without an order may belong to a player who is waiting for it.</p>
</section>` : ''}${r.older.length ? `<p>${many(r.older.length, 'more movement')} at the very beginning may belong to orders from before your file, so we do not count ${r.older.length === 1 ? 'it' : 'them'}.</p>` : ''}`;

  // The statement itself.
  const n = account.lines.length;
  const dashboard = account.opening === undefined ? '' : [
    ...(account.opened ? [] : [`${cash(account.opening)} before ${moment(account.lines[0]!.time)}`]),
    ...(account.closed ? [] : [`${cash(account.closing!)} after ${moment(account.to)}`]),
  ].join(', and ');
  const ends = dashboard && `<p>Lines could still be missing at the ${account.opened ? 'end' : account.closed ? 'beginning' : 'beginning or the end'}. Please compare with your provider's dashboard: the balance should be ${dashboard}.</p>`;
  // Without a sign the type of a line says which way it went. If a line behind a gap went the other way, nothing may be missing there.
  const turned = (gap: Gap): string => {
    const l = r.signed ? undefined : account.lines.find((x) => x.line === gap.before);
    return l && gap.missing === -2n * BigInt(l.sign) * l.amount ? `<small>or the line of ${money(l.amount)} here went the other way than its type says</small>` : '';
  };
  const trust = account.opening === undefined
    ? '<p><b>It does not show whether it is complete.</b> The statement has no balances, so nobody would notice a missing line. That is why nothing in this report counts as proved.</p>'
    : account.gaps.length
      ? `<p><b>Not everywhere.</b> At ${many(account.gaps.length, 'place')} the balance does not follow from the line before, so lines are missing there. What happened to a payment that was ordered before ${account.gaps.length === 1 ? 'it' : 'the last of these places'} cannot be proved. A new export would settle it.</p>${
        table(['Between', 'and', { n: 'The missing lines moved' }], account.gaps.slice(0, SHOWN).map((g) => [moment(g.from), moment(g.to) + turned(g), { n: signed(g.missing) }]))}${ends}`
      : `<p><b>Yes, as far as its balances can show it.</b> Each of its ${many(n, 'line')} begins with the balance at which the line before it ended. A single missing line would have been noticed.</p>${ends}`;
  const repeated = account.repeated.length ? `<p>${many(account.repeated.length, 'line')} ${account.repeated.length === 1 ? 'stands' : 'stand'} in the file twice, word for word. We counted ${account.repeated.length === 1 ? 'it' : 'them'} once.</p>` : '';
  const moved = new Map(movements(account).map((m) => [m.kind, m]));
  const sheet = table(['The account', { n: 'Lines' }, { n: h(s.currency) }], [
    ...(account.opening === undefined ? [] : [['Balance at the start', '', { n: money(account.opening) }]]),
    ...KINDS.filter(([kind]) => moved.has(kind)).map(([kind, name]) => [name, { n: `${count(moved.get(kind)!.count)}${kind === 'missing' ? ' or more' : ''}` }, { n: signed(moved.get(kind)!.sum) }]),
  ], { foot: account.closing === undefined ? undefined : ['Balance at the end', '', { n: money(account.closing) }] });
  const corrections = r.corrections.length ? `<h3>Corrections by the provider</h3><p>${provider} changed the balance itself. Ask for the reason of each.</p>${
    table(MOVED, largest(r.corrections).map(movement))}${more(r.corrections.length)}` : '';

  // The bank.
  const amiss = r.settlements.filter((x) => AMISS.has(x.outcome));
  const unheard = r.settlements.filter((x) => x.outcome === 'unknown');
  const cameBack = r.settlements.length - unheard.length;
  const settled = r.settlements.length === 0 ? '<p>Nothing was sent to your bank in this month.</p>'
    : unheard.length > 0 ? `<p><b>Unknown.</b> ${many(r.settlements.length, 'settlement')}, ${r.settlements.length === 1 ? '' : 'together '}${cash(sum(r.settlements, (x) => x.line.amount))}, left the account for your bank${cameBack ? `, and ${count(cameBack)} of them came back` : ''}. We have no file of the bank, so we cannot say whether ${unheard.length === 1 ? (cameBack ? 'the other one' : 'it') : cameBack ? 'the others' : 'they'} arrived.</p>`
      : `<p>${amiss.length ? `${s.bank ? 'According to your bank\'s file, ' : ''}${count(amiss.length)} of ${many(r.settlements.length, 'settlement')} did not arrive as ${amiss.length === 1 ? 'it' : 'they'} should.` : `${r.settlements.length === 1 ? 'The settlement arrived as it should' : `All ${count(r.settlements.length)} settlements arrived as they should`}, or it is too early to say.`}</p>${
        table(['Left the account', { n: h(s.currency) }, 'At your bank', { n: 'Arrived' }, { n: 'Days' }], r.settlements.map((x) => [
          moment(x.line.time), { n: money(x.line.amount) }, AMISS.has(x.outcome) ? `<b>${OUTCOMES[x.outcome]}</b>` : OUTCOMES[x.outcome],
          { n: x.receipts.length ? money(x.received) : '' }, { n: x.outcome === 'returned' ? '' : count(x.days) }]))}`;
  const strays = r.strays.length ? `<p>${many(r.strays.length, 'receipt')} at the bank ${r.strays.length === 1 ? 'belongs' : 'belong'} to no settlement on this statement: ${
    r.strays.slice(0, SHOWN).map((x) => `${cash(x.amount)} on ${date(x.time)}`).join(', ')}${r.strays.length > SHOWN ? ' and others' : ''}. ${r.strays.length === 1 ? 'It' : 'Each'} may have come from somewhere else, or was sent before the statement begins.</p>` : '';

  // What it cost.
  const done = items.filter((i) => i.code === 'AGREED' && i.order.said === 'paid');
  const unsure = done.filter((i) => i.doubt).length;
  const fees = sum(r.fees, (f) => f.sum);
  const team = r.cases && s.teamHour !== undefined ? share(BigInt(r.cases.minutes) * s.teamHour, 60n) : undefined;
  const all = fees + (team ?? 0n);
  // The two parts have to add up to the whole that is printed beside them.
  const each = done.length ? share(all, BigInt(done.length)) : 0n;
  const hands = done.length ? share(team ?? 0n, BigInt(done.length)) : 0n;
  const cost = `${table(['', { n: 'Number' }, { n: h(s.currency) }], [
    ...r.fees.map((f): Cell[] => [h(f.type), { n: count(f.count) }, { n: money(f.sum) }]),
    r.cases ? [`Your team: ${many(r.cases.minutes, 'minute')} on payments that somebody had to look into`, { n: count(r.cases.count) }, { n: team === undefined ? 'unknown' : money(team) }]
      : ['Your team\'s work on payments that somebody had to look into', '', { n: 'unknown' }],
  ], { foot: [team === undefined ? 'Known so far' : 'Together', '', { n: money(all) }] })}
${done.length ? `<p>${many(done.length, 'payment')} went through as ordered.${unsure ? ` For ${count(unsure)} of them these files do not prove it.` : ''} ${done.length === 1 ? 'It' : 'Each'} cost you <b>${cash(each)}</b>${team === undefined ? ' in fees alone' : `: ${money(each - hands)} in fees and ${money(hands)} for your team`}. The fees were ${percent(fees, amount(done))} % of the money that went through, ${cash(amount(done))}.</p>` : ''}
${r.cases?.count ? `<p>For <b>${count(r.cases.answered.count)} of the ${many(r.cases.count, 'payment')}</b> that your team looked into, the statement already had the answer. ${r.cases.answered.count === 1 ? 'It' : 'They'} took ${count(r.cases.answered.minutes)} of the ${many(r.cases.minutes, 'minute')}, which is the most that anybody could have saved by having the statement at hand at once.</p>` : ''}`;
  const waits = r.waits ? `<h2>How long your system waited</h2><p>Half of ${many(r.waits.count, 'payout')} had a final answer in your system within ${duration(r.waits.half)}, and 95 of 100 within ${duration(r.waits.most)}. The longest wait was ${duration(r.waits.longest)}.</p>` : '';

  const limits = [
    'The account shows that money left it. Whether it reached the player\'s phone, only the provider can say.',
    `The statement ends on ${moment(r.asOf)}. What came back after that is not in this report.`,
    `A payment that was not on the statement ${many(s.hoursToShow, 'hour')} after it was ordered or finished was taken as not there. Payments from the last ${many(s.hoursToShow, 'hour')} of the statement are therefore not proved.`,
    'We took your orders as your system wrote them. A payment that is in neither file does not appear here.',
    ...(r.signed ? [] : ['The amounts on the statement have no signs. Which way each line went was taken from its type.']),
    ...(r.elsewhere ? [`${many(r.elsewhere, 'order')} of another provider, account or currency ${r.elsewhere === 1 ? 'was' : 'were'} left out.`] : []),
    ...(account.opening === undefined ? [] : ['Missing lines that cancel each other out may not show in the balances, such as a payout and a deposit of the same amount right after it. What this report says of their payments would then be wrong. If your provider counts its lines, compare them with the table of the account above.']),
    ...(s.bank && r.settlements.length ? ['The bank\'s file has no balances. A receipt that is missing from it looks like a settlement that never arrived. A receipt that names no settlement was matched by its amount and its day.'] : []),
    ...(r.cases ? [] : ['Nobody told us how long your team worked on these payments, so the full cost is unknown.']),
    'All times are UTC. The clocks of the two systems were taken to differ by no more than five minutes.',
  ];

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${h(s.merchant)}: payments of ${month}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<header>
<p class="brand"><i></i>VolumeRail</p>
<p>${h(s.merchant)}<br>${month}, account at ${provider}</p>
</header>
<div class="hero">${headline}</div>
<h2>Where the payments stand</h2>
${bar}
${overview}
${first.length ? `<h2>What to look at first</h2>${table(FIRST, first)}` : ''}
<h2>Is the statement complete?</h2>
${trust}${repeated}
${sheet}
${corrections}
${unproved > 0 ? `<h2>What these files cannot prove</h2>${table(['Why', { n: 'Payments' }, { n: h(s.currency) }, 'What would settle it'], reasons)}` : ''}
${details || unexplained ? '<h2>The findings one by one</h2>' : ''}
${details}
${unexplained}
<h2>Did the money reach your bank?</h2>
${settled}${strays}
<h2>What the payments cost</h2>
${cost}
${waits}
<h2>What this report cannot say</h2>
<ul>${limits.map((l) => `<li>${l}</li>`).join('')}</ul>
</main>
</body>
</html>
`;
}

const STYLE = `
:root{--ink:#101719;--muted:#535e61;--line:#dcded8;--paper:#efeee6;--lime:#cdff00}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;-webkit-print-color-adjust:exact;print-color-adjust:exact}
main{max-width:860px;margin:0 auto;padding:40px 48px 56px;background:#fff}
header{display:flex;justify-content:space-between;align-items:flex-start;gap:24px;margin-bottom:28px}
header p{margin:0;text-align:right;color:var(--muted)}
header .brand{display:flex;align-items:center;gap:9px;color:var(--ink);font-weight:700;font-size:18px;letter-spacing:-.01em}
.brand i{width:20px;height:9px;border-radius:5px;background:var(--lime);box-shadow:inset 0 0 0 1.5px var(--ink)}
.hero{background:var(--ink);color:#fff;border-radius:14px;padding:30px 34px 28px}
.hero h1{margin:0;font-size:33px;line-height:1.15;letter-spacing:-.02em;font-weight:650;text-wrap:balance}
.hero p{margin:12px 0 0;color:#c9d0d2;max-width:62ch}
.hero .lead{font-size:19px;color:#fff}
.hero .lead b{color:var(--lime);font-weight:650}
h2{margin:44px 0 12px;font-size:21px;line-height:1.25;letter-spacing:-.01em}
h3{margin:30px 0 6px;font-size:16.5px;line-height:1.3}
h2+section h3{margin-top:14px}
p{margin:8px 0;max-width:72ch}
a{color:inherit;text-decoration-color:#9aa4a7;text-underline-offset:3px}
.bar{display:flex;gap:2px;height:8px;margin:16px 0 14px}
.bar span{border-radius:2px;min-width:3px}
.bar span:first-child{border-radius:4px 2px 2px 4px}
.bar span:last-child{border-radius:2px 4px 4px 2px}
.bar span:only-child{border-radius:4px}
.scroll{overflow-x:auto;margin:12px 0}
table{border-collapse:collapse;width:100%;font-size:14px}
th,td{padding:7px 14px 7px 0;text-align:left;vertical-align:top;border-bottom:1px solid var(--line)}
th{font-weight:500;color:var(--muted);font-size:12.5px;vertical-align:bottom}
th:last-child,td:last-child{padding-right:0}
.n{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
tfoot td{font-weight:650;border-bottom:0;border-top:1.5px solid var(--ink)}
tbody tr:last-child td{border-bottom:0}
td i{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:9px}
small{display:block;color:var(--muted);font-size:12px;overflow-wrap:anywhere}
.id{overflow-wrap:anywhere}
.wide{min-width:180px}
.more{color:var(--muted);font-size:13.5px}
.next{border-left:3px solid var(--lime);padding-left:12px}
ul{margin:8px 0;padding-left:20px;max-width:72ch}
li{margin:5px 0}
@media (max-width:640px){main{padding:24px 18px 40px}.hero{padding:22px 20px}.hero h1{font-size:26px}th.n{white-space:normal}th,td{padding-right:10px}td:first-child{min-width:132px}}
@media print{@page{size:A4;margin:14mm}body{background:#fff;font-size:12.5px}main{max-width:none;padding:0}table{font-size:11.5px}.scroll{overflow:visible}
h2,h3,h3+p{break-after:avoid}.next{break-before:avoid}p,tr,.hero{break-inside:avoid}tfoot{display:table-row-group;break-before:avoid}}
`;

/** The column of the list that is left empty for the merchant's team. */
export const NOTES = 'what_you_found_out';

/** Every finding on a line of its own, for the people who look into it. */
export function renderList(r: Report): string {
  const { decimals } = r.settings;
  const money = (n: bigint): string => plain(n, decimals);
  const title = new Map(FINDINGS.map(([code, name]) => [code as Code, name]));
  const at = (lines: StatementLine[]): string => lines.map((l) => l.line).join(' ');
  const proved = (i: Item): string => (i.doubt ? `no: ${DOUBTS[i.doubt][0].replace(/^./, (c) => c.toLowerCase())}` : 'yes');
  return writeCsv([
    ['finding', 'proved', 'order_id', 'transaction_id', 'kind', 'your_system', 'ordered', 'on_the_account', 'at_stake', 'time_utc', 'lines_of_the_statement', 'other_payments', NOTES],
    ...FINDINGS.flatMap(([code]) => r.items.filter((i) => i.code === code).sort((a, b) => Number(!!a.doubt) - Number(!!b.doubt) || a.order.created - b.order.created).map((i) => [
      title.get(code)!, proved(i), i.order.order, i.order.transaction, i.order.kind, i.order.said, money(i.order.amount), money(i.net), money(i.amount),
      iso(i.order.created), at(i.lines), i.others.join(' '), ''])),
    ...r.items.filter((i) => i.code === 'AGREED' && i.doubt).map((i) => [
      'Looks right, but these files cannot prove it', proved(i), i.order.order, i.order.transaction, i.order.kind, i.order.said, money(i.order.amount), money(i.net), '',
      iso(i.order.created), at(i.lines), '', '']),
    ...r.unexplained.map((l) => ['A movement that no order explains', 'yes', '', l.transaction, l.kind, '', '', money(l.amount), money(l.amount), iso(l.time), String(l.line), '', '']),
    ...r.corrections.map((l) => ['A correction by the provider', 'yes', '', l.transaction, l.type, '', '', money(BigInt(l.sign) * l.amount), money(l.amount), iso(l.time), String(l.line), '', '']),
    ...r.settlements.filter((x) => AMISS.has(x.outcome)).map((x) => [
      `A settlement: ${OUTCOMES[x.outcome]}`, x.outcome === 'missing' || x.outcome === 'differs' ? 'no: a receipt could be missing from the bank\'s file' : 'yes', '', x.line.transaction, 'settlement', '',
      money(x.line.amount), money(x.received), money(x.outcome === 'returned' ? 0n : x.line.amount - x.received), iso(x.line.time), String(x.line.line), '', '']),
  ]);
}
