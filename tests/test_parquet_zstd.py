import tempfile
import unittest
from pathlib import Path

import duckdb

from ipcollect import parquet_export, store


class ParquetTests(unittest.TestCase):
    def test_family_and_rs(self):
        with tempfile.TemporaryDirectory() as d, duckdb.connect() as con:
            store.reset(con)
            con.execute("""
                INSERT INTO obs VALUES
                  ('192.0.2.0/24', 3221225984, 3221226239, 4, 24,
                   '100 200 200', '100 200', 3, 200, 'test', 2),
                  ('2001:db8::/32', 42540766411282592856903984951653826560,
                   42540766490510755371168322545197776895, 6, 32,
                   '100 200', '100 200', 2, 200, 'test', 1);
                INSERT INTO rs_obs VALUES ('192.0.2.0/24', '100 200 200', 'test', 300, 'IX')
            """)
            store.finalize(con)
            con.execute("""
                CREATE VIEW pgeo AS SELECT *, NULL AS origin_asns, NULL AS origin_npaths,
                    0 AS rpki, 0 AS irr, NULL AS origin_rpki, NULL AS origin_irr,
                    'ZZ' AS cc, NULL AS city, NULL AS province FROM prefix;
                CREATE VIEW rpki_status AS SELECT pid, origin_asn AS origin, 0 AS rpki FROM prefix;
                CREATE VIEW irr_status AS SELECT pid, origin_asn AS origin, 0 AS irr FROM prefix;
            """)
            for family in (4, 6):
                parquet_export._export_family(con, {}, Path(d), family, geo_on=False)
            parquet_export._export_rs(con, Path(d))
            for f in Path(d).rglob("*.parquet"):
                codecs = con.execute("SELECT DISTINCT compression FROM parquet_metadata(?)", [str(f)]).fetchall()
                self.assertEqual(codecs, [("ZSTD",)], f)
            self.assertEqual(con.execute(f"SELECT path_arr_raw FROM '{d}/paths/*.parquet'").fetchone(),
                             ([100, 200, 200],))
            self.assertEqual(con.execute(f"SELECT path_raw FROM '{d}/rs_paths/*.parquet'").fetchone(),
                             ("100 200 200",))
            self.assertEqual(con.execute(f"SELECT observed_peers FROM '{d}/pathsearch_v6/*.parquet'").fetchone(), (1,))

    def test_he_tier1_ipv6_only(self):
        with tempfile.TemporaryDirectory() as d, duckdb.connect() as con:
            con.execute("""CREATE TABLE prefix AS SELECT * FROM
                (VALUES (1, '192.0.2.0/24'), (2, '2001:db8::/32')) t(pid, prefix)""")
            for pid, folder in enumerate(("paths", "paths_v6"), 1):
                (Path(d) / folder).mkdir()
                con.execute(f"""COPY (SELECT {pid} AS pid,
                    unnest([[6939,10,11], [6939,{20 + pid},30], [174,40,50]]) AS path_arr)
                    TO '{d}/{folder}/test.parquet' (FORMAT PARQUET)""")
            self.assertTrue(parquet_export._build_asn_neigh(con, Path(d)))
            rows = con.execute(f"""SELECT asn, d, wd, v6_only FROM '{d}/asn_neigh/*.parquet'
                WHERE neighbor IN (11, 30, 50) ORDER BY asn""").fetchall()
            self.assertEqual(rows, [(10, 1, 1, False), (21, 0, 1, False),
                                    (22, 1, 0, True), (40, 2, 0, False)])
