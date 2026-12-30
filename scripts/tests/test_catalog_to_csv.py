"""The committed career catalogue: CSV up to date, ids consistent, and it covers what the demo release suggests."""
import csv
import filecmp
import json
import shutil
from pathlib import Path

from catalog_to_csv import parse_entry, write_catalog_csv

REPO = Path(__file__).resolve().parents[2]
CATALOG = REPO / "infra/local-releases/catalog"
RELEASE = REPO / "infra/local-releases/experiences/exp_riasec.json"


def entries():
    return {path.stem: parse_entry(path.read_text(encoding="utf-8")) for path in CATALOG.glob("*.md")}


def test_file_name_is_the_entry_id_and_parents_exist():
    found = entries()
    for stem, row in found.items():
        assert row["entry_id"] == stem
        for parent in filter(None, row.get("parent_ids", "").split(";")):
            assert parent in found, f"{stem}: unknown parent {parent}"


def test_import_csv_is_up_to_date(tmp_path):
    copy = tmp_path / "catalog"
    shutil.copytree(CATALOG, copy)
    write_catalog_csv(copy)
    assert filecmp.cmp(copy / "import.csv", CATALOG / "import.csv", shallow=False), "run scripts/catalog_to_csv.py"
    with (CATALOG / "import.csv").open(encoding="utf-8", newline="") as handle:
        assert len(list(csv.DictReader(handle))) == len(entries())


def test_every_house_has_a_suggested_major_in_the_catalog():
    # The draft covers only some majors; a house without any would get an empty list.
    majors = {row["display_name"] for row in entries().values() if row["entry_type"] == "major"}
    for house in json.loads(RELEASE.read_text(encoding="utf-8"))["houses"]:
        assert majors & set(house["suggested_fields"]), house["name"]
