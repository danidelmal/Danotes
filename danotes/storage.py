"""Ubicación de la base de datos: copia inicial y copias de seguridad."""
import platform
import re
import sqlite3
from contextlib import closing
from datetime import datetime
from pathlib import Path

BACKUPS_TO_KEEP = 14


def _copy_database(source, target: Path):
    """Copia coherente de SQLite; el destino solo aparece si se completó."""
    target.parent.mkdir(parents=True, exist_ok=True)
    partial = target.with_suffix(".tmp")
    partial.unlink(missing_ok=True)
    with closing(sqlite3.connect(partial)) as copy:
        source.backup(copy)
    partial.replace(target)


def copy_legacy_database(legacy: Path, target: Path) -> bool:
    """Copia la base antigua a la nueva ubicación la primera vez. No borra la original."""
    legacy, target = Path(legacy), Path(target)
    if target.exists() or not legacy.exists():
        return False
    with closing(sqlite3.connect(f"{legacy.resolve().as_uri()}?mode=ro", uri=True)) as source:
        _copy_database(source, target)
    return True


def backup_database(connection, directory: Path, keep: int = BACKUPS_TO_KEEP):
    """Guarda una copia por día y equipo, y conserva las más recientes."""
    # Una base vacía no debe reemplazar una copia útil.
    if not connection.execute("SELECT EXISTS(SELECT 1 FROM notes)").fetchone()[0]:
        return None
    directory = Path(directory)
    computer = re.sub(r"[^\w-]", "_", platform.node() or "equipo")
    target = directory / f"danotes-{computer}-{datetime.now():%Y%m%d}.db"
    _copy_database(connection, target)
    pattern = re.compile(rf"danotes-{re.escape(computer)}-\d{{8}}\.db")
    copies = sorted(p for p in directory.iterdir() if pattern.fullmatch(p.name))
    for old in copies[:-keep]:
        old.unlink()
    return target
