import csv
import shutil
import sqlite3
from pathlib import Path
from typing import Optional

from config import DATABASE_PATH
from models import Category, Note
from security import classify_sensitive_fields, safe_summary


DEFAULT_CATEGORY = "Sin categoría"

SCHEMA = """
CREATE TABLE IF NOT EXISTS categories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    category_id INTEGER,
    is_favorite INTEGER NOT NULL DEFAULT 0 CHECK (is_favorite IN (0,1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY(category_id) REFERENCES categories(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_notes_title ON notes(title);
CREATE INDEX IF NOT EXISTS idx_notes_category ON notes(category_id);
"""


class Database:
    def __init__(self, path: Optional[Path] = None):
        self.path = Path(path or DATABASE_PATH)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.connection = sqlite3.connect(self.path)
        self.connection.row_factory = sqlite3.Row
        self.connection.execute("PRAGMA foreign_keys = ON")
        self.connection.executescript(SCHEMA)
        self.connection.commit()
        self.ensure_default_category()

    def close(self):
        self.connection.close()

    def ensure_default_category(self):
        self.connection.execute(
            "INSERT OR IGNORE INTO categories(name) VALUES (?)", (DEFAULT_CATEGORY,)
        )
        self.default_category_id = self.connection.execute(
            "SELECT id FROM categories WHERE name = ?", (DEFAULT_CATEGORY,)
        ).fetchone()["id"]
        # Repara notas que versiones anteriores dejaron sin ninguna categoría.
        self.connection.execute(
            "UPDATE notes SET category_id = ? WHERE category_id IS NULL",
            (self.default_category_id,),
        )
        self.connection.commit()

    def create_category(self, name: str) -> int:
        name = name.strip()
        if not name:
            raise ValueError("El nombre de la categoría no puede estar vacío.")
        cur = self.connection.execute(
            "INSERT INTO categories(name) VALUES (?)", (name,)
        )
        self.connection.commit()
        return cur.lastrowid

    def list_categories(self):
        rows = self.connection.execute(
            "SELECT id, name FROM categories ORDER BY name COLLATE NOCASE"
        ).fetchall()
        return [Category(row["id"], row["name"]) for row in rows]

    def rename_category(self, category_id: int, name: str):
        name = name.strip()
        if not name:
            raise ValueError("El nombre de la categoría no puede estar vacío.")
        self.connection.execute(
            "UPDATE categories SET name = ? WHERE id = ?", (name, category_id)
        )
        self.connection.commit()

    def delete_category(self, category_id: int):
        if category_id == self.default_category_id:
            raise ValueError("La categoría predeterminada no puede eliminarse.")
        with self.connection:
            self.connection.execute(
                "UPDATE notes SET category_id = ? WHERE category_id = ?",
                (self.default_category_id, category_id),
            )
            self.connection.execute("DELETE FROM categories WHERE id = ?", (category_id,))

    def create_note(self, title: str, content: str, category_id: Optional[int], is_favorite: bool = False):
        title = title.strip()
        if not title:
            raise ValueError("El título no puede estar vacío.")
        cur = self.connection.execute(
            """INSERT INTO notes(title, content, category_id, is_favorite, created_at, updated_at)
               VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))""",
            (title, content, category_id or self.default_category_id, int(is_favorite)),
        )
        self.connection.commit()
        return cur.lastrowid

    def get_note(self, note_id: int):
        row = self.connection.execute("SELECT * FROM notes WHERE id = ?", (note_id,)).fetchone()
        return self._note(row) if row else None

    def list_notes(self, category_id: Optional[int] = None, favorites_only: bool = False, query: str = ""):
        clauses = []
        params = []
        if category_id is not None:
            clauses.append("n.category_id = ?")
            params.append(category_id)
        if favorites_only:
            clauses.append("n.is_favorite = 1")
        if query.strip():
            clauses.append("(n.title LIKE ? OR n.content LIKE ? OR c.name LIKE ?)")
            pattern = f"%{query.strip()}%"
            params.extend([pattern, pattern, pattern])
        sql = """SELECT n.*, c.name AS category_name FROM notes n
                 LEFT JOIN categories c ON c.id = n.category_id"""
        if clauses:
            sql += " WHERE " + " AND ".join(clauses)
        sql += " ORDER BY n.updated_at DESC"
        return [dict(row) for row in self.connection.execute(sql, params).fetchall()]

    def update_note(self, note_id: int, title: str, content: str, category_id: Optional[int], is_favorite: bool):
        title = title.strip()
        if not title:
            raise ValueError("El título no puede estar vacío.")
        self.connection.execute(
            """UPDATE notes SET title=?, content=?, category_id=?, is_favorite=?,
               updated_at=datetime('now') WHERE id=?""",
            (title, content, category_id or self.default_category_id, int(is_favorite), note_id),
        )
        self.connection.commit()

    def delete_note(self, note_id: int):
        self.connection.execute("DELETE FROM notes WHERE id = ?", (note_id,))
        self.connection.commit()

    def toggle_favorite(self, note_id: int):
        self.connection.execute(
            "UPDATE notes SET is_favorite = 1 - is_favorite, updated_at=datetime('now') WHERE id=?",
            (note_id,),
        )
        self.connection.commit()

    def search_notes(self, query: str):
        return self.list_notes(query=query)

    def _note(self, row):
        return Note(row["id"], row["title"], row["content"], row["category_id"],
                    bool(row["is_favorite"]), row["created_at"], row["updated_at"])


def migrate_csv(csv_path: Path, db: Database):
    csv_path = Path(csv_path)
    if not csv_path.exists():
        raise FileNotFoundError("No se encontró el archivo CSV.")
    backup = csv_path.with_suffix(csv_path.suffix + ".backup")
    shutil.copy2(csv_path, backup)
    required = {"ID", "Option"}
    total = imported = skipped_sensitive = skipped_duplicate = 0
    # Una sola transacción: si algo falla, no queda una importación a medias.
    with csv_path.open("r", newline="", encoding="utf-8-sig") as handle, db.connection:
        reader = csv.DictReader(handle)
        if not reader.fieldnames or not required.issubset(set(reader.fieldnames)):
            raise ValueError("Encabezados CSV inválidos.")
        seen = set()
        categories = {c.name: c.id for c in db.list_categories()}
        existing = {tuple(row) for row in db.connection.execute(
            "SELECT title, content, category_id FROM notes")}
        for row in reader:
            total += 1
            if classify_sensitive_fields(row):
                skipped_sensitive += 1
                continue
            signature = tuple((key, value) for key, value in sorted(row.items()))
            if signature in seen:
                skipped_duplicate += 1
                continue
            seen.add(signature)
            option = (row.get("Option") or "").strip() or DEFAULT_CATEGORY
            title = ((row.get("note1") or "").strip() or (row.get("ID") or "").strip() or option)[:200]
            content_parts = [row.get(key, "") for key in reader.fieldnames if key not in ("ID", "Option", "note1")]
            content = "\n".join(part for part in content_parts if part)
            if (title, content, categories.get(option)) in existing:
                skipped_duplicate += 1
                continue
            if option not in categories:
                categories[option] = db.connection.execute(
                    "INSERT INTO categories(name) VALUES (?)", (option,)
                ).lastrowid
            db.connection.execute(
                """INSERT INTO notes(title, content, category_id, created_at, updated_at)
                   VALUES (?, ?, ?, datetime('now'), datetime('now'))""",
                (title, content, categories[option]),
            )
            imported += 1
    return safe_summary(total, imported, skipped_sensitive, skipped_duplicate), backup
