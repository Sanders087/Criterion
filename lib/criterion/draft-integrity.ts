import type { Contract, Section } from './domain.ts';

const months = 'января февраля марта апреля мая июня июля августа сентября октября ноября декабря'.split(' ');
const dates = /(?<!\d)(?:(\d{1,2})\.(\d{1,2})\.(\d{4})|(\d{4})-(\d{2})-(\d{2})|[«"]?(\d{1,2})[»"]?\s+([а-я]+)\s+(\d{4}))(?!\d)(?:\s+г(?:ода|\.)?(?![а-я]))?/gi;
function numericDates(text: string) {
  return text.replace(dates, (original, d, m, y, isoY, isoM, isoD, day, month, year) => {
    const dd = Number(d || isoD || day), mm = Number(m || isoM || months.indexOf(month?.toLowerCase()) + 1);
    const yyyy = Number(y || isoY || year);
    const date = new Date(Date.UTC(yyyy, mm - 1, dd));
    if (date.getUTCDate() !== dd || date.getUTCMonth() !== mm - 1 || date.getUTCFullYear() !== yyyy) return original;
    return String(dd).padStart(2, '0') + '.' + String(mm).padStart(2, '0') + '.' + yyyy;
  });
}

// Never paste arbitrary interview text into the contract. Only a single, complete,
// unambiguous performance interval can be supplied without further interpretation.
const periodLabels = { services: 'оказания услуг', work: 'выполнения работ', lease: 'аренды' };
const range = /^(?:(?:срок|период)\s+(оказания услуг|выполнения работ|аренды)\s*[:—–-]?\s*)?(?:с\s+)?(\d{2}\.\d{2}\.\d{4})\s*(?:по|до|[-–—])\s*(\d{2}\.\d{2}\.\d{4})(\s+включительно)?[.]?$/i;
function performancePeriod(doc: Contract) {
  const { kind } = doc;
  if (kind !== 'services' && kind !== 'lease' && kind !== 'work') return;
  const label = periodLabels[kind];
  const match = numericDates(doc.facts.term || '').trim().match(range);
  if (!match || (match[1] && match[1].toLowerCase() !== label)) return;
  const [, , start, end, inclusive] = match;
  const iso = (value: string) => value.split('.').reverse().join('-');
  const valid = (value: string) => {
    const time = Date.parse(iso(value));
    return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === iso(value);
  };
  if (!valid(start) || !valid(end) || iso(start) > iso(end)) return;
  // «до» and «по» may have different meanings. Preserve the agreed wording.
  const link = /до/i.test(match[0]) ? 'до' : 'по';
  const source = [doc.context, ...doc.messages.filter(m => m.role === 'user').map(m => m.text)];
  const labelled = !!match[1] || source.some(value => numericDates(value).split('\n').some(line =>
    line.toLowerCase().includes(label) && line.includes(start) && line.includes(end)));
  return { label, labelled, start, end, link, inclusive, text: 'Срок ' + label + ' — с ' + start + ' ' + link + ' ' + end + (inclusive || '') + '.' };
}

function addMissingPeriod(doc: Contract, sections: Section[]) {
  const period = performancePeriod(doc);
  if (!period) return;
  const target = sections.find(s => s.id === 'term') ?? sections.find(s => s.id === 'subject');
  if (!target) return;
  const scope = sections.filter(s => !['parties', 'details', 'payment', 'price'].includes(s.id));
  const content = scope.map(s => numericDates(s.content)).join('\n');
  const { start, end, label, text } = period;
  const explicit = new RegExp('(?:срок|период) ' + label, 'i');
  let present = false;
  for (const line of content.split('\n')) {
    const unrelated = /срок действия договора|договор действует|оплат[ыае]|при[её]мк[аи]/i.test(line);
    const intervals = line.matchAll(/(\d{2}\.\d{2}\.\d{4})\s*(по|до|[-–—])\s*(\d{2}\.\d{2}\.\d{4})(\s+включительно)?/gi);
    const performance = explicit.test(line);
    let paired = false;
    for (const [, from, link, to, inclusive] of intervals) {
      paired = true;
      const matches = from === start && to === end && (link.toLowerCase() === 'до') === (period.link === 'до')
        && (!period.inclusive || !!inclusive);
      if (performance && !matches) return 'conflict';
      if (matches && (performance || !unrelated || !period.labelled)) present = true;
    }
    if (performance && !paired && /\d{2}\.\d{2}\.\d{4}/.test(line)) {
      if (!line.includes(start) || !line.includes(end) || line.indexOf(start) > line.indexOf(end)) return 'conflict';
      present = true;
    }
  }
  if (present) return;
  const numbers = [...target.content.matchAll(/^\s*(\d+)\.(\d+)\.\s+/gm)];
  const last = numbers.at(-1);
  const number = last ? last[1] + '.' + (Number(last[2]) + 1) + '. ' : '';
  target.content = target.content.trimEnd() + '\n' + number + text;
}

const contactLine = /^\s*(контактный телефон|телефон|тел\.?|e-?mail|электронная почта|эл\. почта)\s*[:—–-]\s*(.+?)\s*$/i;
function contactKey(label: string, value: string) {
  const clean = value.trim().replace(/[.;,]$/, '').trim();
  const phone = /тел/i.test(label);
  if (/^<(?:…|\.{3})>$/.test(clean)) return phone ? 'tel:' : 'mail:';
  if (!phone) return /^[^\s@,;<>]+@[^\s@,;<>]+$/.test(clean) ? 'mail:' + clean.toLowerCase() : '';
  if (!/^\+?[\d ()-]+$/.test(clean)) return '';
  const digits = clean.replace(/\D/g, '');
  return digits.length >= 7 && digits.length <= 15 ? 'tel:' + digits.replace(/^8(?=\d{10}$)/, '7') : '';
}

// The restored details token is the party boundary. Only remove matching, standalone
// template rows directly after it. Never deduplicate across parties or signatures.
function removeRepeatedContacts(content: string, details: string) {
  const keys = new Set<string>();
  // A single restored token may contain one paragraph with every field.
  // Never split the original text, only a temporary list used for comparison.
  for (const field of details.split(/[\n;]|[.,]\s+(?=[а-яa-z])/i)) {
    const match = field.match(contactLine);
    if (!match) continue;
    const key = contactKey(match[1], match[2]);
    if (key && !key.endsWith(':')) keys.add(key);
  }
  if (!keys.size) return content;
  const rows = content.split('\n');
  if (!/^[\s.;,]*$/.test(rows[0])) return content;
  let i = 1;
  const kept = [rows[0]];
  for (; i < rows.length; i++) {
    if (!rows[i].trim()) { kept.push(rows[i]); continue; }
    const match = rows[i].match(contactLine);
    if (!match) break;
    const key = contactKey(match[1], match[2]);
    if (keys.has(key) || (key.endsWith(':') && [...keys].some(k => k.startsWith(key)))) continue;
    kept.push(rows[i]);
  }
  return kept.concat(rows.slice(i)).join('\n');
}

// Only called on newly parsed, role-validated sections. Never modify the saved source.
export function reconcileFirstDraft(doc: Contract, sections: Section[]) {
  const details = sections.find(s => s.id === 'details');
  if (details) {
    // Locate both protected blocks before editing any text between them. The
    // second party can have the same phone number, even as their only detail.
    const blocks = [doc.facts.detailsB, doc.facts.detailsA].filter(value => value?.trim());
    let offset = 0;
    const anchors = blocks.map(block => {
      const start = details.content.indexOf(block, offset);
      offset = start + block.length;
      return { block, start, end: offset };
    });
    if (anchors.every(a => a.start >= 0)) {
      for (let i = anchors.length - 1; i >= 0; i--) {
        const { block, end } = anchors[i];
        const tail = anchors[i + 1]?.start ?? details.content.length;
        const gap = details.content.slice(end, tail);
        details.content = details.content.slice(0, end) + removeRepeatedContacts(gap, block) + details.content.slice(tail);
      }
    }
  }
  return addMissingPeriod(doc, sections);
}
