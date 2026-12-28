import contextlib
import io
import json
import tempfile
import unittest
from pathlib import Path

from database import Database
from export_json import build_backup, main


class ExportJsonTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.temp = Path(temp.name)
        self.path = self.temp / "con espacios.db"
        db = Database(self.path)
        category = db.create_category("Trabajo")
        note = db.create_note("Reunión", "línea 1\nlínea 2", category, True)
        db.create_note("Suelta", "", None)
        db.connection.execute(
            "UPDATE notes SET created_at='2026-01-02 03:04:05', updated_at='2026-02-03 04:05:06' WHERE id=?", (note,))
        db.connection.commit()
        db.close()

    def run_main(self, *arguments):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = main([str(a) for a in arguments])
        return code, out.getvalue() + err.getvalue()

    def test_preserves_data_and_does_not_change_database(self):
        before = self.path.read_bytes()
        backup = build_backup(self.path)
        self.assertEqual(self.path.read_bytes(), before)
        self.assertEqual((backup["format"], backup["version"]), ("danotes", 1))
        names = {c["id"]: c["name"] for c in backup["categories"]}
        first, second = backup["notes"]
        self.assertEqual(first["title"], "Reunión")
        self.assertEqual(first["content"], "línea 1\nlínea 2")
        self.assertIs(first["isFavorite"], True)
        self.assertEqual(names[first["categoryId"]], "Trabajo")
        self.assertEqual(first["createdAt"], "2026-01-02T03:04:05.000Z")
        self.assertEqual(first["updatedAt"], "2026-02-03T04:05:06.000Z")
        self.assertEqual(second["categoryId"], "sin-categoria")

    def test_ids_are_stable_and_unique(self):
        first, second = build_backup(self.path), build_backup(self.path)
        ids = [n["id"] for n in first["notes"]]
        self.assertEqual(ids, [n["id"] for n in second["notes"]])
        self.assertEqual(len(set(ids)), 2)
        self.assertEqual(first["categories"], second["categories"])

    def test_never_overwrites_nor_prints_notes(self):
        for _ in range(2):
            code, output = self.run_main("--db", self.path, "--output", self.temp)
            self.assertEqual(code, 0)
            self.assertNotIn("Reunión", output)
        files = list(self.temp.glob("danotes-*.json"))
        self.assertEqual(len(files), 2)
        self.assertEqual(len(json.loads(files[0].read_text(encoding="utf-8"))["notes"]), 2)

    def test_missing_database_is_not_created(self):
        missing = self.temp / "no.db"
        code, _ = self.run_main("--db", missing, "--output", self.temp)
        self.assertEqual(code, 1)
        self.assertFalse(missing.exists())


if __name__ == "__main__":
    unittest.main()
