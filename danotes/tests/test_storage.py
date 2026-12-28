import tempfile
import unittest
from pathlib import Path

from database import Database
from storage import backup_database, copy_legacy_database


class StorageTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.temp = Path(temp.name)

    def open(self, name):
        db = Database(self.temp / name)
        self.addCleanup(db.close)
        return db

    def test_legacy_copy_keeps_original_and_never_overwrites(self):
        legacy, target = self.temp / "old.db", self.temp / "new" / "danotes.db"
        db = self.open("old.db")
        db.create_note("Nota", "Contenido", None)
        before = legacy.read_bytes()
        self.assertTrue(copy_legacy_database(legacy, target))
        self.assertEqual(legacy.read_bytes(), before)
        self.assertEqual(self.open("new/danotes.db").list_notes()[0]["title"], "Nota")
        self.assertFalse(copy_legacy_database(legacy, target))

    def test_backup_skips_empty_and_rotates(self):
        db, folder = self.open("test.db"), self.temp / "backups"
        self.assertIsNone(backup_database(db.connection, folder))
        db.create_note("Nota", "", None)
        today = backup_database(db.connection, folder)
        prefix = today.name[:-len("20260101.db")]
        for day in ("20200101", "20200102"):
            (folder / f"{prefix}{day}.db").write_bytes(b"")
        other = folder / "danotes-OTRO_EQUIPO-20200101.db"
        other.write_bytes(b"")
        backup_database(db.connection, folder, keep=2)
        self.assertEqual({p.name for p in folder.iterdir()},
                         {today.name, f"{prefix}20200102.db", other.name})

    def test_orphan_notes_are_repaired(self):
        db = self.open("test.db")
        note_id = db.create_note("Nota", "", None)
        db.connection.execute("UPDATE notes SET category_id = NULL")
        db.connection.commit()
        reopened = self.open("test.db")
        self.assertEqual(reopened.get_note(note_id).category_id, reopened.default_category_id)


if __name__ == "__main__":
    unittest.main()
