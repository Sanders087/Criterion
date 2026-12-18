import { diagnostic } from '../diagnostics.mjs';
import { technicalCause, AppError } from './app-error.ts';
import { draftingRules } from './ai-prompts.ts';
import { fields, KINDS } from './domain.ts';
import { CRITERION_TEMPLATE, resolveTemplateTitles } from './templates.ts';
import { followsPersonalLabel, isNumericDetection, protectedNumberPurpose, requestsPersonalNumber } from './privacy-terms.ts';
/**
 * Request-scoped, reversible pseudonymization. Only the trusted detector sees
 * source text. The vault is kept in this closure, never sent to the LLM.
 * Detector recall is a separate concern: this is not an anonymization guarantee.
 */
export type PiiSpan = {
  textIndex: number;
  start: number;
  end: number;
  entityType: string;
  propagate?: true;
};
export type Detection = {
  profile: 'ru-contract-v2';
  offsetUnit: 'utf16';
  spans: PiiSpan[];
};
export type Turn = { textIndex: number; role: 'user' | 'assistant' };
export type PiiDetector = (texts: readonly string[], turns?: readonly Turn[]) => Promise<Detection>;
export const PII_PREFIX = '[[CRITERION_PII_';
export const PII_INSTRUCTION =
  'Значения [[CRITERION_PII_...]] — защищённые обозначения. Копируй их целиком ' +
  'без изменения, склонения или расшифровки. Не придумывай скрытые сведения. ' +
  'Не определяй правовой статус стороны по обозначению PARTY. ' +
  'Метки TERM_ обозначают условия сделки или номера объектов. Сохраняй их назначение и единицы измерения. ' +
  'Не переноси их в данные сторон и реквизиты, не вычисляй по ним суммы. ' +
  'Ответ — JSON; имена свойств схемы сохраняй.';

const LIMITS = { strings: 4000, chars: 500_000, depth: 40, spans: 20_000 };
const WHOLE_FIELDS = new Set(['partyA', 'partyB', 'detailsA', 'detailsB']);
const FACT_KEYS = new Set(['partyA', 'partyB', 'subject', 'price', 'payment', 'term',
  'acceptance', 'liability', 'termination', 'city', 'date', 'detailsA', 'detailsB']);
// These are protocol identifiers owned by the application, not natural language.
// Running NER over camelCase keys can rename the JSON schema itself.
const SCHEMA_KEYS = new Set(['instruction', 'data', 'kind', 'allowedFields', 'facts',
  'messages', 'context', 'legalPackage', 'expectedSections', 'previousDocument',
  'requestedChange', 'materialInstructions', 'originalTemplate', 'candidateDraft',
  'sections', 'issues', 'id', 'title', 'content', 'text', 'role', 'at', 'key', 'label',
  'placeholder', 'group', 'severity', 'detail', 'sectionId', 'source', 'reply', 'ready',
  ...FACT_KEYS]);
const SECTION_IDS = new Set(['parties','subject','dutiesA','dutiesB','payment','price','liability','other','details']);
// Snapshot exact, public strings. Matching an id, a prefix or the name of a
// field alone never exempts a custom template, a reply or a document.
const templateText = new Set(CRITERION_TEMPLATE.map(section => section.content));
const templateTitles = new Set(KINDS.flatMap(({ id }) =>
  resolveTemplateTitles(CRITERION_TEMPLATE, id).map(section => section.title)));
const fieldHelp = new Set(KINDS.flatMap(({ id }) =>
  fields(id).flatMap(field => [field.label, field.placeholder])));

function isBuiltInText(text: string, path: string[]) {
  if (path[0] !== 'data') return false;
  if (path.length === 2 && path[1] === 'materialInstructions') return text === draftingRules;
  if (path.length !== 4) return false;
  const [, container, , key] = path;
  if (container === 'allowedFields') return (key === 'placeholder' || key === 'label') && fieldHelp.has(text);
  if (container !== 'expectedSections' && container !== 'originalTemplate') return false;
  return (key === 'content' && templateText.has(text)) || (key === 'title' && templateTitles.has(text));
}
function isProtocolValue(text: string, path: string[]) {
  const key = path.at(-1);
  // Protect unknown keys and custom titles normally. Only exact, built-in
  // section identifiers are part of the application protocol.
  const section = ['sections','expectedSections','originalTemplate'].includes(path.at(-3) ?? '');
  return (section && key === 'id' && SECTION_IDS.has(text)) ||
    (section && key === 'title' && text === 'ПРЕАМБУЛА') ||
    (key === 'kind' && ['services', 'sale', 'lease', 'work', 'nda', 'other'].includes(text)) ||
    (key === 'role' && ['user', 'assistant'].includes(text)) ||
    (key === 'severity' && ['high', 'medium', 'info'].includes(text)) ||
    (key === 'key' && path.at(-3) === 'allowedFields' && FACT_KEYS.has(text));
}
const hasReservedMarker = (text: string) =>
  text.replace(/[\s_\-\u200B-\u200D\uFEFF]/g, '').toUpperCase().includes('CRITERIONPII');
const own = (obj: object, key: string) => Object.prototype.hasOwnProperty.call(obj, key);

export class PrivacyError extends AppError {
  constructor(code = 'PII_ANONYMIZATION_FAILED', stage = 'anonymization', cause?: unknown, upstreamStatus?: number) {
    super({ code, status: 500, publicMessage: 'Обработка ПДн не завершена. Операция остановлена; результат не сохранён.',
      service: 'privacy', stage, retryable: false, cause, upstreamStatus });
    this.name = 'PrivacyError';
  }
}

function validText(text: string) {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = text.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) throw new PrivacyError();
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      throw new PrivacyError();
    }
  }
}

// Visit values AND keys. Even user-controlled section ids/titles may contain PII.
// Undefined object properties follow JSON.stringify's omission semantics.
function mapStrings(
  value: unknown,
  visit: (text: string, path: string[], isKey: boolean, owner?: Record<string, unknown>) => string,
  path: string[] = [],
  ancestors = new Set<object>(),
  depth = 0,
  owner?: Record<string, unknown>,
): unknown {
  if (depth > LIMITS.depth) throw new PrivacyError('PII_INPUT_LIMIT', 'input_validation');
  if (typeof value === 'string') return visit(value, path, false, owner);
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (!value || typeof value !== 'object' || ancestors.has(value)) throw new PrivacyError();
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item, i) => mapStrings(item, visit, [...path, String(i)], ancestors, depth + 1));
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw new PrivacyError();
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      const newKey = visit(key, [...path, key], true);
      if (own(result, newKey)) throw new PrivacyError();
      Object.defineProperty(result, newKey, {
        value: mapStrings(item, visit, [...path, key], ancestors, depth + 1, value as Record<string, unknown>),
        writable: true, enumerable: true, configurable: true,
      });
    }
    return result;
  } finally {
    ancestors.delete(value);
  }
}

function isBoundary(text: string, offset: number) {
  const prev = text.charCodeAt(offset - 1);
  const next = text.charCodeAt(offset);
  return !(prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff);
}

export async function protectRequest(
  input: { instruction: string; data: unknown },
  detect: PiiDetector,
): Promise<{ payload: { instruction: string; data: unknown }; restore: (value: unknown) => unknown }> {
  const texts: string[] = [];
  const turns: Turn[] = [];
  const protocolStrings = new Set<number>();
  const termEligible = new Set<number>();
  const knownValues = new Set<string>();
  const factSlots = new Map<number, string>();
  let chars = 0;
  let profile: string | undefined;
  let entities: number | undefined;
  let flow = 'other';
  function measure(stage: string) {
    const start = performance.now();
    function fields() {
      return { stage, flow, durationMs: Math.round(performance.now() - start), detectorProfile: profile,
        entityCount: entities, sizeBucket: chars <= 1024 ? '0-1Ki' : chars <= 16384 ? '1-16Ki' : chars <= 131072 ? '16-128Ki' : '128Ki+' };
    }
    return {
      done: () => diagnostic('pii.stage_completed', fields()),
      fail(cause: unknown, fallback: string, keepDetectorStage = false): never {
        const error = cause instanceof PrivacyError && (cause.stage === stage || keepDetectorStage)
          ? cause : new PrivacyError(fallback, stage, cause);
        diagnostic('pii.stage_failed', { ...fields(), stage: error.stage, errorCode: error.code,
          causeCode: technicalCause(error), upstreamStatus: error.upstreamStatus }, 'error');
        throw error;
      },
    };
  }
  const validation = measure('input_validation');
  try {
    mapStrings(input, (text, path, isKey, owner) => {
      validText(text);
      // Only fixed application field names identify a pass. Never use text,
      // role labels, document keys or user identifiers as metric dimensions.
      if (isKey && path.length === 2 && path[0] === 'data') {
        if (text === 'candidateDraft') flow = 'audit';
        else if (text === 'requestedChange' && flow !== 'audit') flow = 'revision';
        else if (text === 'expectedSections' && flow === 'other') flow = 'draft';
        else if (text === 'allowedFields') flow = 'interview';
        else if (text === 'sections') flow = 'review';
      }
      if (hasReservedMarker(text)) throw new PrivacyError('PII_RESERVED_MARKER', 'input_validation');
      chars += text.length;
      if (chars > LIMITS.chars || texts.length >= LIMITS.strings) throw new PrivacyError('PII_INPUT_LIMIT', 'input_validation');
      if (isKey ? SCHEMA_KEYS.has(text) : isProtocolValue(text, path) || isBuiltInText(text, path)) {
        protocolStrings.add(texts.length);
      }
      // Keep user-edited identity sections conservative, even if they already
      // contain product numbers. Copying an existing section must stay valid.
      if (!isKey && path[0] === 'data' && owner?.id !== 'details' && owner?.id !== 'parties') {
        termEligible.add(texts.length);
      }
      if (!isKey && path.length === 4 && path[0] === 'data' && path[1] === 'messages' && path[3] === 'text') {
        const messages = (input.data as { messages?: { role: unknown }[] }).messages;
        const role = messages?.[Number(path[2])]?.role;
        if (role !== 'user' && role !== 'assistant') throw new PrivacyError();
        const previous = turns.at(-1);
        if (role === 'assistant' || (previous?.role === 'assistant' && requestsPersonalNumber(texts[previous.textIndex]))) {
          termEligible.delete(texts.length);
        }
        turns.push(Object.freeze({ textIndex: texts.length, role }));
      }
      texts.push(text);
      if (!isKey && path.at(-2) === 'facts' && WHOLE_FIELDS.has(path.at(-1)!) && text.trim()) {
        knownValues.add(text);
        factSlots.set(texts.length - 1, path.at(-1)!);
      }
      return text;
    });
    validation.done();
  } catch (cause) { validation.fail(cause, 'PII_ANONYMIZATION_FAILED'); }

  let detection!: Detection;
  const request = measure('detector_request');
  try {
    // A detector cannot change the texts which we later redact.
    // Keep indexes stable for turn references and offsets. Do not spend the
    // NER budget on fixed JSON keys, instructions and application templates.
    detection = await detect(Object.freeze(texts.map((text, i) => protocolStrings.has(i) ? '' : text)), Object.freeze(turns));
    request.done();
  } catch (cause) {
    request.fail(cause, 'PII_HTTP_ERROR', true);
  }
  const perText: PiiSpan[][] = texts.map(() => []);
  const response = measure('detector_response_validation');
  try {
    if (typeof detection?.profile === 'string' && detection.profile !== 'ru-contract-v2')
      throw new PrivacyError('PII_PROFILE_MISMATCH', 'detector_response_validation');
    if (!detection || detection.profile !== 'ru-contract-v2' ||
        detection.offsetUnit !== 'utf16' || !Array.isArray(detection.spans) ||
        detection.spans.length > LIMITS.spans) throw new PrivacyError('PII_RESPONSE_INVALID', 'detector_response_validation');

    for (const span of detection.spans) {
      if (!span || !Number.isInteger(span.textIndex) || span.textIndex < 0 ||
          span.textIndex >= texts.length || protocolStrings.has(span.textIndex) || !Number.isInteger(span.start) ||
          !Number.isInteger(span.end) || span.start < 0 || span.end <= span.start ||
          span.end > texts[span.textIndex].length || typeof span.entityType !== 'string' ||
          !/^[A-Z][A-Z0-9_]{0,31}$/.test(span.entityType) || span.entityType.startsWith('TERM_') ||
          (span.propagate !== undefined && span.propagate !== true) ||
          !isBoundary(texts[span.textIndex], span.start) ||
          !isBoundary(texts[span.textIndex], span.end)) throw new PrivacyError('PII_SPAN_INVALID', 'detector_response_validation');
      perText[span.textIndex].push({ ...span });
      if (span.entityType === 'CONTEXT' || span.propagate === true) {
        // Candidate drafts, revisions and materials can repeat a short answer
        // without the original prompt. Do not retain context between calls.
        const value = texts[span.textIndex].slice(span.start, span.end);
        if (value.length >= 3) knownValues.add(value);
        if (knownValues.size > 256) throw new PrivacyError('PII_INPUT_LIMIT', 'detector_response_validation');
      }
    }
    profile = detection.profile;
    entities = detection.spans.length;
    response.done();
  } catch (cause) { response.fail(cause, 'PII_RESPONSE_INVALID'); }

  const mask = measure('anonymization');
  const originals = new Map<string, string>();
  let payload!: { instruction: string; data: unknown };
  try {
    // Known party/requisite fields are protected regardless of NER confidence,
    // including their exact repetitions in messages, sources and templates.
    let extraSpans = 0;
    texts.forEach((text, textIndex) => {
      if (protocolStrings.has(textIndex)) return;
      for (const value of knownValues) {
        let start = text.indexOf(value);
        while (start !== -1) {
          perText[textIndex].push({ textIndex, start, end: start + value.length, entityType: 'KNOWN' });
          if (++extraSpans > LIMITS.spans) throw new PrivacyError();
          start = text.indexOf(value, start + value.length);
        }
      }
    });

    const scope = crypto.randomUUID().replaceAll('-', '');
    const tokensByValue = new Map<string, string>();
    let candidateCount = 0, replacementCount = 0;
    const sanitized = texts.map((text, textIndex) => {
      if (protocolStrings.has(textIndex)) return text;
      // Union overlapping spans; selecting one would leave part of a detected PII.
      const sorted = perText[textIndex].sort((a, b) => a.start - b.start || b.end - a.end);
      candidateCount += sorted.length;
      const merged: (PiiSpan & { numeric: boolean })[] = [];
      for (const span of sorted) {
        const last = merged.at(-1);
        if (last && span.start < last.end) {
          // Propagating a known answer back onto its exact source must not
          // erase the detector type. A wider overlap still uses the union.
          if (span.entityType === 'KNOWN' && span.start === last.start && span.end === last.end) continue;
          // Two rules may cover the exact same number (e.g. phone and SNILS).
          // A wider overlap always keeps the conservative, generic label.
          last.numeric &&= span.start === last.start && span.end === last.end && isNumericDetection(span.entityType);
          last.end = Math.max(last.end, span.end);
          if (last.entityType !== span.entityType) last.entityType = 'VALUE';
        } else {
          merged.push({ ...span, numeric: isNumericDetection(span.entityType) });
        }
      }
      let result = '', from = 0;
      replacementCount += merged.length;
      for (const span of merged) {
        const original = text.slice(span.start, span.end);
        // Distinct positions can have equal names or shared addresses.
        // Never let one role's token stand in for the other role.
        const slot = factSlots.get(textIndex);
        const purpose = !slot && span.numeric && termEligible.has(textIndex)
          ? protectedNumberPurpose(text, span.start, span.end) : undefined;
        // A SKU can coincide with a real tax ID in the very same request.
        // Scope reuse by purpose, leaving ordinary private references shared.
        const key = JSON.stringify([purpose, original]);
        let token = slot ? undefined : tokensByValue.get(key);
        if (!token) {
          const type = slot ? slot.toUpperCase() : purpose ?? span.entityType;
          token = PII_PREFIX + scope + '_' + type + '_' + (originals.size + 1) + ']]';
          originals.set(token, original);
          if (!tokensByValue.has(key)) tokensByValue.set(key, token);
        }
        result += text.slice(from, span.start) + token;
        from = span.end;
      }
      return result + text.slice(from);
    });

    let index = 0;
    payload = mapStrings(input, () => sanitized[index++]) as { instruction: string; data: unknown };
    mask.done();
    diagnostic('pii.mask_summary', { flow, detectorProfile: profile, textCount: texts.length, entityCount: entities,
      expandedCount: extraSpans, candidateCount, replacementCount, protectedCount: originals.size });
  } catch (cause) { mask.fail(cause, 'PII_ANONYMIZATION_FAILED'); }

  // Do not expose the map or make a global cross-user registry.
  const restore = (value: unknown) => {
    const restoration = measure('pii_restoration');
    try {
      let restoredChars = 0;
      const restored = mapStrings(value, (text) => {
        validText(text);
        const pattern = /\[\[CRITERION_PII_[A-Za-z0-9_]+\]\]/g;
        const withoutTokens = text.replace(pattern, (token) => {
          if (!originals.has(token)) throw new PrivacyError();
          return '';
        });
        if (hasReservedMarker(withoutTokens)) throw new PrivacyError();
        // One pass only: restored source text is never interpreted as a new token.
        restoredChars += withoutTokens.length;
        if (restoredChars > LIMITS.chars * 4) throw new PrivacyError();
        return text.replace(pattern, (token, offset: number) => {
          const original = originals.get(token)!;
          // Both tokens may be valid individually yet swapped. Enforce an
          // explicit destination label, without guessing at unlabelled prose.
          const term = /^\[\[CRITERION_PII_[a-f0-9]{32}_(TERM_[A-Z_]+)_\d+\]\]$/.exec(token)?.[1];
          if (term) {
            const destination = protectedNumberPurpose(text, offset, offset + token.length, original);
            if (followsPersonalLabel(text, offset) || (destination && destination !== term)) throw new PrivacyError();
          }
          restoredChars += original.length;
          if (restoredChars > LIMITS.chars * 4) throw new PrivacyError();
          return original;
        });
      });
      restoration.done();
      return restored;
    } catch (cause) { return restoration.fail(cause, 'PII_RESTORE_FAILED'); }
  };
  return { payload, restore };
}
