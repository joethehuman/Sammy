"""Run from firmware/ with python -m unittest discover -s tests -p test_origin.py."""

import importlib.util
import os
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch

from sammy_origin import BINDING_PATH, checked_origin, require_origin

spec = importlib.util.spec_from_file_location(
    "provision", Path(__file__).resolve().parents[1] / "provision-voice.py"
)
provision = importlib.util.module_from_spec(spec)
spec.loader.exec_module(provision)

ORIGIN = "https://sammy.example.test:8443"


class OriginValidation(unittest.TestCase):
    def test_valid(self):
        for origin in (ORIGIN, "https://10.0.1.2", "https://xn--test-123.example",
                       "https://sammy.home:65535", "https://" + ("a" * 60 + ".") * 2 + "b" * 53):
            with self.subTest(origin=origin):
                self.assertEqual(checked_origin(origin), origin)
                self.assertEqual(provision.voice_origin(origin + BINDING_PATH), origin)

    def test_invalid(self):
        for origin in (None, "", "http://localhost", "https://", "https://a-.b",
                       "https://.a", "https://a.b.", "https://a..b", "https://a_b",
                       "https://a:b@host", "https://@host", "https://[::1]",
                       "https://999.999.10.1", "https://1.01.12.1", "https://127.1",
                       "https://host:0", "https://host:0001", "https://host:",
                       "https://host:65536", "https://EXAMPLE", "https://mé.test",
                       "https://" + "x" * 64, "https://" + ("a" * 60 + ".") * 2 + "b" * 54,
                       *(ORIGIN + suffix for suffix in (
                           "/", "/path", "?", "#", " ", ";", "\x00", "\n", "\\", '"', "$"
                       ))):
            with self.subTest(origin=origin):
                with self.assertRaises(ValueError):
                    checked_origin(origin)

    def test_each_build_requires_a_matching_explicit_host(self):
        with patch.dict(os.environ, {}, clear=True):
            with self.assertRaises(ValueError):
                require_origin(ORIGIN)
            os.environ["SAMMY_APP_ORIGIN"] = ORIGIN
            self.assertEqual(require_origin(ORIGIN), ORIGIN)
            with self.assertRaises(ValueError):
                require_origin("https://other.example.test")

    def test_provisioning_accepts_only_the_persisted_family_marker(self):
        for path in ("", "/api/voice", "/api/voice/live", "/api/voice/device",
                     BINDING_PATH + "/", BINDING_PATH + "?query"):
            with self.subTest(path=path), self.assertRaises(provision.ProvisionError):
                provision.voice_origin(ORIGIN + path)

    def test_wrong_board_fails_before_credentials_or_network(self):
        serial = SimpleNamespace(Serial=MagicMock(), SerialException=OSError)
        for action in ("pair", "set"):
            for response in ("https://other.example.test", "INVALID"):
                with self.subTest(action=action, response=response), \
                     patch.dict(sys.modules, {"serial": serial}), \
                     patch.object(sys, "argv", ["provision-voice.py", action, "fake", ORIGIN + BINDING_PATH]), \
                     patch.object(provision, "exchange", return_value=response) as exchange, \
                     patch.object(provision, "pair_device") as pair, \
                     patch.object(provision, "ask_wifi") as wifi, \
                     patch.object(provision, "load_token") as token:
                    with self.assertRaises(provision.ProvisionError):
                        provision.main()
                    self.assertEqual(exchange.call_count, 1)
                    self.assertEqual(exchange.call_args.args[1], "origin")
                    pair.assert_not_called()
                    wifi.assert_not_called()
                    token.assert_not_called()
