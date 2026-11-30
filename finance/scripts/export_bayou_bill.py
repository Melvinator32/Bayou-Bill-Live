r"""Export the Bayou Bill tracker database into finance-platform ledger rows (SQL for D1).

Reads tracker.db READ-ONLY (it is never modified) and writes idempotent upsert statements:
one income row per Etsy order (gross receipts, estimated Etsy fees netted out), one refund
row per refunded order, and one COGS row per order from Printify costs. Re-running is safe:
rows are keyed by order id, so amounts and statuses update in place and nothing doubles.

Privacy: buyer names, addresses, SKUs and variations are NOT exported; only dates, amounts
and product titles.

Usage:
    python export_bayou_bill.py --db path/to/tracker.db --out bayou_bill.sql
"""
import argparse
import json
import sqlite3
import sys
from datetime import datetime, timezone
from decimal import Decimal, ROUND_HALF_UP

BUSINESS = "bayou-bill"
SOURCE = "bayou_bill"
ROWS_PER_STATEMENT = 60  # keeps each statement well under D1's 100 KB statement limit

TXN_COLS = ["id", "date", "business_id", "type", "counterparty", "counterparty_ref", "description", "category_id",
            "tax_category", "gross_cents", "fee_cents", "fee_category_id", "tax_cents", "discount_cents", "net_cents",
            "account_id", "payment_method", "source", "source_kind", "import_id", "external_id", "external_status",
            "business_purpose", "notes", "reconciliation_status", "matched_to", "excluded", "exclusion_reason",
            "review_flags", "allocation_id", "parent_id", "original_json", "updated_by"]


def cents(x):
    # Half-up to the cent after trimming float noise (2.8249999999 -> 2.825 -> 283).
    return int((Decimal(f"{float(x or 0):.6f}") * 100).quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def fee_model(conn):
    rows = dict(conn.execute("SELECT key, value FROM settings").fetchall())
    g = lambda k, d: float(rows.get(k) or d)
    pct = (g("transaction_fee_pct", 6.5) + g("processing_fee_pct", 3.0) + g("offsite_ads_pct", 0.0)) / 100.0
    return pct, g("listing_fee", 0.20), g("processing_fee_fixed", 0.25)


def build_rows(conn):
    pct, listing_fee, fixed = fee_model(conn)
    orders = conn.execute("""SELECT order_id, channel, sale_date, date_paid, order_shipping, order_sales_tax,
        order_discount, order_total, item_value, refund_total FROM etsy_orders""").fetchall()
    items = conn.execute("""
        SELECT i.order_id, i.item_name, i.quantity, i.item_total,
               c.unit_cost AS sku_unit, c.ship_cost AS sku_ship, lc.unit_cost AS lst_unit, lc.ship_cost AS lst_ship
        FROM etsy_items i
        LEFT JOIN sku_costs c ON c.sku = i.sku AND i.sku != ''
        LEFT JOIN listing_costs lc ON lc.listing_id != '' AND (lc.listing_id = i.listing_id OR lc.listing_id = i.sku)
    """).fetchall()
    by_order = {}
    for it in items:
        by_order.setdefault(it["order_id"], []).append(it)

    out = []
    for o in orders:
        oid = str(o["order_id"])
        channel = o["channel"] or "etsy"
        date = (o["date_paid"] or o["sale_date"] or "")[:10]
        if not date:
            continue
        lines = by_order.get(oid, [])
        titles = [l["item_name"] for l in lines if l["item_name"]]
        label = ", ".join(titles[:3]) + (f" +{len(titles) - 3} more" if len(titles) > 3 else "")
        item_revenue = sum(float(l["item_total"] or 0) for l in lines) or float(o["item_value"] or 0)
        units = sum(int(l["quantity"] or 1) for l in lines)
        # Etsy collects and remits sales tax as marketplace facilitator: never the seller's revenue.
        gross = cents(o["order_total"]) - cents(o["order_sales_tax"])
        # Same fee model as the tracker (analytics.py): % of item revenue + per-item listing fee + per-order fixed fee.
        fee = cents(item_revenue * pct + listing_fee * units + fixed)
        out.append({
            "id": f"bb-{channel}-{oid}", "date": date, "business_id": BUSINESS, "type": "income", "category_id": "sales",
            "counterparty": channel.capitalize(), "description": f"{channel.capitalize()} order: {label}"[:300],
            "gross_cents": gross, "fee_cents": fee, "fee_category_id": "marketplace_fees", "tax_cents": 0,
            "discount_cents": cents(o["order_discount"]), "net_cents": gross - fee, "account_id": "etsy",
            "payment_method": "marketplace", "source": SOURCE, "source_kind": "api",
            "external_id": f"{channel}:order:{oid}", "external_status": "PAID" if o["date_paid"] else "UNPAID",
            "excluded": 0 if o["date_paid"] else 1,
            "exclusion_reason": "" if o["date_paid"] else "Order not paid yet",
            "review_flags": "estimate", "notes": "Etsy fees are estimated from the tracker's fee model; reconcile to Etsy's monthly statement.",
            "original_json": json.dumps({"order_id": oid, "channel": channel, "sale_date": o["sale_date"], "order_total": o["order_total"],
                                         "sales_tax": o["order_sales_tax"], "shipping": o["order_shipping"], "item_value": o["item_value"],
                                         "units": units}),
            "updated_by": "bayou-bill-sync",
        })
        if (o["refund_total"] or 0) > 0:
            refund = cents(o["refund_total"])
            out.append({
                "id": f"bb-{channel}-{oid}-refund", "date": date, "business_id": BUSINESS, "type": "refund",
                "category_id": "returns_allowances", "counterparty": channel.capitalize(),
                "description": f"Refund: {label}"[:300], "gross_cents": -refund, "fee_cents": 0, "tax_cents": 0,
                "discount_cents": 0, "net_cents": -refund, "account_id": "etsy", "source": SOURCE, "source_kind": "api",
                "external_id": f"{channel}:refund:{oid}", "external_status": "REFUNDED", "excluded": 0,
                "review_flags": "estimate", "notes": "Refund dated to the order date; Etsy's data has no refund date.",
                "original_json": json.dumps({"order_id": oid, "refund_total": o["refund_total"]}), "updated_by": "bayou-bill-sync",
            })
        cost, unmapped = 0, 0
        for l in lines:
            qty = int(l["quantity"] or 1)
            if l["sku_unit"] is not None:
                cost += cents(((l["sku_unit"] or 0) + (l["sku_ship"] or 0)) * qty)
            elif l["lst_unit"] is not None:
                cost += cents(((l["lst_unit"] or 0) + (l["lst_ship"] or 0)) * qty)
            else:
                unmapped += qty
        if cost or unmapped:
            out.append({
                "id": f"bb-{channel}-{oid}-cogs", "date": date, "business_id": BUSINESS, "type": "cogs",
                "category_id": "cogs_product", "counterparty": "Printify",
                "description": f"Printify production and shipping: {label}"[:300], "gross_cents": -cost, "fee_cents": 0,
                "tax_cents": 0, "discount_cents": 0, "net_cents": -cost, "source": SOURCE, "source_kind": "api",
                "external_id": f"{channel}:cogs:{oid}", "external_status": "PAID" if o["date_paid"] else "UNPAID",
                "excluded": 0 if o["date_paid"] else 1,
                "exclusion_reason": "" if o["date_paid"] else "Order not paid yet",
                "review_flags": "review" if unmapped else "",
                "notes": f"{unmapped} unit(s) had no Printify cost; add the cost in the tracker or enter it here." if unmapped else "",
                "original_json": json.dumps({"order_id": oid, "cost_cents": cost, "unmapped_units": unmapped}),
                "updated_by": "bayou-bill-sync",
            })
    return out


def sql_str(s):
    return "'" + s.replace("'", "''") + "'"


def upsert_sql(rows):
    select = ", ".join(f"json_extract(value, '$.{c}')" for c in TXN_COLS)
    payload = json.dumps([{**{"reconciliation_status": "unreconciled", "excluded": 0, "fee_cents": 0, "tax_cents": 0, "discount_cents": 0, "exclusion_reason": "",
                              "review_flags": "", "business_purpose": "", "notes": "", "payment_method": "",
                              "counterparty": "", "description": ""}, **r} for r in rows], separators=(",", ":"))
    # Same upsert as the Worker's upsertTransactionsStatement: provider amounts/status update, app edits are kept.
    return f"""INSERT INTO transactions ({", ".join(TXN_COLS)})
SELECT {select} FROM json_each({sql_str(payload)}) WHERE 1
ON CONFLICT(source, external_id) WHERE external_id IS NOT NULL DO UPDATE SET
  date = excluded.date, gross_cents = excluded.gross_cents, fee_cents = excluded.fee_cents, tax_cents = excluded.tax_cents,
  discount_cents = excluded.discount_cents, net_cents = excluded.net_cents, external_status = excluded.external_status,
  excluded = CASE WHEN transactions.reconciliation_status = 'excluded' THEN transactions.excluded ELSE excluded.excluded END,
  exclusion_reason = CASE WHEN transactions.reconciliation_status = 'excluded' THEN transactions.exclusion_reason ELSE excluded.exclusion_reason END,
  review_flags = CASE WHEN transactions.updated_by LIKE '%@%' THEN transactions.review_flags ELSE excluded.review_flags END,
  notes = CASE WHEN transactions.updated_by LIKE '%@%' THEN transactions.notes ELSE excluded.notes END,
  updated_by = CASE WHEN transactions.updated_by LIKE '%@%' THEN transactions.updated_by ELSE excluded.updated_by END,
  updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now')
WHERE transactions.gross_cents IS NOT excluded.gross_cents OR transactions.fee_cents IS NOT excluded.fee_cents
   OR transactions.net_cents IS NOT excluded.net_cents OR transactions.external_status IS NOT excluded.external_status
   OR transactions.date IS NOT excluded.date OR transactions.excluded IS NOT excluded.excluded
   OR (transactions.updated_by NOT LIKE '%@%' AND (transactions.review_flags IS NOT excluded.review_flags OR transactions.notes IS NOT excluded.notes));"""


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--db", required=True)
    ap.add_argument("--out", required=True)
    args = ap.parse_args(argv)
    conn = sqlite3.connect(f"file:{args.db}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    rows = build_rows(conn)
    conn.close()
    now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    stats = {"rows": len(rows), "orders": sum(1 for r in rows if r["type"] == "income"),
             "refunds": sum(1 for r in rows if r["type"] == "refund"), "cogs": sum(1 for r in rows if r["type"] == "cogs")}
    with open(args.out, "w", encoding="utf-8") as f:
        for i in range(0, len(rows), ROWS_PER_STATEMENT):
            f.write(upsert_sql(rows[i:i + ROWS_PER_STATEMENT]) + "\n")
        f.write(f"INSERT INTO sync_runs (integration_id, kind, started_at, finished_at, status, stats) VALUES "
                f"('bayou_bill', 'ingest', '{now}', '{now}', 'ok', {sql_str(json.dumps(stats))});\n")
        f.write(f"UPDATE integrations SET status = 'ok', last_attempt_at = '{now}', last_success_at = '{now}', last_error = NULL, "
                f"updated_at = '{now}' WHERE id = 'bayou_bill';\n")
    print(f"Wrote {args.out}: {stats}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
