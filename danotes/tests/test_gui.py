import tempfile
import time
import tkinter as tk
import unittest
from pathlib import Path
from unittest.mock import patch

import gui
from database import Database


class AutosaveTests(unittest.TestCase):
    def setUp(self):
        try:
            self.root = tk.Tk()
        except tk.TclError as exc:
            self.skipTest(f"Sin pantalla: {exc}")
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.db = Database(Path(temp.name) / "test.db")
        self.addCleanup(self.db.close)
        self.addCleanup(self.close_root)
        self.root.withdraw()
        patcher = patch.object(gui, "AUTOSAVE_MS", 50)
        patcher.start()
        self.addCleanup(patcher.stop)
        patcher = patch.object(gui, "messagebox")
        self.dialogs = patcher.start()
        self.addCleanup(patcher.stop)

    def close_root(self):
        try:
            self.root.destroy()
        except tk.TclError:
            pass

    def pump(self, seconds=0.2):
        end = time.time() + seconds
        while time.time() < end:
            self.root.update()
            time.sleep(0.005)

    def test_new_note_is_saved_once_with_title_from_content(self):
        app = gui.DanotesApp(self.root, self.db)
        self.pump()
        self.assertEqual(self.db.list_notes(), [])
        app.content.insert("1.0", "Primera línea\nresto")
        self.pump()
        app.content.insert("end", " más")
        self.pump()
        notes = self.db.list_notes()
        self.assertEqual(len(notes), 1)
        self.assertEqual(notes[0]["title"], "Primera línea")
        self.assertEqual(notes[0]["content"], "Primera línea\nresto más")

    def test_switching_saves_previous_and_opens_target(self):
        a = self.db.create_note("A", "a", None)
        b = self.db.create_note("B", "b", None)
        app = gui.DanotesApp(self.root, self.db)
        app.tree.selection_set(str(a))
        self.pump()
        with patch.object(gui, "AUTOSAVE_MS", 60000):
            app.content.insert("end", "!")
            self.root.update()
            app.tree.selection_set(str(b))
            self.pump()
        self.assertEqual(self.db.get_note(a).content, "a!")
        self.assertEqual(self.db.get_note(b).content, "b")
        self.assertEqual(app.selected_note_id, b)
        self.assertEqual(app.tree.selection(), (str(b),))
        self.assertEqual(app.content.get("1.0", "end-1c"), "b")

    def test_restore_original_after_autosave(self):
        a = self.db.create_note("A", "a", None)
        app = gui.DanotesApp(self.root, self.db)
        app.tree.selection_set(str(a))
        self.pump()
        app.content.insert("end", "!")
        self.pump()
        self.assertEqual(self.db.get_note(a).content, "a!")
        app.cancel_edit()
        self.assertEqual(self.db.get_note(a).content, "a")

    def test_close_saves_pending_changes(self):
        app = gui.DanotesApp(self.root, self.db)
        app.title_var.set("Pendiente")
        app.close()
        self.assertEqual(self.db.list_notes()[0]["title"], "Pendiente")

    def test_failed_save_does_not_lose_text(self):
        app = gui.DanotesApp(self.root, self.db)
        app.title_var.set("Nota")
        self.dialogs.askyesno.return_value = False
        with patch.object(self.db, "create_note", side_effect=OSError), self.assertLogs(level="ERROR"):
            app.new_note()
        self.assertEqual(app.title_var.get(), "Nota")
        self.assertTrue(app.dirty)


if __name__ == "__main__":
    unittest.main()
