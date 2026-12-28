"""Exporta las notas de Danotes a un JSON que la versión web puede importar.

Solo lee la base de datos. Uso: python export_json.py [--db RUTA] [--output CARPETA]
"""
import argparse
import json
import sqlite3
import sys
import uuid
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path

from config import DATABASE_PATH
from database import DEFAULT_CATEGORY

DEFAULT_CATEGORY_ID = "sin-categoria"  # Igual que en docs/logic.js
NAMESPACE = uuid.UUID("5b0f6a3e-6f0c-4c55-9d0e-0d6b1f7a2c11")


def stable_id(*parts) -> str:
    """El mismo registro produce siempre el mismo id: repetir la importación no duplica."""
    return str(uuid.uuid5(NAMESPACE, json.dumps(parts, ensure_ascii=False)))


def to_iso(value: str) -> str:
    """SQLite guarda «AAAA-MM-DD HH:MM:SS» en UTC."""
    date = datetime.fromisoformat(value).replace(tzinfo=timezone.utc)
    return date.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def build_backup(database: Path) -> dict:
    database = Path(database)
    if not database.is_file():
        raise FileNotFoundError(f"No existe la base de datos: {database}")
    with closing(sqlite3.connect(f"{database.resolve().as_uri()}?mode=ro", uri=True)) as connection:
        connection.row_factory = sqlite3.Row
        connection.execute("BEGIN")  # Ambas lecturas ven el mismo estado.
        categories = connection.execute("SELECT id, name FROM categories ORDER BY id").fetchall()
        notes = connection.execute("SELECT * FROM notes ORDER BY id").fetchall()
    ids = {row["id"]: DEFAULT_CATEGORY_ID if row["name"] == DEFAULT_CATEGORY
           else stable_id("category", row["name"]) for row in categories}
    return {
        "format": "danotes",
        "version": 1,
        "exportedAt": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        "categories": [{"id": ids[row["id"]], "name": row["name"]} for row in categories],
        "notes": [{
            "id": stable_id("note", row["id"], row["created_at"]),
            "title": row["title"],
            "content": row["content"],
            "categoryId": ids.get(row["category_id"]),
            "isFavorite": bool(row["is_favorite"]),
            "createdAt": to_iso(row["created_at"]),
            "updatedAt": to_iso(row["updated_at"]),
        } for row in notes],
    }


def write_backup(backup: dict, folder: Path) -> Path:
    """Guarda la copia sin sobrescribir ningún archivo."""
    text = json.dumps(backup, ensure_ascii=False, indent=2)
    name = f"danotes-{datetime.now():%Y-%m-%d}"
    number = 1
    while True:
        target = Path(folder) / (f"{name}.json" if number == 1 else f"{name}-{number}.json")
        try:
            with target.open("x", encoding="utf-8") as handle:
                handle.write(text)
            return target
        except FileExistsError:
            number += 1


def main(arguments=None) -> int:
    parser = argparse.ArgumentParser(description="Exporta las notas de Danotes para la versión web.")
    parser.add_argument("--db", type=Path, default=DATABASE_PATH, help="base de datos que se va a leer")
    parser.add_argument("--output", type=Path, default=Path.home() / "Downloads",
                        help="carpeta de destino (por defecto, Descargas)")
    options = parser.parse_args(arguments)
    if not options.output.is_dir():
        print(f"No existe la carpeta de destino: {options.output}. Indica otra con --output.", file=sys.stderr)
        return 1
    try:
        backup = build_backup(options.db)
        target = write_backup(backup, options.output)
    except (OSError, ValueError, sqlite3.Error) as error:
        print(f"No fue posible exportar: {error}", file=sys.stderr)
        return 1
    print(f"Notas exportadas: {len(backup['notes'])}")
    print(f"Archivo: {target}")
    print("Contiene tus notas sin cifrar: no lo subas a GitHub.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
