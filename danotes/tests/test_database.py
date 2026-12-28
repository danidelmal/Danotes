import tempfile
import unittest
from pathlib import Path

from database import Database


class DatabaseTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.db = Database(Path(temp.name) / "test.db")

    def tearDown(self):
        self.db.close()

    def test_note_crud_search_and_favorite(self):
        category_id = self.db.create_category("Trabajo")
        note_id = self.db.create_note("Reunión", "Preparar agenda", category_id, True)
        self.assertIsNotNone(note_id)
        self.assertEqual(self.db.get_note(note_id).title, "Reunión")
        self.assertEqual(len(self.db.search_notes("agenda")), 1)
        self.db.update_note(note_id, "Reunión mensual", "Preparar agenda", category_id, False)
        self.assertFalse(self.db.get_note(note_id).is_favorite)
        self.db.toggle_favorite(note_id)
        self.assertTrue(self.db.get_note(note_id).is_favorite)
        self.db.delete_note(note_id)
        self.assertIsNone(self.db.get_note(note_id))

    def test_empty_title_and_category(self):
        with self.assertRaises(ValueError):
            self.db.create_note("", "contenido", None)
        with self.assertRaises(ValueError):
            self.db.create_category(" ")


if __name__ == "__main__":
    unittest.main()
