import tempfile
import unittest
from pathlib import Path

from database import Database, migrate_csv


class MigrationTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.temp = Path(temp.name)
        self.db = Database(self.temp / "test.db")

    def tearDown(self):
        self.db.close()

    def test_sensitive_and_duplicate_rows_are_not_imported(self):
        csv_path = self.temp / "source.csv"
        csv_path.write_text(
            "ID,Option,note1,note2,note3\n"
            "1,General,seguro,,\n"
            "1,General,seguro,,\n"
            "3,Pass notes,usuario,contraseñavalor,web\n",
            encoding="utf-8",
        )
        summary, backup = migrate_csv(csv_path, self.db)
        self.assertTrue(backup.exists())
        self.assertIn("importados: 1", summary)
        self.assertIn("excluidos por posible información sensible: 1", summary)
        self.assertIn("excluidos por duplicado: 1", summary)

    def test_reimport_does_not_duplicate(self):
        csv_path = self.temp / "source.csv"
        csv_path.write_text("ID,Option,note1,note3\n1,General,uno,a\n2,,dos,b\n", encoding="utf-8")
        migrate_csv(csv_path, self.db)
        summary, _ = migrate_csv(csv_path, self.db)
        self.assertIn("importados: 0", summary)
        self.assertEqual(len(self.db.list_notes()), 2)

    def test_failed_import_leaves_nothing(self):
        csv_path = self.temp / "source.csv"
        csv_path.write_bytes(b"ID,Option,note1\n" + b"1,Nueva,uno\n" * 2000 + b"2,Nueva,\xff\n")
        with self.assertRaises(UnicodeDecodeError):
            migrate_csv(csv_path, self.db)
        self.assertEqual(self.db.list_notes(), [])
        self.assertEqual(len(self.db.list_categories()), 1)


if __name__ == "__main__":
    unittest.main()
