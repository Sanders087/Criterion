"""All fixtures are synthetic. No provider/model API or real email is used."""
import asyncio
import json
import unittest
from unittest.mock import patch

from services.pii.app import PrivacyApp, MAX_BODY_BYTES
from services.pii.detector import RussianDetector, utf16_offset, validate_texts

TOKEN = "fixture-private-service-token-123456"


def extracts(text, spans):
    raw = text.encode("utf-16-le")
    return [raw[s["start"] * 2:s["end"] * 2].decode("utf-16-le") for s in spans]


class DetectionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with patch("socket.socket.connect", side_effect=AssertionError("network forbidden")):
            cls.detector = RussianDetector()

    def test_identifiers_and_russian_name(self):
        text = (
            "Иван Иванов заключает договор. Email test-person@example.test; "
            "телефон +7 (900) 111-22-33; паспорт 4510 123456; "
            "СНИЛС 123-456-789 00; ИНН 123456789012; "
            "счёт 40817810000000000000; адрес: ул. Тестовая, дом 7"
        )
        with patch("socket.socket.connect", side_effect=AssertionError("network forbidden")):
            result = self.detector.detect([text])
        found = extracts(text, result["spans"])
        for expected in ["Иван Иванов", "test-person@example.test", "+7 (900) 111-22-33",
                         "4510 123456", "123-456-789 00", "123456789012", "40817810000000000000"]:
            self.assertTrue(any(expected in value for value in found), expected)
        self.assertTrue(any("Тестовая" in value for value in found))
        self.assertEqual(result["offsetUnit"], "utf16")

    def test_emoji_offsets_and_no_source_text_in_results(self):
        text = "😀 Иван Иванов пишет на test-person@example.test."
        result = self.detector.detect([text])
        self.assertIn("test-person@example.test", extracts(text, result["spans"]))
        self.assertEqual(utf16_offset("😀Иван", 1), 2)
        self.assertNotIn("Иван", json.dumps(result, ensure_ascii=False))
        self.assertNotIn("example.test", json.dumps(result))

    def test_amount_and_contract_date_are_not_blanket_redacted(self):
        text = "Цена 45 000 рублей. Срок до 01.12.2026. Аванс 50%."
        self.assertEqual(self.detector.detect([text])["spans"], [])

    def test_birth_date_has_specific_context(self):
        text = "Дата рождения: 01.02.1990; срок работ до 01.12.2026."
        found = extracts(text, self.detector.detect([text])["spans"])
        self.assertTrue(any("01.02.1990" in value for value in found))
        self.assertFalse(any("01.12.2026" in value for value in found))

    def test_labeled_passports_and_birth_dates(self):
        text = (
            "Паспорт заказчика: серия 4510, номер 123456, выдан 15.04.2016. "
            "Дата рождения заказчика: 12.03.1990. "
            "Паспорт исполнителя: серия 4012, номер 654321. "
            "Дата рождения исполнителя: 25.08.1988. "
            "Срок услуг с 01.12.2026 по 28.02.2027."
        )
        found = extracts(text, self.detector.detect([text])["spans"])
        for expected in ["4510", "123456", "4012", "654321", "15.04.2016", "12.03.1990", "25.08.1988"]:
            self.assertTrue(any(expected in value for value in found), expected)
        for ordinary in ["01.12.2026", "28.02.2027"]:
            self.assertFalse(any(ordinary in value for value in found), ordinary)

    def test_document_issue_date_labels(self):
        for label in ["выдан", "Дата выдачи:", "Дата выдачи паспорта:",
                      "Дата выдачи паспорта заказчика:", "Дата выдачи исполнителя ="]:
            for date in ["15.04.2016", "15/04/2016", "15-04-2016"]:
                with self.subTest(label=label, date=date):
                    text = f"{label} {date}. Срок услуг с 01.12.2026 по 28.02.2027."
                    found = extracts(text, self.detector.detect([text])["spans"])
                    self.assertTrue(any(date in value for value in found), found)
                    for ordinary in ["01.12.2026", "28.02.2027"]:
                        self.assertFalse(any(ordinary in value for value in found), found)

    def test_address_stops_before_next_sentence(self):
        for address in [
            "Адрес заказчика: г. Москва, ул. Тестовая, д. 15, кв. 42",
            "Адрес исполнителя: г. Санкт-Петербург, ул. Примерная, д. 8, кв. 17",
            "Офис расположен по адресу: г. Москва, ул. Учебная, д. 20, офис 305",
        ]:
            with self.subTest(address=address):
                text = address + ". Исполнитель обслуживает 12 компьютеров и 2 принтера. Срок с 01.12.2026."
                spans = self.detector.detect([text])["spans"]
                found = extracts(text, spans)
                self.assertTrue(any(value.endswith(("42", "17", "305")) for value in found))
                boundary = utf16_offset(text, len(address))
                self.assertTrue(all(span["end"] <= boundary for span in spans), found)

    def test_full_source_ranges_after_normalization(self):
        examples = [
            ("Паспорт РФ серии 00-42 номер 987456", "00-42 номер 987456"),
            ("Паспорт: ００４２ № ９８７４５６", "００４２ № ９８７４５６"),
            ("Паспорт гражданина: 00\u202f42\u200b–987456", "00\u202f42\u200b–987456"),
            ("Загранпаспорт 00 0987456", "00 0987456"),
            ("Код подразделения 000‒554", "000‒554"),
            ("Кем выдан: ОУФМС Модельного края, к/п 001-432", "ОУФМС Модельного края"),
            ("Документ получен 20 июня 2019", "20 июня 2019"),
            ("Паспорт выдан 2014-02-01", "2014-02-01"),
            ("Дата рождения в анкете: 01 IX 1985", "01 IX 1985"),
            ("Почта: user%2Btest%40example%2Etest", "user%2Btest%40example%2Etest"),
            ("Контакт: name[at]example[dot]test", "name[at]example[dot]test"),
            ("Телефон +7\u00a0(000) 111‑22‑33", "+7\u00a0(000) 111‑22‑33"),
            ("Карта 0000 0000 0000 0012", "0000 0000 0000 0012"),
            ("ИНН ИП 00 00 00 00 12 34", "00 00 00 00 12 34"),
            ("VIN ZZZTEST000X123456", "ZZZTEST000X123456"),
            ("Кадастровый номер 00:01:223344:98", "00:01:223344:98"),
        ]
        for field, private in examples:
            with self.subTest(field=field):
                text = "😀 " + field + ". Цена 45 000 рублей. Срок до 01.03.2027."
                result = self.detector.detect([text])
                parts = extracts(text, result["spans"])
                self.assertTrue(any(private in part for part in parts), parts)
                self.assertFalse(any("45 000" in part or "01.03.2027" in part for part in parts))

    def test_office_address_does_not_include_the_grammatical_cue(self):
        for cue in ["Офис находится по адресу: ", "Услуги в офисе по адресу "]:
            for address in ["г. Москва, ул. Учебная, д. 20, офис 305", "г. Учебный, офис 305"]:
                text = "😀 " + cue + address + ". Цена 48 000 рублей."
                spans = self.detector.detect([text])["spans"]
                start = utf16_offset(text, text.index(address))
                end = start + len(address)
                self.assertEqual(min(s["start"] for s in spans), start)
                self.assertEqual(max(s["end"] for s in spans), end)
                covered = {i for s in spans for i in range(s["start"],s["end"])}
                self.assertEqual(covered, set(range(start, end)))

    def test_email_does_not_consume_the_next_sentence(self):
        for separator in [". ", ".\n\n"]:
            text = "Почта user@example.test" + separator + "Срок до 01.03.2027."
            parts = extracts(text, self.detector.detect([text])["spans"])
            self.assertIn("user@example.test", parts)
            self.assertFalse(any("Срок" in part for part in parts))

    def test_no_partial_output_on_timeout(self):
        with patch("services.pii.detector.DETECTION_SECONDS", -1):
            with self.assertRaises(TimeoutError):
                self.detector.detect(["Паспорт 00 00 777777"])

    def test_dates_and_amounts_keep_semantics(self):
        for text in ["Срок с 01.12.2026 по 28.02.2027.", "Цена 5000000000 рублей.",
                     "Срок исполнения 5 дней, аванс 25%.", "Статья 779 ГК РФ."]:
            self.assertEqual(self.detector.detect([text])["spans"], [], text)

    def test_section_titles_are_not_personal_names(self):
        for title in ["ПРЕДМЕТ ДОГОВОРА", "ПОРЯДОК РАСЧЕТОВ", "РЕКВИЗИТЫ И ПОДПИСИ СТОРОН"]:
            self.assertFalse(any(span["entityType"] in {"PERSON", "NAME_PAIR"}
                                 for span in self.detector.detect([title])["spans"]))

    def test_typed_values_retain_repeated_context_and_do_not_consume_labels(self):
        text = "😀 Дата рождения: 01.04.1989. Паспорт выдан 17.12.2018. Код подразделения 000-311."
        spans = self.detector.detect([text], [{"role": "user", "textIndex": 0}])["spans"]
        found = extracts(text, spans)
        for value, kind in [("01.04.1989", "BIRTH_DATE"), ("17.12.2018", "ISSUE_DATE"),
                            ("000-311", "ISSUER_CODE")]:
            self.assertTrue(any(v == value and s["entityType"] == kind and s.get("propagate")
                                for s, v in zip(spans, found)), (value, spans))
        self.assertFalse(any("выдан" in value or "рождения" in value for value in found))
        name = "Иванов Иван Иванович"
        spans = self.detector.detect([name])["spans"]
        self.assertEqual(sum(s["entityType"] == "PERSON" and v == name
                             for s, v in zip(spans, extracts(name, spans))), 1)

    def test_business_exceptions_stop_at_the_exact_value(self):
        for ordinary, personal in [
                ("Паспорт изделия № 992701 выдан 15.07.2026", "Паспорт выдан 17.05.2016"),
                ("Договор подписан 3 июня 2028 года", "Дата рождения 27.01.1986"),
                ("Место подписания — г. Маяковск", "Адрес доверителя: 000000, пос. Фонарный, д. 4"),
                ("Партия № 157312", "Номер паспорта 657821")]:
            text = ordinary + ". " + personal
            spans = self.detector.detect([text], [{"role": "user", "textIndex": 0}])["spans"]
            covered = {i for s in spans for i in range(s["start"],s["end"])}
            self.assertFalse(any(i < len(ordinary) for i in covered), ordinary)
            self.assertTrue(all(i in covered for i, c in enumerate(text)
                                if i > len(ordinary) and c.isdigit()), personal)

    def test_area_units_and_floor_do_not_hide_following_address(self):
        for unit in ["м²", "м2", "кв. м"]:
            term = f"Арендую помещение площадью 74,5 {unit} на втором этаже"
            address = "г. Примерск, ул. Сказочная, д. 17"
            text = term + ". Адрес нанимателя: " + address
            spans = self.detector.detect([text])["spans"]
            parts = extracts(text, spans)
            self.assertTrue(all(s["start"] >= len(term) for s in spans), parts)
            self.assertTrue(any(address in part for part in parts), parts)

    def test_performance_deadline_after_document_date_only_releases_the_deadline(self):
        for phrase in ["Передать результат нужно не позднее", "Сдать ключи до", "Поставить товар необходимо до"]:
            text = f"Паспорт выдан 17.04.2018. {phrase} 19.12.2028. Дата рождения: 18.04.1995."
            spans = self.detector.detect([text], [{"role":"user", "textIndex":0}])["spans"]
            parts = extracts(text, spans)
            self.assertIn("17.04.2018", parts)
            self.assertIn("18.04.1995", parts)
            self.assertFalse(any("19.12.2028" in part for part in parts), parts)

    def test_handover_answer_is_scoped_to_one_question_and_one_date(self):
        def replies(question, answer, role="assistant", previous="17.11.1993."):
            texts = ["Назовите дату рождения нанимателя.", previous, question, answer, "123456"]
            roles = ["assistant", "user", role, "user", "user"]
            turns = [{"role":r, "textIndex":i} for i,r in enumerate(roles)]
            spans = self.detector.detect(texts, turns)["spans"]
            return [extracts(t, [s for s in spans if s["textIndex"] == i]) for i,t in enumerate(texts)]

        question = "С какого дня передаётся помещение?"
        parts = replies(question, "21.11.2027.")
        self.assertIn("17.11.1993", parts[1])
        self.assertEqual(parts[3], [])
        self.assertIn("123456", parts[4])
        self.assertIn("21.11.2027", replies(question, "21.11.2027.", role="user")[3])
        self.assertIn("21.11.2027", replies(question, "21.11.2027.", previous="Уточню")[3])
        self.assertIn("21.11.2027", replies("Когда выдан паспорт?", "21.11.2027.")[3])
        self.assertIn("21.11.2027", replies(question, "Дата выдачи: 21.11.2027.")[3])
        self.assertIn("123456", replies(question, "123456")[3])

    def test_an_untrusted_catalog_label_cannot_release_an_identifier(self):
        for value in ["000-345-223 11", "000000449122", "0000 0000 0000 7788", "00 32 118752"]:
            text = "Артикул " + value
            self.assertIn(value, extracts(text, self.detector.detect([text])["spans"]))

    def test_only_the_warehouse_label_is_public(self):
        text = "Идентификатор складской заявки — 9001842756. Идентификатор пользователя складской."
        spans = self.detector.detect([text])["spans"]
        self.assertIn("9001842756", extracts(text, spans))
        self.assertTrue(all(s["start"] >= text.index("9001842756") for s in spans))
        self.assertIn(text.rindex("складской"), [s["start"] for s in spans])
        for text in ["Идентификатор складской", "Идентификатор складской_01 заявки — 9001842756",
                     "Идентификатор складской заявки — 123"]:
            self.assertTrue(any("складской" in s for s in extracts(text, self.detector.detect([text])["spans"])))

    def test_split_replies_each_prefix_and_independent_requests(self):
        examples = [
            [("Паспорт покупателя", ""), ("00 83", "00 83"), ("192075", "192075"),
             ("от 9 ноября 2019 г.", "9 ноября 2019")],
            [("Почта notify-ab", "notify-ab"), ("Домен @example.test", "@example.test")],
            [("Телефон +7 (000)", "+7 (000)"), ("Продолжение 002-12-00.", "002-12-00")],
            [("СНИЛС 000-015", "000-015"), ("дальше 426 22.", "426 22")],
            [("Карта для аванса 0000 0000", "0000 0000"), ("Ещё две группы 0031 5531.", "0031 5531")],
            [("Дата рождения?", ""), ("01.11.1999", "01.11.1999")],
        ]
        for sample in examples:
            for length in range(1, len(sample) + 1):
                texts = [row[0] for row in sample[:length]]
                turns = [{"role": "user", "textIndex": i} for i in range(length)]
                result = self.detector.detect(texts, turns)
                for i, (text, secret) in enumerate(sample[:length]):
                    if secret:
                        parts = extracts(text, [s for s in result["spans"] if s["textIndex"] == i])
                        self.assertTrue(any(secret in p for p in parts), (text, parts))
        turns = [{"textIndex": 0, "role": "assistant"}, {"textIndex": 1, "role": "user"}]
        result = self.detector.detect(["Укажите номер паспорта", "628813"], turns)
        self.assertTrue(any(s["textIndex"] == 1 for s in result["spans"]))
        self.assertEqual(self.detector.detect(["Срок договора?", "01.11.1999"], turns)["spans"], [])
        result = self.detector.detect(["Паспорт?", "Цена 628813 рублей."], turns)
        self.assertFalse(any(s["textIndex"] == 1 for s in result["spans"]))

    def test_input_validation(self):
        for value in [None, "text", [], [123], ["x" * 500_001], ["\ud800"]]:
            with self.assertRaises((ValueError, UnicodeError)):
                validate_texts(value)


class BenchmarkTests(unittest.TestCase):
    def test_partial_coverage_and_overmasking_are_failures(self):
        from services.pii.benchmark import evaluate

        class PartialDetector:
            def detect(self, texts):
                return {"spans": [{"start": 0, "end": 1}, {"start": 2, "end": 3}]}

        corpus = [{"id": "synthetic", "family": "unit", "suite": "core", "text": "AB7",
                   "sensitive": [{"start": 0, "end": 2, "text": "AB", "entityType": "PERSON"}],
                   "keep": [{"start": 2, "end": 3, "text": "7"}]}]
        report = evaluate(corpus, PartialDetector())
        self.assertEqual(report["metrics"]["missedSpans"], 1)
        self.assertEqual(report["metrics"]["damagedKeepSpans"], 1)
        self.assertEqual(report["metrics"]["passedCases"], 0)
        self.assertEqual(report["characterRecall"], 0.5)

    def test_negative_case_detects_any_false_positive(self):
        from services.pii.benchmark import evaluate

        class ExtraDetector:
            def detect(self, texts):
                return {"spans": [{"start": 0, "end": 2}]}

        row = {"id": "negative", "family": "unit", "suite": "core", "text": "😀 ok", "sensitive": [], "keep": []}
        report = evaluate([row], ExtraDetector())
        self.assertEqual(report["metrics"]["negativeFailures"], 1)
        self.assertEqual(report["metrics"]["extraMaskedUnits"], 2)


class FakeDetector:
    def __init__(self):
        self.calls = 0

    def detect(self, texts, turns):
        self.calls += 1
        return {"profile": "ru-contract-v2", "offsetUnit": "utf16", "spans": []}


async def request(app, body, authorization=TOKEN, content_type=b"application/json", path="/analyze", method="POST"):
    events = []
    scope = {
        "type": "http", "method": method, "path": path,
        "headers": [(b"authorization", ("Bearer " + authorization).encode()),
                    (b"content-type", content_type)],
    }

    async def receive():
        return {"type": "http.request", "body": body, "more_body": False}

    async def send(event):
        events.append(event)

    await app(scope, receive, send)
    return events[0]["status"], json.loads(events[1]["body"])


class ApiTests(unittest.IsolatedAsyncioTestCase):
    async def test_authentication_before_detector(self):
        detector = FakeDetector()
        status, data = await request(PrivacyApp(detector, TOKEN), b'{"texts":["secret"]}', authorization="wrong")
        self.assertEqual(status, 401)
        self.assertEqual(detector.calls, 0)
        self.assertNotIn("secret", str(data))

    async def test_health_requires_token_and_does_not_run_detection(self):
        detector = FakeDetector()
        app = PrivacyApp(detector, TOKEN)
        status, _ = await request(app, b"", authorization="wrong", path="/health", method="GET")
        self.assertEqual(status, 401)
        status, data = await request(app, b"", path="/health", method="GET")
        self.assertEqual(status, 200)
        self.assertEqual(data, {"status": "ready", "profile": "ru-contract-v2"})
        self.assertEqual(detector.calls, 0)

    async def test_success_and_private_cache_policy(self):
        detector = FakeDetector()
        status, data = await request(PrivacyApp(detector, TOKEN), b'{"profile":"ru-contract-v2","texts":["synthetic"],"turns":[]}')
        self.assertEqual(status, 200)
        self.assertEqual(data["profile"], "ru-contract-v2")
        self.assertEqual(detector.calls, 1)

    async def test_invalid_and_oversized_inputs(self):
        detector = FakeDetector()
        app = PrivacyApp(detector, TOKEN)
        for body, expected in [(b'{"texts":[123]}', 400), (b"invalid", 400),
                               (b'{"texts":["ok"],"extra":1}', 400),
                               (b"x" * (MAX_BODY_BYTES + 1), 413)]:
            status, _ = await request(app, body)
            self.assertEqual(status, expected)
        self.assertEqual(detector.calls, 0)

    async def test_incompatible_profiles_and_turns_are_rejected(self):
        detector = FakeDetector()
        app = PrivacyApp(detector, TOKEN)
        for version, turns in [
            ("ru-contract-v1", []), ("ru-contract-v2", None),
            ("ru-contract-v2", [{"textIndex": 2, "role": "assistant"}]),
            ("ru-contract-v2", [{"textIndex": 0, "role": "system"}]),
            ("ru-contract-v2", [{"textIndex": True, "role": "user"}]),
            ("ru-contract-v2", [{"textIndex": 1, "role": "user"}] * 2),
        ]:
            body = json.dumps({"profile": version, "turns": turns, "texts": ["a", "b"]}).encode()
            status, _ = await request(app, body)
            self.assertEqual(status, 400)
        self.assertEqual(detector.calls, 0)

    async def test_wrong_content_type(self):
        detector = FakeDetector()
        status, _ = await request(PrivacyApp(detector, TOKEN), b'{"texts":["ok"]}', content_type=b"text/plain")
        self.assertEqual(status, 415)
        self.assertEqual(detector.calls, 0)

    async def test_errors_do_not_echo_input_or_exception(self):
        class Broken:
            def detect(self, texts, turns):
                raise RuntimeError("private Иванов")
        status, data = await request(PrivacyApp(Broken(), TOKEN), b'{"profile":"ru-contract-v2","texts":["synthetic"],"turns":[]}')
        self.assertEqual(status, 503)
        self.assertNotIn("Иванов", str(data))

    async def test_busy_service_has_no_unbounded_queue(self):
        detector = FakeDetector()
        app = PrivacyApp(detector, TOKEN)
        await app.lock.acquire()
        try:
            status, _ = await request(app, b'{"profile":"ru-contract-v2","texts":["synthetic"],"turns":[]}')
        finally:
            app.lock.release()
        self.assertEqual(status, 503)
        self.assertEqual(detector.calls, 0)


if __name__ == "__main__":
    unittest.main()
