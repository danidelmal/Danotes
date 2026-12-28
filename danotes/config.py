import os
from pathlib import Path


APP_DIR = Path(__file__).resolve().parent
# La base activa vive fuera de OneDrive: sincronizar un SQLite abierto puede dañarlo.
DATA_DIR = Path(os.environ.get("LOCALAPPDATA") or Path.home() / ".local" / "share") / "Danotes"
DATABASE_PATH = DATA_DIR / "danotes.db"
LEGACY_DATABASE_PATH = APP_DIR / "data" / "danotes.db"
BACKUP_DIR = APP_DIR / "backups"


COLORS = {
    "background": "#F8FAFC",
    "surface": "#FFFFFF",
    "primary": "#2563EB",
    "text": "#0F172A",
    "secondary": "#64748B",
    "success": "#16A34A",
    "warning": "#F59E0B",
    "error": "#DC2626",
}
