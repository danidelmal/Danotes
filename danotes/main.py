import logging
import tkinter as tk
from tkinter import messagebox

from config import BACKUP_DIR, DATABASE_PATH, LEGACY_DATABASE_PATH
from database import Database
from gui import DanotesApp
from storage import backup_database, copy_legacy_database


logging.basicConfig(level=logging.INFO, format="%(levelname)s: %(message)s")


def safe_backup(db):
    """Un fallo en la copia de seguridad no debe impedir usar la aplicación."""
    try:
        backup_database(db.connection, BACKUP_DIR)
    except Exception:
        logging.exception("No fue posible crear la copia de seguridad")


def main():
    root = tk.Tk()
    db = None
    try:
        if copy_legacy_database(LEGACY_DATABASE_PATH, DATABASE_PATH):
            logging.info("Base de datos copiada a %s", DATABASE_PATH)
        db = Database()
        safe_backup(db)
        DanotesApp(root, db)
        root.mainloop()
    except Exception:
        logging.exception("Error fatal de inicio")
        messagebox.showerror("Danotes", "No fue posible iniciar la aplicación.")
    finally:
        if db:
            safe_backup(db)
            db.close()


if __name__ == "__main__":
    main()
