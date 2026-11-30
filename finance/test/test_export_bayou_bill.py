"""Tests for the Bayou Bill -> finance ledger export (uses the tracker's own schema)."""
import json
import sqlite3
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "scripts"))
sys.path.insert(0, str(HERE.parent.parent / "etsy-printify-tracker"))

import export_bayou_bill as ex  # noqa: E402
import database  # noqa: E402


def make_db(tmp_path):
    db = tmp_path / "tracker.db"
    database.DB_PATH = str(db)
    database.init_db()
    conn = sqlite3.connect(db)
    conn.execute("""INSERT INTO etsy_orders (order_id, sale_date, buyer, order_shipping, order_sales_tax, order_discount,
        order_total, date_paid, item_value, refund_total) VALUES
        ('1001', '2026-03-02', 'Jane Buyer', 5.00, 2.10, 0, 32.10, '2026-03-02', 25.00, 0),
        ('1002', '2026-03-05', 'Pat O''Brien', 0, 0, 0, 18.00, '2026-03-05', 18.00, 18.00),
        ('1003', '2026-03-09', 'Unpaid Person', 0, 0, 0, 10.00, '', 10.00, 0)""")
    conn.execute("""INSERT INTO etsy_items (transaction_id, order_id, listing_id, sku, item_name, quantity, price, item_total, sale_date) VALUES
        ('t1', '1001', 'L1', 'HAT-1', 'Bayou Hat', 1, 25.00, 25.00, '2026-03-02'),
        ('t2', '1002', 'L2', '', 'Sticker; "Gator"', 2, 9.00, 18.00, '2026-03-05'),
        ('t3', '1003', 'L9', '', 'Mystery', 1, 10.00, 10.00, '2026-03-09')""")
    conn.execute("INSERT INTO sku_costs (sku, unit_cost, ship_cost) VALUES ('HAT-1', 11.50, 4.75)")
    conn.execute("INSERT INTO listing_costs (listing_id, unit_cost, ship_cost) VALUES ('L2', 1.20, 0)")
    conn.commit()
    conn.close()
    return db


def test_rows(tmp_path):
    db = make_db(tmp_path)
    conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    rows = {r["external_id"]: r for r in ex.build_rows(conn)}
    inc = rows["etsy:order:1001"]
    assert inc["gross_cents"] == 3000          # total 32.10 less 2.10 sales tax Etsy remits
    assert inc["tax_cents"] == 0
    # fee model 6.5% + 3% of 25.00 + 0.20 listing + 0.25 fixed = 2.375 + 0.45 = 2.825 -> 2.83
    assert inc["fee_cents"] == 283
    assert inc["net_cents"] == 3000 - 283
    assert rows["etsy:cogs:1001"]["gross_cents"] == -1625
    assert rows["etsy:cogs:1002"]["gross_cents"] == -240
    assert rows["etsy:refund:1002"]["gross_cents"] == -1800
    assert rows["etsy:order:1003"]["excluded"] == 1   # unpaid orders never count
    assert rows["etsy:cogs:1003"]["review_flags"] == "review"
    blob = json.dumps(list(rows.values()))
    assert "Jane Buyer" not in blob and "Brien" not in blob   # no buyer names leave the tracker


def test_sql_file(tmp_path):
    db = make_db(tmp_path)
    out = tmp_path / "out.sql"
    assert ex.main(["--db", str(db), "--out", str(out)]) == 0
    sql = out.read_text()
    assert "ON CONFLICT(source, external_id)" in sql
    assert "Jane Buyer" not in sql
    # the tracker database must be untouched (opened read-only)
    conn = sqlite3.connect(db)
    assert conn.execute("SELECT COUNT(*) FROM etsy_orders").fetchone()[0] == 3
