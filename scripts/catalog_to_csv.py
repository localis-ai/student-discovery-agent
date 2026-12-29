"""Turn the career catalogue Markdown into the CSV the Studio importer reads (FR-CAR-01, FR-KNW-12).

Usage: python3 scripts/catalog_to_csv.py infra/local-releases/catalog
Writes import.csv next to the files. One file per entry: a front matter block of `field: value` lines (lists
separated by ';'), then the Markdown body whose first `# ` line is the title. After the import the knowledge base is
the source of truth: edit entries in Studio.
"""
import csv
import sys
from pathlib import Path

# Create these fields in the knowledge base with exactly these names and types (names and types cannot change).
FIELDS = (
    ("entry_type", "string"),
    ("entry_id", "string"),
    ("parent_ids", "string_list"),
    ("display_name", "string"),
    ("aliases", "string_list"),
    ("house_ids", "string_list"),
    ("ihrd_offered", "string"),
    ("related_major_ids", "string_list"),
    ("sort_order", "number"),
)
FIELD_NAMES = tuple(name for name, _ in FIELDS)
CSV_COLUMNS = ("document_id", "title", "body", "source_url", *FIELD_NAMES)


def parse_entry(text: str) -> dict[str, str]:
    """One catalogue file as a CSV row."""
    parts = text.split("---\n", 2)
    if len(parts) != 3 or parts[0]:
        raise ValueError("expected a '---' front matter block at the top")
    meta = {}
    for line in parts[1].splitlines():
        name, separator, value = line.partition(":")
        if not separator or name not in FIELD_NAMES:
            raise ValueError(f"unknown front matter line: {line!r}")
        meta[name] = value.strip()
    body = parts[2].strip()
    if not body.startswith("# "):
        raise ValueError("the body must start with a '# ' title")
    if not meta.get("entry_id"):
        raise ValueError("entry_id is required")
    title = body.splitlines()[0][2:].strip()
    return {"document_id": meta["entry_id"], "title": title, "body": body, "source_url": "", **meta}


def write_catalog_csv(folder: Path) -> int:
    rows = []
    for path in sorted(folder.glob("*.md")):
        try:
            rows.append(parse_entry(path.read_text(encoding="utf-8")))
        except ValueError as error:
            raise ValueError(f"{path.name}: {error}") from error
    with (folder / "import.csv").open("w", encoding="utf-8", newline="") as handle:
        writer = csv.DictWriter(handle, CSV_COLUMNS, lineterminator="\n", restval="")
        writer.writeheader()
        writer.writerows(rows)
    return len(rows)


if __name__ == "__main__":
    print(f"rows={write_catalog_csv(Path(sys.argv[1]))}")
