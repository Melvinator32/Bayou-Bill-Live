"""Printify: products deleted from the catalog still get costs from order history."""
import sqlite3

import database
from connectors.printify import PrintifyConnector


def _db(tmp_path):
    database.DB_PATH = str(tmp_path / "tracker.db")
    database.init_db()
    c = sqlite3.connect(database.DB_PATH)
    c.executemany("""INSERT INTO etsy_items (transaction_id, order_id, listing_id, sku, item_name, quantity, price, item_total, sale_date)
        VALUES (?,?,?,?,?,?,?,?,?)""", [
        ("t1", "1", "L1", "LIVE-SKU", "Bayou Hat", 1, 25, 25, "2026-01-01"),        # still in catalog
        ("t2", "2", "L2", "GONE-SKU", "BMFS Goat Tie Dye", 1, 30, 30, "2026-01-02"),  # deleted: match by SKU
        ("t3", "3", "L3", "", "BMFS Train Color", 1, 30, 30, "2026-01-03"),           # no SKU: match by title
        ("t4", "4", "L1", "OTHER-SIZE", "Bayou Hat", 1, 25, 25, "2026-01-04"),        # listing already costed
    ])
    c.commit(); c.close()


def test_order_history_fills_catalog_gaps(tmp_path, monkeypatch):
    _db(tmp_path)
    catalog = {"data": [{"title": "Bayou Hat", "external": {"id": "L1"},
                         "variants": [{"sku": "LIVE-SKU", "cost": 1150, "is_enabled": True}]}], "last_page": 1}
    orders = {"data": [
        {"status": "fulfilled", "total_shipping": 475, "line_items": [
            {"quantity": 1, "cost": 1300, "shipping_cost": 475, "metadata": {"sku": "GONE-SKU", "title": "BMFS Goat Tie Dye"}}]},
        {"status": "fulfilled", "total_shipping": 500, "line_items": [
            {"quantity": 1, "cost": 1400, "shipping_cost": 500, "metadata": {"sku": "OLD-VARIANT", "title": "BMFS Train Color"}}]},
        {"status": "fulfilled", "total_shipping": 475, "line_items": [
            {"quantity": 1, "cost": 9000, "shipping_cost": 475, "metadata": {"sku": "OTHER-SIZE", "title": "Bayou Hat"}}]},
        {"status": "canceled", "line_items": [
            {"quantity": 1, "cost": 9999, "metadata": {"sku": "GONE-SKU", "title": "BMFS Goat Tie Dye"}}]},
    ], "last_page": 1}

    def fake_get(self, path, settings, _attempts=4):
        if path.startswith("/shops.json"):
            return [{"id": 1, "title": "Shop"}]
        return catalog if "/products.json" in path else orders

    monkeypatch.setattr(PrintifyConnector, "_get", fake_get)
    PrintifyConnector().sync({"printify_token": "x", "printify_shop_id": "1"})

    c = sqlite3.connect(database.DB_PATH)
    sku = dict((r[0], (r[1], r[2])) for r in c.execute("SELECT sku, unit_cost, ship_cost FROM sku_costs"))
    lst = dict((r[0], (r[1], r[2])) for r in c.execute("SELECT listing_id, unit_cost, ship_cost FROM listing_costs"))
    assert sku["LIVE-SKU"][0] == 11.50          # catalog cost unchanged
    assert sku["GONE-SKU"] == (13.00, 4.75)     # from order history; canceled order ignored
    assert lst["L3"] == (14.00, 5.00)           # title match for the item with no SKU
    assert "OTHER-SIZE" not in sku              # its listing already has a catalog cost: untouched
