import csv
import os
import struct
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from ipcollect import mrt


def segment(*asns):
    return struct.pack(f"!BB{len(asns)}I", 2, len(asns), *asns)


class ParserTests(unittest.TestCase):
    def test_segments_and_truncated_tail(self):
        raw = segment(1, 1, 70000) + segment() + segment(42, 43)
        self.assertEqual(mrt._parse_as_path_value(raw), (1, 1, 70000, 42, 43))
        self.assertEqual(mrt._parse_as_path_value(raw[:-1]), (1, 1, 70000, 42))
        self.assertEqual(mrt._parse_as_path_value(b"\x02"), ())
        self.assertEqual(mrt._path_strings((1, 1, 2, 1)), ("1 1 2 1", "1 2 1"))

    def test_large_extended_length(self):
        raw = segment(*range(100))
        attrs = b"\x40\x01\x01\x00" + struct.pack("!BBH", 0x50, 2, len(raw)) + raw
        self.assertEqual(mrt._parse_attrs_aspath(attrs), tuple(range(100)))
        self.assertEqual(mrt._parse_attrs_aspath(b"\x50\x02\x01"), ())

    def test_addpath_and_regular(self):
        for addpath in (False, True):
            raw = segment(1234, 4567)
            attrs = struct.pack("!BBB", 0x40, 2, len(raw)) + raw
            entry = struct.pack("!H", 71) + bytes(8 if addpath else 4) + struct.pack("!H", len(attrs)) + attrs
            body = bytes(4) + b"\x18\xc0\x00\x02\x00\x02" + entry * 2
            self.assertEqual(mrt._parse_rib_body(body, addpath)[2], [(71, (1234, 4567))] * 2)
            self.assertEqual(mrt._parse_rib_body(body[:-len(entry)+1], addpath)[2], [(71, (1234, 4567))])

    def test_rs_weights_and_private_feeder(self):
        peer = {"asns": (65311, 4837, 4837, 1234), "peer_asn": 10, "peer_ip": "192.0.2.1"}
        record = {"paths": [peer, {**peer, "peer_ip": "192.0.2.2"}], "prefix": "192.0.2.0/24",
                  "family": 4, "plen": 24, "start": 3221225984, "end": 3221226239}
        with tempfile.TemporaryDirectory() as d, patch.dict(os.environ, IPC_DUCKDB_TMP=d), \
                patch.object(mrt, "iter_prefixes", return_value=[record]):
            for collector in (mrt.PRIVATE_COLLECTOR, "rrc03"):
                path, _, count = mrt._parse_to_csv("test", collector, None, None, {(10, "192.0.2.1"): "IX"})
                self.assertEqual(count, 1)
                with open(path, newline="") as f:
                    row = next(csv.reader(f))
                self.assertEqual(row[-1], "2")
                private = collector == mrt.PRIVATE_COLLECTOR
                self.assertEqual(row[5], ("" if private else "65311 ") + "4837 4837 1234")
                self.assertEqual(row[6], ("" if private else "65311 ") + "4837 1234")
                self.assertEqual(len(Path(path + ".rs").read_text().splitlines()), 0 if private else 1)
