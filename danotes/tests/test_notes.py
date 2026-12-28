import tempfile
import unittest
from pathlib import Path

from database import Database


class NoteTests(unittest.TestCase):
    def test_category_delete_preserves_notes(self):
        with tempfile.TemporaryDirectory() as directory:
            db = Database(Path(directory) / "test.db")
            category_id = db.create_category("Temporal")
            note_id = db.create_note("Nota", "Contenido", category_id)
            db.delete_category(category_id)
            note = db.get_note(note_id)
            self.assertIsNotNone(note)
            self.assertEqual(note.category_id, db.default_category_id)
            self.assertEqual(len(db.list_notes(db.default_category_id)), 1)
            db.close()


if __name__ == "__main__":
    unittest.main()
