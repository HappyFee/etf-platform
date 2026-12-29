import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location("broker", Path(__file__).parents[1] / "scripts/check-broker.py")
broker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(broker)


class BrokerReconciliation(unittest.TestCase):
    def setUp(self):
        common = dict(mode="manual", business_day="2026-01-05", occurred_at="2026-01-05T08:00:00Z")
        fill = dict(fill_id="01", kind="buy", symbol="510300", quantity=1000, price="2.001", fee="5.00")
        end = dict(cash="7994.00", positions={"510300": 1000}, receivables={"510300": "50"}, equity="10045")
        self.statement = dict(end, business_day=common["business_day"], fills=[fill])
        self.events = [dict(common, **fill, seq=1), dict(common, seq=2, kind="accrue"),
                       dict(common, **end, seq=3, kind="reconcile")]

    def test_matches_at_cent_and_share_precision(self):
        self.assertEqual(broker.reconcile(self.events, self.statement)["fills"], 1)

    def test_same_nav_does_not_hide_wrong_fills(self):
        fill = self.statement["fills"][0]
        for override in (dict(fills=[]), dict(fills=[fill, fill]), dict(fills=[dict(fill, price="2.002")]),
                         dict(cash="7994.01"), dict(positions={"510300": 999}), dict(receivables={}),
                         dict(equity=10044), dict(cash="NaN")):
            with self.subTest(fields=list(override)), self.assertRaises(ValueError):
                broker.reconcile(self.events, {**self.statement, **override})

    def test_reversal_omits_reversed_fill_and_missing_events_block(self):
        reversal = dict(self.events[1], kind="reverse", reversal_seq=1)
        self.events[1] = reversal
        self.assertEqual(broker.reconcile(self.events, dict(self.statement, fills=[]))["fills"], 0)
        for rows in ([], self.events[1:], self.events[::2], self.events[:-1],
                     [*self.events[:-1], dict(self.events[-1], mode="paper")]):
            with self.assertRaises(ValueError):
                broker.reconcile(rows, self.statement)
