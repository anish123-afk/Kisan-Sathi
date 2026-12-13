#!/usr/bin/env python3
"""
Dummy demo: read a farmer's crop from the `farmer_profiles` table in memory.db,
ask data.gov.in (Agmarknet) for mandi prices of that crop, and print the JSON
that the get_mandi_prices tool would hand to the agent.

  python get_mandi_prices_demo.py                  # mock data if no API key is set
  DATA_GOV_IN_API_KEY=xxxx python get_mandi_prices_demo.py   # live call
  python get_mandi_prices_demo.py --offline        # force mock data
  python get_mandi_prices_demo.py --farmer-id 2 --db path/to/memory.db

The API key is read from the environment and is never printed.
"""
import argparse
import json
import os
import re
import sqlite3
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

RESOURCE_ID = "9ef84268-d588-465a-a308-a864a43d0070"  # Agmarknet daily mandi prices
BASE_URL = f"https://api.data.gov.in/resource/{RESOURCE_ID}"
IST = ZoneInfo("Asia/Kolkata")
CROP_COLUMNS = ("crop", "crop_name", "primary_crop", "main_crop", "crops")
LIMIT = 10


# --------------------------------------------------------------------------
# 1. Read the crop from memory.db
# --------------------------------------------------------------------------
def create_demo_db(path):
    """Only used when the real memory.db has no farmer_profiles table."""
    con = sqlite3.connect(path)
    con.execute(
        "CREATE TABLE IF NOT EXISTS farmer_profiles ("
        "id INTEGER PRIMARY KEY, name TEXT, village TEXT, district TEXT, state TEXT, crop TEXT)"
    )
    con.execute("DELETE FROM farmer_profiles")
    con.execute(
        "INSERT INTO farmer_profiles (name, village, district, state, crop) "
        "VALUES ('Ramesh Patil', 'Example Village', 'Nashik', 'Maharashtra', 'tomato')"
    )
    con.commit()
    con.close()


def read_farmer(db_path, farmer_id=None):
    """Return (farmer_row_as_dict, crop, all_crops, db_used)."""
    db_used = db_path
    con = sqlite3.connect(db_path)
    con.row_factory = sqlite3.Row
    cols = [r["name"] for r in con.execute("PRAGMA table_info(farmer_profiles)")]
    if not cols:
        con.close()
        db_used = "demo_memory.db"
        print(f"[demo] No farmer_profiles table in {db_path}; using {db_used} with a dummy farmer.",
              file=sys.stderr)
        create_demo_db(db_used)
        con = sqlite3.connect(db_used)
        con.row_factory = sqlite3.Row
        cols = [r["name"] for r in con.execute("PRAGMA table_info(farmer_profiles)")]

    crop_col = next((c for c in CROP_COLUMNS if c in cols), None)
    if not crop_col:
        con.close()
        sys.exit(f"farmer_profiles has no crop column. Columns found: {cols}. "
                 f"Edit CROP_COLUMNS at the top of this file.")

    if farmer_id is not None:
        row = con.execute("SELECT * FROM farmer_profiles WHERE rowid = ?", (farmer_id,)).fetchone()
    else:
        row = con.execute("SELECT * FROM farmer_profiles LIMIT 1").fetchone()
    con.close()
    if row is None:
        sys.exit("No farmer found in farmer_profiles.")

    farmer = dict(row)
    raw = str(farmer.get(crop_col) or "").strip()
    crops = [c.strip() for c in re.split(r"[,/;]", raw) if c.strip()]
    if not crops:
        sys.exit("This farmer has no crop saved.")
    return farmer, crops[0], crops, db_used


# --------------------------------------------------------------------------
# 2. Get the raw API response (live or mock)
# --------------------------------------------------------------------------
def fetch_live(api_key, crop, limit):
    params = {
        "api-key": api_key,
        "format": "json",
        "limit": str(limit),
        "filters[commodity]": crop.strip().title(),
    }
    url = BASE_URL + "?" + urllib.parse.urlencode(params)
    req = urllib.request.Request(url, headers={"User-Agent": "farmer-agent-demo/0.1"})
    with urllib.request.urlopen(req, timeout=10) as resp:
        return json.load(resp)


def mock_response(crop, limit):
    """Dummy data in the same shape data.gov.in returns (prices as strings, dd/mm/yyyy)."""
    today = datetime.now(IST).date()

    def d(days_ago):
        return (today - timedelta(days=days_ago)).strftime("%d/%m/%Y")

    c = crop.strip().title()
    rows = [
        ("Maharashtra", "Nashik", "Nandgaon", "Hybrid", "FAQ", d(1), "1000", "1500", "1300"),
        ("Maharashtra", "Nashik", "Sahyadri", "Local", "FAQ", d(2), "900", "1600", "1150"),
        ("Maharashtra", "Pune", "Pune", "Other", "FAQ", d(3), "800", "1400", "1100"),
    ]
    records = [
        {
            "state": s, "district": di, "market": m, "commodity": c, "variety": v,
            "grade": g, "arrival_date": dt,
            "min_price": mn, "max_price": mx, "modal_price": md,
        }
        for (s, di, m, v, g, dt, mn, mx, md) in rows
    ][:limit]
    return {"total": len(records), "count": len(records), "limit": str(limit),
            "updated_date": d(1), "records": records}


# --------------------------------------------------------------------------
# 3. Normalise (same logic as the TypeScript tool)
# --------------------------------------------------------------------------
def to_number(v):
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def parse_date(raw):
    s = str(raw or "").strip()
    m = re.match(r"^(\d{2})/(\d{2})/(\d{4})$", s)
    if m:
        return f"{m.group(3)}-{m.group(2)}-{m.group(1)}"
    m = re.match(r"^(\d{4})-(\d{2})-(\d{2})", s)
    return f"{m.group(1)}-{m.group(2)}-{m.group(3)}" if m else None


def normalise(raw, crop, farmer, source, now):
    today = now.date()
    records = []
    for r in raw.get("records", []):
        iso = parse_date(r.get("arrival_date"))
        age = (today - datetime.strptime(iso, "%Y-%m-%d").date()).days if iso else None
        records.append({
            "source_type": "govt_portal",
            "state": r.get("state"),
            "district": r.get("district"),
            "market": r.get("market"),
            "commodity": r.get("commodity"),
            "variety": r.get("variety"),
            "grade": r.get("grade"),
            "arrival_date": iso,
            "age_days": age,
            "price_min": to_number(r.get("min_price")),
            "price_max": to_number(r.get("max_price")),
            "price_modal": to_number(r.get("modal_price")),
            "unit": "per_quintal",
        })
    records.sort(key=lambda x: x["arrival_date"] or "", reverse=True)

    out = {
        "status": "ok" if records else "no_records",
        "data_source": source,
        "farmer": {"name": farmer.get("name"), "district": farmer.get("district"),
                   "state": farmer.get("state")},
        "query": {"commodity": crop.strip().title(), "format": "json", "limit": LIMIT},
        "records": records,
        "total": int(to_number(raw.get("total"))) if to_number(raw.get("total")) is not None else None,
        "latest_arrival_date": next((r["arrival_date"] for r in records if r["arrival_date"]), None),
        "dataset_updated_at": raw.get("updated_date"),
        "fetched_at": now.isoformat(timespec="seconds"),
    }
    if not records:
        out["note"] = ("No records for this crop. The market may not have reported, or the "
                       "spelling differs. Do not invent a price.")
    return out


# --------------------------------------------------------------------------
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", default="memory.db")
    ap.add_argument("--farmer-id", type=int, default=None, help="rowid in farmer_profiles")
    ap.add_argument("--offline", action="store_true", help="force mock data")
    args = ap.parse_args()

    farmer, crop, crops, db_used = read_farmer(args.db, args.farmer_id)
    if len(crops) > 1:
        print(f"[demo] Farmer grows {crops}; querying the first: {crop}", file=sys.stderr)

    now = datetime.now(IST)
    api_key = os.environ.get("DATA_GOV_IN_API_KEY")

    if args.offline or not api_key:
        if not args.offline:
            print("[demo] DATA_GOV_IN_API_KEY not set -> using MOCK data.", file=sys.stderr)
        raw, source = mock_response(crop, LIMIT), "MOCK (dummy data, not real prices)"
    else:
        try:
            raw, source = fetch_live(api_key, crop, LIMIT), "data.gov.in (live)"
        except urllib.error.HTTPError as e:
            sys.exit(f"data.gov.in returned HTTP {e.code}")
        except (urllib.error.URLError, TimeoutError) as e:
            sys.exit(f"Network error: {e}")

    print(json.dumps(normalise(raw, crop, farmer, source, now), indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
