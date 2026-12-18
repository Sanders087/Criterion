"""Local-only Russian detection. No LLM, outbound requests or request logging."""
from __future__ import annotations

from array import array
from time import monotonic
import unicodedata

import regex
from natasha import Doc, NewsEmbedding, NewsNERTagger, Segmenter
from presidio_analyzer import EntityRecognizer, RecognizerResult

from .integrity import verified_weights

PROFILE = "ru-contract-v2"
MAX_TEXTS = 4000
MAX_CHARS = 500_000
MAX_SPANS = 20_000
DETECTION_SECONDS = 7  # The HTTP client stops waiting after eight seconds.


class NatashaRussianRecognizer(EntityRecognizer):
    """Presidio recognizer backed by Natasha's bundled Russian NER model."""

    def __init__(self):
        super().__init__(
            supported_entities=["PERSON", "LOCATION", "ORGANIZATION"],
            supported_language="ru",
            name="CriterionNatashaRecognizer",
        )

    def load(self):
        embedding_path, ner_path = verified_weights()
        self.segmenter = Segmenter()
        self.tagger = NewsNERTagger(NewsEmbedding(path=embedding_path), path=ner_path)

    def analyze(self, text, entities, nlp_artifacts=None):
        doc = Doc(text)
        doc.segment(self.segmenter)
        doc.tag_ner(self.tagger)
        types = {"PER": "PERSON", "LOC": "LOCATION", "ORG": "ORGANIZATION"}
        return [
            RecognizerResult(types[span.type], span.start, span.stop, 0.8)
            for span in doc.spans
            if span.type in types and types[span.type] in entities
        ]


# Conservative candidates, not validators. A typo/checksum failure must not
# authorize sending a possibly sensitive identifier to the model.
FIELD_SEP = r"[\s:=#№|*—–-]{0,12}"
PARTY = (
    r"(?:заказчика|исполнителя|представителя|гражданина|гражданки|покупателя|продавца|"
    r"нанимателя|наймодателя|арендатора|арендодателя|подрядчика|клиента|реб[её]нка|владельца|доверителя|заказчицы)"
)
DATE = (
    r"(?:\d{1,2}\s+[IVX]{1,4}\s+\d{4}|"
    r"(?:\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[./-]\d{1,2}[./-]\d{2,4}|"
    r"\d{1,2}\s{1,4}(?:января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|"
    r"ноября|декабря)\s{1,4}\d{4}(?:[ \t]+года)?))(?!\d)"
)
SERIES = r"\d{2}[\s-]{0,3}\d{2}"
NUMBER_LABEL = r"(?:номер|№|N(?:o|°|[.])?|#)"
PASSPORT_NUMBER = r"(?:\d{3}[ \t-]?\d{3}|\d{2}(?:[ \t-]\d{2}){2})"
PASSPORT_GAP = rf"(?:[\s/-]{{1,6}}|[\s,;/:-]{{0,6}}{NUMBER_LABEL}{FIELD_SEP})"
PASSPORT_LABEL = rf"паспорт(?:а|ом)?(?:\s+(?:РФ|России|гражданина РФ))?(?:\s+{PARTY})?"
ISSUER_CODE_LABEL = r"(?:код\s+(?:подр(?:азделения|[.]?)|паспорта(?: в форме)?)|к[ \t]*/[ \t]*п)"
AGENCY = r"(?:(?:ГУ|У)\s+)?(?:[ОГУ]?МВД|[РОУГ]?У?ВД|[ОУ]?У?ФМС|МИД|УВМ)\b"
ISSUER_LABEL = (
    rf"(?:кем\s+выдан|орган(?:\s+выдачи|,?\s+выдавший\s+(?:паспорт|документ))|"
    rf"выдан(?:а|о)?(?={FIELD_SEP}(?:{AGENCY}|отдел|управлен|подразделен|консульств)))"
)
# Authority names can contain abbreviations and a date. Stop at a new field,
# sentence or contractual condition even when the form omitted punctuation.
ISSUER_STOP = (
    rf"\b(?:{ISSUER_CODE_LABEL}|срок|стоимость|цена|аванс|оплата|телефон|адрес|дата|"
    r"договор|паспорт|ИНН|СНИЛС|до|с(?=\s+\d)|по(?=\s+\d))\b"
)
ISSUER_TEXT = rf"(?:{DATE}|\b(?:г|гор|обл|пос|р-н|отд|им)[.]|(?!{ISSUER_STOP})[^.\n;!?]){{1,160}}+"
PHONE_SEP = r"(?:[\s()\-]{0,6}|[.](?=\d))"
LOCAL_PHONE = rf"\d{{3}}{PHONE_SEP}\d{{3}}{PHONE_SEP}\d{{2}}{PHONE_SEP}\d{{2}}"
EMAIL_AT = r"(?:@|\[at\]|\(at\)|\(собака\)|\[собака\]|\bсобака\b)"
EMAIL_DOT = r"(?:[.]|[ \t]{0,6}(?:\[dot\]|\(dot\)|\(точка\)|\bточка\b)[ \t]{0,6})"
PATTERNS = {
    "EMAIL": r"(?<![\w.+-])[\w.+-]+@[\w.-]+\.[^\W\d_]{2,63}(?![\w-])",
    "OBFUSCATED_EMAIL": (
        rf"(?<![\w.+-])[\w.+-]{{1,128}}\s{{0,6}}{EMAIL_AT}\s{{0,6}}"
        rf"[\w.-]{{1,253}}(?:\r?\n[\w.-]{{1,63}})?{EMAIL_DOT}[^\W\d_]{{2,63}}(?![\w-])"
    ),
    "HANDLE": r"(?<![\w.+-])@[\w-]{2,64}(?![\w-])",
    "PHONE": rf"(?<!\w)(?:\+?7|8){PHONE_SEP}{LOCAL_PHONE}(?!\d)",
    "LABELED_PHONE": (
        rf"\b(?:тел(?:ефон|[.]?)|моб(?:ильный|[.]?)|контакт)(?:\s+{PARTY})?"
        rf"{FIELD_SEP}(?P<value>\(?{LOCAL_PHONE})(?!\d)"
    ),
    "INTERNATIONAL_PHONE": rf"(?<!\w)\+\d(?:{PHONE_SEP}\d){{7,14}}(?!\d)",
    "PHONE_EXTENSION": r"\b(?:доб[.]|добавочный)[ \t:]*\d{1,6}(?!\d)",
    "PASSPORT": rf"(?<!\d){SERIES}{PASSPORT_GAP}{PASSPORT_NUMBER}(?!\d)",
    "PASSPORT_FIELD": (
        rf"\b(?:сер(?:и[яию]|[.])(?:\s+{PASSPORT_LABEL})?{FIELD_SEP}(?P<value>{SERIES})|"
        rf"(?:{NUMBER_LABEL}\s+)?{PASSPORT_LABEL}{FIELD_SEP}(?P<value>(?:{SERIES}\d{{6}}|{PASSPORT_NUMBER}|{SERIES})))(?!\d)"
    ),
    "PASSPORT_NUMBER": rf"\b(?:номер(?:\s+паспорта)?|№){FIELD_SEP}(?P<value>{PASSPORT_NUMBER})(?!\d)",
    "FOREIGN_PASSPORT": (
        rf"\bзагран(?:ичный\s+)?паспорт(?:а)?(?:\s+{PARTY})?{FIELD_SEP}"
        rf"(?:серия{FIELD_SEP})?(?P<value>\d{{2}}(?:{PASSPORT_GAP})?(?:\d[ \t-]?){{6}}\d)(?!\d)"
    ),
    "SNILS": r"(?<!\d)\d{3}[-. ]?\d{3}[-. ]?\d{3}[-. ]?\d{2}(?!\d)",
    # A stated price with currency is distinct from an identifier. Labelled
    # identifiers have their own rule, regardless of length or check digit.
    "TAX_ID": r"(?<!\d)(?!(?<=\b(?:цена|стоимость|сумма)\s{1,4})\d+\s*(?:руб|₽))\d{10}(?:\d{2,3}|\d{5})?(?!\d)",
    "LABELED_TAX_ID": rf"\bИНН(?:\s+(?:ИП|{PARTY}))?{FIELD_SEP}(?P<value>(?:\d[ \t-]{{0,3}}){{9,11}}\d)(?!\d)",
    "BANK_ACCOUNT": r"(?<!\d)(?:\d[ \t.-]?){19}\d(?!\d)",
    "BANK_CODE": rf"\bБИК(?:\s+банка)?{FIELD_SEP}(?P<value>\d{{9}})(?!\d)",
    "CARD": r"(?<!\d)\d{4}(?:[ \t-]?\d{4}){3}(?:[ \t-]?\d{1,3})?(?!\d)",
    "LABELED_CARD": rf"\b(?:карт[ауы]|карточный\s+номер){FIELD_SEP}(?P<value>(?:\d[ \t-]?){{12,18}}\d)(?!\d)",
    "URL": r"https?://[^\s<>\"']+",
    "IP_ADDRESS": r"(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?!\w|\.\d)",
    # Extract the value before mapping the original UTF-16 boundaries.
    "DOCUMENT_ISSUE_DATE": (
        rf"\b(?:выдан(?:а|о|ный)?|(?:паспорт|документ)\s+получен|"
        rf"дата\s+выдачи(?:\s+(?:паспорта|документа))?(?:\s+{PARTY})?){FIELD_SEP}(?:от\s+)?(?P<value>{DATE})"
    ),
    "PASSPORT_ISSUER": rf"\b(?:{ISSUER_LABEL}{FIELD_SEP}(?P<value>{ISSUER_TEXT})|{AGENCY}{ISSUER_TEXT})",
    "ISSUER_CODE": rf"\b{ISSUER_CODE_LABEL}{FIELD_SEP}(?P<value>\d{{3}}[ \t-]{{0,3}}\d{{3}})(?!\d)",
    "BIRTH_DATE": (
        rf"\b(?:дата\s+рождения(?:\s+{PARTY})?|родил(?:ся|ась|ось)|д[./]?[ \t]*р[.]?)"
        rf"(?:\s+в\s+(?:анкете|бланке|форме))?{FIELD_SEP}(?P<value>{DATE})"
    ),
    "BIRTH_YEAR": rf"(?<!\d)(?P<value>(?:{DATE}|\d{{4}}))[ \t]*(?:года\s+рождения|г[.][ \t]*р[.])",
    # Explicit labels allow lowercase names without broadly treating prose as names.
    "LABELED_PERSON": r"\b(?:ФИО(?:[ \t]+(?:заказчика|исполнителя|представителя))?|Customer)[ \t:—-]+(?P<value>[a-zа-яё]+(?:[-'][a-zа-яё]+)?(?:[ \t]+[a-zа-яё]+(?:[-'][a-zа-яё]+)?){1,2})(?!\w)",
    "INITIALS_PERSON": r"(?-i:[А-ЯЁ][а-яё]+(?:-[А-ЯЁ][а-яё]+)?[ \t]+[А-ЯЁ][.](?:[ \t]*[А-ЯЁ][.])?|[А-ЯЁ][.][ \t]*[А-ЯЁ][.][ \t]*[А-ЯЁ][а-яё]+)",
    "QUOTED_ORGANIZATION": r"\b(?:ООО|АО|ПАО|ЗАО)[ \t]+[«\"][^»\"\n]{1,120}[»\"]",
    "FULL_NAME": (
        r"\b[а-яё-]{2,40}\s{1,4}[а-яё-]{2,40}\s{1,4}[а-яё-]{2,32}"
        r"(?:ович|евич|овна|евна|ична|инична|оглы|кызы)(?:у|а|ем|ой|е|и)?\b"
    ),
    "LATIN_NAME": r"(?-i:\b[A-Z][a-z]+(?:[-'][A-Z][a-z]+)?(?:\s+[A-Z][a-z]+){1,2}\b)",
    "NAME_PAIR": (
        r"(?-i:\b(?:[А-ЯЁ][а-яё]{1,38}(?:-[А-ЯЁ][а-яё]+)?[\s]{1,4}){1,2}"
        r"[А-ЯЁ][а-яё]{1,38}(?:-[А-ЯЁ][а-яё]+)?\b|"
        r"\b[А-ЯЁ]{2,30}(?:ОВ|ЕВ|ИН|СК|ЦК)(?:А|У|ЫМ|ОЙ|АЯ|ИЙ|ОГО|ОМУ)?[ \t]+"
        r"[А-ЯЁ]{3,40}(?:[ \t]+[А-ЯЁ]{3,40})?\b)"
    ),
    "SIGNATORY": r"\b(?:передал[аи]?|подписал[аи]?|получил[аи]?|принял[аи]?)\s+(?P<value>[а-яё-]{2,40}\s+[а-яё-]{2,40})(?=[,.;!\n]|$)",
    "DOCUMENT_REFERENCE": (
        rf"\b(?:доверенност[ьи]|свидетельство|документ о рождении|личная карточка|уч[её]тной записью)"
        rf"{FIELD_SEP}(?P<value>(?:[IVX]+-[а-яё]{{2}}\s*№\s*)?[\w/\-]{{5,64}})|"
        rf"\bпаспорт\w*[^.!?\n]{{0,60}}\bот\s+{DATE}"
    ),
    "PERSON_LABEL": (
        r"\b(?:моя фамилия|фамилия|отчество|имя|зовут|мать|отец|ребёнка|супруг|инициалы|"
        r"представитель|наниматель|владелец|получатель|заказчик|исполнитель|покупатель|продавец)"
        r"(?:\s+по\s+(?:паспорту|бланку|документу))?[\s:—–|-]{1,8}(?P<value>(?-i:(?:[А-ЯЁ][.] *){2}|[А-ЯЁ][а-яё-]+(?:\s+[А-ЯЁ][а-яё-]+){0,2}))"
    ),
    "PERSONAL_DETAIL": (
        r"\b(?:(?:место рождения|родил(?:ся|ась) в|проживаю в|живу на|прописан[а]?|"
        r"место проживания|временная регистрация|гражданство|пол(?=\s+(?:мужской|женский)))"
        r"[^;!?\n]{1,120}|(?:мне|ему|ей|возраст)\s+[\w -]{1,30}\s+(?:лет|год|года))\b"
    ),
    "PERSONAL_INCOME": r"\b(?:доход\w*|оклад|зарплат\w*)[^\n.;!?]{0,60}?\d[\d ]{0,22}(?:(?:тыс[.]?|млн|млрд)\s*)?(?:руб(?:лей|ля|ль|[.])?|₽)(?:\s+за\s+(?:квартал|месяц|год))?",
    "OCCUPATION": r"\b(?:работа(?:ю|ет|л[аи]?)\s+в|единственн(?:ый|ая)\s+\w+\s+\w+\s+(?:на|в))\s+[^.!?;\n]{2,100}",
    "IDENTIFIER": (
        r"\b(?:идентификатор(?:\s+(?:отправителя|в системе|пользователя))?|доверенности\s*№)"
        r"[\s:=]{1,6}(?P<value>[\w%/-]{4,100})|[\"'](?:id|user_id)[\"']\s*:\s*[\"'][\w%/-]{2,100}[\"']"
    ),
    "PROPERTY": (
        r"(?<!\d)\d{2}:\d{2}:\d{5,9}:\d{1,8}(?:-[\d/-]{5,30})?(?!\d)|"
        r"\b[а-яё]\d{3}[а-яё]{2}\d{2,3}\b|(?-i:\b\d{4}\s+[А-ЯЁ]{2}\s+\d{2,3}\b)|"
        r"\b\d{2}\s+[а-яё]{2}\s+\d{6}\b|\b(?=[a-z\d]{0,16}[a-z])(?=[a-z\d]{0,16}\d)[a-z\d]{17}\b"
    ),
    "ADDRESS_PART": (
        r"\b(?:деревня|село|мкр[.]|площадью(?![ \t]{1,6}\d[\d ,.]{0,20}(?:кв[.]?\s*м|м²|м2|га)(?![\p{L}\p{N}_]))|шоссе|дом[ау]?|квартира|участок|посёлок|бульвар|"
        r"набережн\w*|адресу|улице|unit(?=\s+\d))[\s:№-]{1,6}(?=[\w№])"
        r"(?:(?:\b(?:г|ул|д|к|кв|стр|корп|обл|пос|пер|мкр|лит|просп)[.])|"
        r"(?!\b(?:стоимость|цена|срок|телефон|оплата|аванс|email|до|с)\b)[^.\n;!?]){1,140}"
    ),
    "ADDRESS_DETAIL": (
        r"(?:\b(?:деревн[яю]|пос[.]|мкр[.]|лит[.]|кв[.](?!\s*м(?:етр\w*)?(?!\w))|снт|прописке|почта\s+\w+\s*[-—](?=\s*\d)|"
        r"д[.](?=\s*\d)|г[.](?=\s+[а-яё]{3,})|[а-яё-]+\s+(?:район|бульвар|шоссе|набережная)))"
        r"[\s,:№-]{1,6}(?=[\w№])(?:(?:\b(?:г|ул|д|к|кв|стр|корп|обл|пос|пер|мкр|лит|просп)[.])|"
        r"(?!\b(?:стоимость|цена|срок|телефон|оплата|аванс|email|до|с)\b)[^.\n;!?]){1,140}"
    ),
    # Stop at sentence punctuation and explicit following field/contract labels.
    "ADDRESS": (
        rf"\b(?:(?:адрес(?:[ ]+(?:регистрации|проживания|{PARTY}|для[ ]+(?:претензий|корреспонденции)))?[ ]*:|"
        r"по[ ]+месту[ ]+жительства[ ]*:|прописан[а]?[ ]*:|прожива[а-яё]*[ ]+по[ ]+адресу[ \t]*:?)[ \t]*|"
        r"(?=ул[.]|улица\b|проспект\b|пр-т\b|переулок\b|пер[.]))"
        r"(?P<value>(?:(?:\b(?:г|ул|д|кв|корп|стр|обл|пос|пер|просп|наб|лит)[.])|"
        r"(?<=,)\r?\n(?=[ \t]*(?:ул|д|кв|корп|стр|пер|просп|наб|лит)[.])|"
        r"(?!(?:стоимость|цена|срок|телефон|оплата|аванс|email)\b)[^.\n;!?])+)"
    ),
    "POSTAL_CODE": (
        r"(?:(?:\bиндекс|\bпочтовый индекс)[\s:№-]{1,6}|(?<!\d)(?=\d{6},\s*(?:г[.]|город|село|пос[.]|ул[.])))"
        r"(?P<value>\d{6})(?!\d)"
    ),
}



_ESCAPE = regex.compile(r"%([0-9A-Fa-f]{2})|(?<=\p{L})-\r?\n(?=\p{L})|.", regex.DOTALL)
_MIXED_WORD = regex.compile(r"\b(?=[a-zA-Zа-яА-ЯЁё]*[а-яА-ЯЁё])[a-zA-Zа-яА-ЯЁё]+\b")
_HOMOGLYPHS = str.maketrans("ABCEHKMOPTXaceopxy", "АВСЕНКМОРТХасеорху")


def normalized_view(text, offsets):
    """Track both ends, including removed separators and expanded characters."""
    starts, ends, chars = array("I"), array("I"), []
    for m in _ESCAPE.finditer(text):
        ch = m[0]
        if m[1] and 32 <= int(m[1], 16) < 127:
            ch = chr(int(m[1], 16))
        elif len(ch) > 1 and not m[1]:
            continue
        if len(ch) == 1 and unicodedata.category(ch) == "Cf":
            continue
        for value in unicodedata.normalize("NFKC", ch):
            if value in "‐‑‒–—―−":
                value = "-"
            elif value.isdecimal():
                value = str(unicodedata.decimal(value))
            chars.append(value)
            starts.append(offsets[m.start()])
            ends.append(offsets[m.end()])
            if len(chars) > MAX_CHARS:
                raise ValueError("normalized_text_too_large")
    normalized = _MIXED_WORD.sub(lambda m: m[0].translate(_HOMOGLYPHS), "".join(chars))
    return normalized, starts, ends


def utf16_offset(text: str, offset: int) -> int:
    """Python counts code points; JavaScript slices UTF-16 code units."""
    return len(text[:offset].encode("utf-16-le")) // 2


def validate_texts(value):
    if not isinstance(value, list) or not 1 <= len(value) <= MAX_TEXTS:
        raise ValueError("invalid_batch")
    if not all(isinstance(text, str) for text in value):
        raise ValueError("invalid_text")
    if sum(len(text.encode("utf-16-le")) // 2 for text in value) > MAX_CHARS:
        raise ValueError("batch_too_large")
    return value


def validate_turns(turns, size):
    if not isinstance(turns, list) or len(turns) > size:
        raise ValueError("invalid_turns")
    previous = -1
    for turn in turns:
        if (not isinstance(turn, dict) or set(turn) != {"textIndex", "role"}
                or type(turn["textIndex"]) is not int or not previous < turn["textIndex"] < size
                or turn["role"] not in ("user", "assistant")):
            raise ValueError("invalid_turn")
        previous = turn["textIndex"]
    return turns


_PRIVATE_FIELD = regex.compile(
    r"\b(?:паспорт\w*|серия|номера? (?:документа|свидетельства|карт\w*)|снилс|инн|"
    r"выдан\w*|дат[ау] (?:рождения|выдачи)|код подразделения|телефон\w*|мобильн\w*|"
    r"карта|карт[уы]|сч[её]т[а]?|реквизиты|бик|контакт\w*|звонить)\b", regex.I)
_EMAIL_FRAGMENT = regex.compile(
    r"\b(?:почт[ауы]|e-?mail|домен)\b[\s:—=-]{1,8}([\w.+@-]{2,128})(?=\s*$|[.,;!?])", regex.I)
_CONTINUATION = regex.compile(
    r"(?:^|(?:номер|серия|дальше|продолжение|далее|цифр[ыа]|группы|дата|выдан|от)\b)"
    r"[\s:№—=-]{0,8}((?:\+?[\d(][\d \t()./–-]{1,30}\d)(?:\s+г[.]?)?|"
    r"\d{1,2}\s+[а-яё]{3,10}\s+\d{4}(?:\s+г[.]?)?)(?=[\s,.;!?]*$)", regex.I)
_PARTIAL_NUMBER = regex.compile(r"(?<!\d)[+(]?\d(?:[\s()/.-]{0,4}\d){2,19}[)]?(?!\d)")
# Preserve separately labelled terms following an identity field in the same turn.
# Skip only this number so a later private fragment still has to be protected.
_CONTRACT_DATE = regex.compile(r"(?:^|[.!?;\n])\s*договор\s+(?:действует|заключ[её]н)\s+до\s*$", regex.I)
_GARAGE_NUMBER = regex.compile(r"(?:^|[.!?;\n])\s*номер\s+гаража[\s:№-]*$", regex.I)
# Only an immediate answer to a narrowly scoped handover question can
# be an unlabelled business date. Keep the private cue for later turns.
_HANDOVER_QUESTION = regex.compile(
    r"\s*[?]?\s*(?:(?:с\s+)?какого\s+(?:числа|дня)|когда)\s+"
    r"(?:переда[её]тся\s+(?:помещение|квартира|имущество|товар|объект)|"
    r"начинается\s+(?:аренда|на[её]м)|(?:состоится\s+)?передача\s+(?:ключей|помещения|товара))\s*[?]\s*", regex.I)
_PRIVATE_DATE = regex.compile(r"\bдат[ау]\s+(?:рождения|выдачи)\b", regex.I)
_BARE_DATE = regex.compile(r"\s*(?:(?:0[1-9]|[12]\d|3[01])[./](?:0[1-9]|1[0-2])[./]\d{4}|\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))[.]?\s*")
_CONDITION = regex.compile(r"\b(?:срок|цена|сумма|аванс|стоимость|руб\w*|дней|часов)\b|[₽%]", regex.I)


def contextual_spans(texts, turns):
    # Keep only a short-lived cue from this document. Never concatenate turns
    # or compute offsets against a neighbouring user's text.
    remaining = 0
    date_requested = date_answered = handover_question = False
    for turn in turns:
        index = turn["textIndex"]
        source = texts[index]
        offsets = array("I", [0])
        for ch in source:
            offsets.append(offsets[-1] + (2 if ord(ch) > 0xffff else 1))
        value, starts, ends = normalized_view(source, offsets)
        cue = _PRIVATE_FIELD.search(value)
        email = _EMAIL_FRAGMENT.search(value)
        if email and email[1].lower().rstrip(".") not in {"пока", "нет", "будет", "уточню"}:
            yield index, starts[email.start(1)], ends[email.end(1) - 1]
        if cue:
            remaining = 4
            # Hide the first incomplete fragment on the very first turn.
            for match in _PARTIAL_NUMBER.finditer(value, cue.end()):
                before = value[cue.end():match.start()]
                if (_CONTRACT_DATE.search(before[-80:]) and regex.fullmatch(DATE, match[0])
                        or _GARAGE_NUMBER.search(before[-80:]) and regex.fullmatch(r"\d{1,3}", match[0])):
                    continue
                if _CONDITION.search(before) or _CONDITION.match(value[match.end():].lstrip()):
                    break
                yield index, starts[match.start()], ends[match.end() - 1]
        # Shift the state on every turn. Require an already answered personal
        # date question, not just a user-supplied phrase about a handover.
        assistant = turn["role"] == "assistant"
        bare_date = not assistant and bool(_BARE_DATE.fullmatch(value))
        handover_date = handover_question and bare_date
        handover_question = date_answered and assistant and bool(_HANDOVER_QUESTION.fullmatch(value))
        date_answered = date_requested and bare_date
        date_requested = assistant and bool(_PRIVATE_DATE.search(value))
        if remaining and not handover_date and not _CONDITION.search(value):
            part = _CONTINUATION.search(value)
            if part:
                yield index, starts[part.start(1)], ends[part.end(1) - 1]
        if not cue and turn["role"] == "user":
            remaining = max(0, remaining - 1)


# Names of matching rules are internal. Use a single public type for
# identical spans found through NER, a label, or a normalized spelling.
_TYPES = {
    "NAME_PAIR": "PERSON", "FULL_NAME": "PERSON", "LATIN_NAME": "PERSON",
    "PERSON_LABEL": "PERSON", "LABELED_PERSON": "PERSON", "SIGNATORY": "PERSON",
    "INITIALS_PERSON": "PERSON", "ADDRESS_PART": "ADDRESS", "ADDRESS_DETAIL": "ADDRESS",
    "OBFUSCATED_EMAIL": "EMAIL", "INTERNATIONAL_PHONE": "PHONE", "LABELED_PHONE": "PHONE",
    "LABELED_CARD": "CARD", "LABELED_TAX_ID": "TAX_ID", "PASSPORT_NUMBER": "PASSPORT",
    "FOREIGN_PASSPORT": "PASSPORT", "PASSPORT_FIELD": "PASSPORT", "BIRTH_YEAR": "BIRTH_DATE",
    "DOCUMENT_ISSUE_DATE": "ISSUE_DATE", "PASSPORT_ISSUER": "ISSUER",
    "PERSONAL_INCOME": "INCOME", "QUOTED_ORGANIZATION": "ORGANIZATION",
}


def category(name, value):
    if name == "PROPERTY":
        if ":" in value:
            return "CADASTRE"
        return "VIN" if len(value) == 17 else "VEHICLE"
    return _TYPES.get(name, name)


# A business term may override a weak heuristic only at the same offsets.
# Never exempt a whole sentence, a phone, an account, a card, or a tax ID.
_BUSINESS_DATE = regex.compile(
    rf"\b(?:договор\s+(?:подписан|заключ[её]н|действует)|дат[аы]\s+(?:отгрузки|поставки|при[её]мки|оплаты)|"
    rf"(?:передать|сдать|поставить)\s+(?:результат(?:\s+работ)?|товар|помещение|ключи|оборудование)"
    rf"(?:\s+(?:нужно|необходимо|следует))?\s+(?:не\s+позднее|до))"
    rf"[\s:—-]{{1,8}}(?:с\s+)?(?P<term>{DATE})(?:\s+(?:и|по)\s+(?P<term>{DATE}))?", regex.I)
_PRODUCT_DOCUMENT = regex.compile(
    rf"\b(?:паспорт\s+(?:оборудования|изделия|станка|холодильника|прибора|агрегата)|журнал\s+контроля)\b"
    rf"(?:\s*(?:№|No)\s*(?P<number>\d{{1,6}})(?!\d))?(?:\s+(?:выдан|от)\s+(?P<date>{DATE}))?", regex.I)
_BUSINESS_NUMBER = regex.compile(
    r"\b(?:номер\s+гаража|помещение|партия|серия\s+выпуска\s+(?:подшипников|изделий|деталей|оборудования|продукции))"
    r"[\s:—-]{1,6}(?P<field>(?:(?:№|No)\s*)?(?P<number>\d{1,6}))(?!\d)", regex.I)
_PLACE = regex.compile(
    rf"\b(?:место\s+(?:заключения|подписания)(?:\s+договора)?|территория\s+оказания\s+услуг|"
    rf"город\s+проведения\s+\w+|заседание\s+пройд[её]т\s+в|протокол\s+составлен\s+{DATE}\s+в|"
    r"подписываем\s+договор\s+в|действие\s+гарантии\s+распространяется\s+на)"
    r"[\s:—-]{1,6}(?P<field>(?:(?:г[.]|город)\s*)?(?P<city>(?-i:[А-ЯЁ][а-яё-]{2,40})))"
    r"(?:\s+и\s+область\s+(?P<region>(?-i:[А-ЯЁ][а-яё-]+\s+[А-ЯЁ][а-яё-]+)))?"
    r"(?=\s*(?:$|[.;!?]|,\s*дата\b))", regex.I)
_SECTION_LIST = regex.compile(
    r"\b(?:контрольные\s+этапы\s+по\s+смете|пункты\s+договора|подпункты)"
    r"[\s:]{1,6}(?P<section>\d{1,2}(?:\.\d{1,2}){3})(?:,\s*(?P<section>\d{1,2}(?:\.\d{1,2}){3}))*"
    r"(?=[.;\s]|$)", regex.I)
_STOCK_ORDER = regex.compile(
    r"\bидентификатор[ \t]+(?P<qualifier>складской)[ \t]+заявки[ \t:№—–-]{1,6}"
    r"\d{10}(?=$|[\s,;!?]|\.(?!\w))", regex.I)


def business_terms(text, deadline):
    """Return exact positions, grouped by the heuristic that may be ignored."""
    terms = set()

    def allow(start, end, *rules):
        if start >= 0:
            terms.update((start, end, rule) for rule in rules)

    def number_or_date(start, end):
        # Context fragments may be a year inside a labelled business date.
        for part in _PARTIAL_NUMBER.finditer(text, start, end):
            allow(*part.span(), "CONTEXT")
        allow(start, end, "CONTEXT")

    def find(pattern):
        remaining = deadline - monotonic()
        if remaining <= 0:
            raise TimeoutError()
        return pattern.finditer(text, timeout=remaining)

    for match in find(_BUSINESS_DATE):
        for start, end in match.spans("term"):
            number_or_date(start, end)
    for match in find(_PRODUCT_DOCUMENT):
        if match["number"]:
            allow(*match.span("number"), "PASSPORT_NUMBER")
            number_or_date(*match.span("number"))
        if match["date"]:
            allow(*match.span("date"), "DOCUMENT_ISSUE_DATE")
            allow(*match.span(), "DOCUMENT_REFERENCE")
            number_or_date(*match.span("date"))
    for match in find(_BUSINESS_NUMBER):
        allow(*match.span("number"), "CONTEXT", "PASSPORT_NUMBER", "ORGANIZATION")
        allow(*match.span("field"), "ORGANIZATION")
    # IDENTIFIER captures the first word after the label. Only the adjective
    # in this complete label is public. Leave all numeric detections intact.
    for match in find(_STOCK_ORDER):
        allow(*match.span("qualifier"), "IDENTIFIER")
    for match in find(_PLACE):
        for part in ("field", "city", "region"):
            allow(*match.span(part), "LOCATION", "ADDRESS_DETAIL", "NAME_PAIR")
        if match["city"].lower().endswith(("ск", "граде", "город", "град")):
            allow(*match.span("city"), "PERSON")
    for match in find(_SECTION_LIST):
        sections = match.spans("section")
        if len(sections) < 2:
            continue
        for start, end in sections:
            allow(start, end, "IP_ADDRESS")
    return terms


class RussianDetector:
    def __init__(self):
        # Missing models/import errors fail startup; never silently use regex only.
        self.ner = NatashaRussianRecognizer()
        self.rules = {name: regex.compile(pattern, regex.IGNORECASE)
                      for name, pattern in PATTERNS.items()}
        self.recognizers = (self.ner, *self.rules.values())

    def candidates(self, text, deadline, terms):
        # A partial response on timeout could release the rest of the text.
        for name, pattern in self.rules.items():
            remaining = deadline - monotonic()
            if remaining <= 0:
                raise TimeoutError()
            for match in pattern.finditer(text, timeout=remaining):
                if "value" in pattern.groupindex and match["value"] is not None:
                    start, end = match.span("value")
                else:
                    start, end = match.span()
                value = text[start:end]
                if (start, end, name) in terms:
                    continue
                if name == "DOCUMENT_REFERENCE" and value.lower() in (
                        "предполагается", "потребуется", "отсутствует", "прилагается"):
                    continue
                if name == "ADDRESS" and regex.match(
                        r"улица\s+(?:включена|входит|подлежит|закрыта)\b", value, regex.I):
                    continue
                if name == "ADDRESS_PART":
                    # Preserve the grammatical cue. Otherwise the model sees
                    # "по <token>" and may supply "адресу" a second time.
                    cue = regex.match(r"адресу[\s:№-]{1,6}(?=[\w№])", value, regex.I)
                    if cue:
                        start += cue.end()
                if name == "NAME_PAIR" and regex.match(
                        r"(?:заказчик|исполнитель|покупатель|продавец|наниматель|представитель)\s", value, regex.I):
                    # A role is part of the clause, not the name that follows it.
                    start += len(value) - len(value.split(maxsplit=1)[1])
                yield start, end, category(name, value)
        if any(c.isalpha() for c in text):
            for result in self.ner.analyze(text, self.ner.supported_entities):
                value = text[result.start:result.end]
                if (result.entity_type in ("LOCATION", "PERSON") and result.start == 0 and value == "Арендую"
                        and regex.match(r"\s+(?:нежилое\s+)?помещение\b", text[result.end:result.end + 36], regex.I)):
                    continue
                if value in ("ГК", "РФ", "Приёмка", "Приемка"):
                    continue
                if (result.start, result.end, result.entity_type) in terms:
                    continue
                if value == "Подписант" and regex.match(r"\s+(?:ещё\s+)?не\s+(?:известен|определён)\b", text[result.end:result.end + 48]):
                    continue
                if (value == "Адрес" and text[max(0, result.start - 1):result.start] == "«"
                        and text[result.end:result.end + 1] == "»"):
                    continue
                yield result.start, result.end, result.entity_type
        if monotonic() > deadline:
            raise TimeoutError()

    def detect(self, texts, turns=None):
        validate_texts(texts)
        deadline = monotonic() + DETECTION_SECONDS
        spans = []
        context = {}
        if turns is not None:
            for index, start, end in contextual_spans(texts, validate_turns(turns, len(texts))):
                context[index, start, end] = True
                if len(context) > MAX_SPANS:
                    raise ValueError("too_many_spans")
                if monotonic() > deadline:
                    raise TimeoutError()
        for text_index, text in enumerate(texts):
            if not text.strip():
                continue
            offsets = array("I", [0])
            for ch in text:
                offsets.append(offsets[-1] + (2 if ord(ch) > 0xffff else 1))
            normal, starts, ends = normalized_view(text, offsets)
            variants = [(text, offsets, offsets[1:])]
            if normal and normal != text:
                variants.append((normal, starts, ends))
            seen = set()
            for view, left, right in variants:
                terms = business_terms(view, deadline)
                for start, end, rule in terms:
                    if rule == "CONTEXT":
                        context.pop((text_index, left[start], right[end - 1]), None)
                for first, last, name in self.candidates(view, deadline, terms):
                    key = (left[first], right[last - 1], name)
                    if key in seen:
                        continue
                    seen.add(key)
                    spans.append({
                        "textIndex": text_index,
                        "start": key[0], "end": key[1], "entityType": name,
                    })
                    if len(spans) > MAX_SPANS:
                        raise ValueError("too_many_spans")
        # Repetition of a short answer in a draft still needs protection. Fold
        # only identical offsets into a typed span, never a contained fragment.
        typed = {(s["textIndex"], s["start"], s["end"]): s for s in spans}
        for index, start, end in context:
            existing = typed.get((index, start, end))
            if existing is not None:
                existing["propagate"] = True
            else:
                spans.append({"textIndex": index, "start": start, "end": end, "entityType": "CONTEXT"})
        if len(spans) > MAX_SPANS:
            raise ValueError("too_many_spans")
        if monotonic() > deadline:
            raise TimeoutError()
        return {"profile": PROFILE, "offsetUnit": "utf16", "spans": spans}
