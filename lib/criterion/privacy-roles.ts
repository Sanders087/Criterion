import { fields, KINDS } from './domain.ts';
import { CRITERION_TEMPLATE } from './templates.ts';
import { PrivacyError } from './privacy.ts';

export const ROLE_INSTRUCTION =
  'Если в facts есть защищённые данные, сохраняй связь со стороной. ' +
  'В ответе интервью не меняй местами значения facts. Необязательные сведения можно опустить. ' +
  'В разделе с id parties вставь обозначения из facts.partyA, затем facts.partyB по одному разу, если они заданы. ' +
  'В разделе с id details вставь реквизиты второй стороны facts.detailsB, затем первой facts.detailsA по одному разу, ' +
  'каждые под соответствующей стороной. Не помещай реквизиты в другие разделы. Не выдумывай отсутствующие значения.';

const slots = ['partyA', 'partyB', 'detailsA', 'detailsB'] as const;
type Slot = typeof slots[number];
const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
function invalid(): never { throw new PrivacyError('PII_ROLE_MISMATCH', 'pii_restoration'); }

// Work only with the already protected data role. The same two references
// must still pass checkRoleReferences in both responses, including the audit.
export function bindPersonalSigners(request: unknown): unknown {
  const data = record(request), facts = record(data?.facts);
  if (!data || data.requestedChange || !Array.isArray(data.expectedSections) || !Array.isArray(data.messages)) return request;
  const a = facts?.partyA, b = facts?.partyB;
  if (typeof a !== 'string' || typeof b !== 'string' ||
      !/^\[\[CRITERION_PII_[a-f0-9]{32}_PARTYA_\d+\]\]$/.test(a) ||
      !/^\[\[CRITERION_PII_[a-f0-9]{32}_PARTYB_\d+\]\]$/.test(b)) return request;

  const last = record(data.messages.findLast(m => record(m)?.role === 'user'))?.text;
  if (typeof last !== 'string' ||
      !/(?:^|[.!?\n])\s*(?:подписывать будем лично|подписываем лично|обе стороны действуют от своего имени)\s*(?:[.!]|$)/iu.test(last) ||
      /доверенност|представител|в лице/iu.test(last)) return request;

  const preamble = CRITERION_TEMPLATE.find(s => s.id === 'parties');
  const details = CRITERION_TEMPLATE.find(s => s.id === 'details');
  const da = facts?.detailsA, db = facts?.detailsB;
  const kind = KINDS.find(k => k.id === data.kind && k.id !== 'other');
  const sections = data.expectedSections.map(raw => {
    const section = record(raw);
    if (kind && details && section?.id === details.id && section.content === details.content &&
        typeof da === 'string' && typeof db === 'string' &&
        /^\[\[CRITERION_PII_[a-f0-9]{32}_DETAILSA_\d+\]\]$/.test(da) &&
        /^\[\[CRITERION_PII_[a-f0-9]{32}_DETAILSB_\d+\]\]$/.test(db)) {
      const [roleA,roleB] = fields(kind.id);
      const signature = '\nПодпись: ____________________';
      return { ...section, content: roleB.label + ': ' + b + '\n' + db + signature + '\n\n' +
        roleA.label + ': ' + a + '\n' + da + signature };
    }
    if (!preamble || section?.id !== preamble.id || section.content !== preamble.content) return raw;
    const parts = preamble.content.split('<…>, в лице <…>, действующего на основании <…>');
    if (parts.length !== 3) return raw;
    return { ...section, content: parts[0] + a + parts[1] + b + parts[2] };
  });
  return { ...data, expectedSections: sections };
}

// Check the model's original references before releasing any restored data.
// Only known fields and canonical section IDs have a server-defined layout.
export function checkRoleReferences(request: unknown, answer: unknown) {
  const data = record(request), response = record(answer);
  const source = record(data?.facts), returned = record(response?.facts);
  if (!source || !response) return;
  const known = new Map<Slot, string>();
  for (const key of slots) {
    const token = source[key];
    if (typeof token !== 'string' || !token.trim()) continue;
    if (!/^\[\[CRITERION_PII_[a-f0-9]{32}_[A-Z0-9_]+_\d+\]\]$/.test(token)) invalid();
    known.set(key,token);
    if (returned) {
      for (const [field, value] of Object.entries(returned)) {
        if (typeof value === 'string' && value.includes(token) && (key !== field || value !== token)) invalid();
      }
    }
  }
  if (!known.size || !Array.isArray(data?.expectedSections) || !Array.isArray(response.sections)) return;
  const hasDetails = data.expectedSections.some(s => record(s)?.id === 'details');
  for (const raw of response.sections) {
    const section = record(raw);
    if (!section || typeof section.content !== 'string') continue; // validated by the document schema
    const content = section.content;
    function position(key: Slot, required: boolean) {
      const token = known.get(key);
      if (!token) return -1;
      const at = content.indexOf(token);
      if ((required && at < 0) || at !== content.lastIndexOf(token)) invalid();
      return at;
    }
    if (section.id === 'parties') {
      const a = position('partyA', true), b = position('partyB', true);
      if (a >= 0 && b >= 0 && a >= b) invalid();
    }
    if (!hasDetails) continue;
    const inDetails = section.id === 'details';
    const a = position('detailsA', inDetails), b = position('detailsB', inDetails);
    if (!inDetails && (a >= 0 || b >= 0)) invalid();
    if (!inDetails) continue;
    const partyA = position('partyA', false), partyB = position('partyB', false);
    const used = [partyB, b, partyA, a].filter(index => index >= 0);
    if (used.some((index,i) => i > 0 && index <= used[i-1])) invalid();
  }
}
