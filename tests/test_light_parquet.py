"""Exercise the browser reader against Zstd files written by DuckDB."""
import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

import duckdb

WEB = Path(__file__).resolve().parents[1] / "ipcollect/web"


@unittest.skipUnless(shutil.which("node") and (WEB / "node_modules/hyparquet").exists(),
                     "requires Node and web dependencies")
class LightParquetTests(unittest.TestCase):
    def test_reader(self):
        with tempfile.TemporaryDirectory() as tmp, duckdb.connect() as con:
            root = Path(tmp)
            for part in range(2):
                con.execute(f"""
                    COPY (SELECT i::BIGINT AS pid, (i // 3)::BIGINT AS asn,
                          [100::BIGINT, i, i] AS path_arr_raw,
                          CASE WHEN i % 2 = 0 THEN [100::BIGINT, i] END AS origin_asns
                          FROM range({part * 4096}, {(part + 1) * 4096}) t(i)
                          ORDER BY i)
                    TO '{root}/{part}.parquet' (FORMAT PARQUET, COMPRESSION ZSTD, ROW_GROUP_SIZE 2048)
                """)
            # Adjacent /128s have identical DOUBLE bounds.
            base = int("20010db8000000000000000000000000", 16)
            con.execute(f"""
                COPY (SELECT '2001:db8::' || i || '/128' AS prefix,
                      ({base} + i)::DOUBLE AS ip_start, ({base} + i)::DOUBLE AS ip_end
                      FROM range(1, 4) t(i))
                TO '{root}/v6.parquet' (FORMAT PARQUET, COMPRESSION ZSTD)
            """)
            script = """
                import { readFileSync } from 'node:fs'
                import { readRows } from './src/lib/parquet-reader.js'
                import { ip6Range } from './src/lib/ip.js'
                const file = name => new Uint8Array(readFileSync(process.argv[1] + '/' + name + '.parquet')).buffer
                const find = async value => (await Promise.all([0,1].map(i => readRows(file(i),
                  { key: 'asn', value, columns: ['pid', 'path_arr_raw', 'origin_asns'] })))).flat()
                const v6 = await readRows(file('v6'), { range: ip6Range('2001:db8::2'), columns: ['prefix'] })
                console.log(JSON.stringify([await find(682), await find(1365), await find(9000), await find([682, 1365]),
                  v6.map(x => x.prefix)], (_, x) => typeof x === 'bigint' ? Number(x) : x))
            """
            actual = subprocess.check_output(["node", "--input-type=module", "-e", script, tmp],
                                             cwd=WEB, text=True)
            expected = []
            for asn in (682, 1365, 9000):
                rows = con.execute("""
                    SELECT pid, path_arr_raw, origin_asns FROM read_parquet(?)
                    WHERE asn=? ORDER BY pid
                """, [str(root / "[01].parquet"), asn]).fetchall()
                expected.append([dict(zip(("pid", "path_arr_raw", "origin_asns"), row)) for row in rows])
            expected.append(expected[0] + expected[1])
            self.assertEqual(json.loads(actual), expected + [["2001:db8::2/128"]])
