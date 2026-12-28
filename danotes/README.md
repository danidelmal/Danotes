# Danotes 2.0

Danotes 2.0 is a local desktop notes application built with Python 3 and Tkinter.
It uses SQLite for persistence and standard-library modules for database, configuration,
logging, migration, and tests.

## Requirements

- Python 3
- Tkinter (included with most Windows Python installations)

## Run

From this directory:

```powershell
python main.py
```

The SQLite database lives at `%LOCALAPPDATA%\Danotes\danotes.db`, outside OneDrive,
because syncing an open SQLite file can corrupt it. On first run, an existing
`data/danotes.db` is copied there; the original is left untouched and no longer used.

Notes are therefore local to each computer. A daily backup per computer is written to
`backups/` when the app starts and closes (the last 14 are kept). To restore one, close
the app and copy it over `danotes.db`.

Notes are saved automatically 1.5 seconds after the last change, and when switching
notes or closing. **Restaurar original** returns a note to how it was when opened.

## Structure

- `main.py`: application entry point
- `gui.py`: Tkinter interface
- `database.py`: SQLite operations and CSV migration
- `storage.py`: first-run database copy and backups
- `models.py`: data models
- `config.py`: paths and visual configuration
- `security.py`: sensitive-data classification
- `export_json.py`: exports the notes for the web version
- `docs/`: web version
- `tests/`: automated tests

## Web version (GitHub Pages)

`docs/` contains a separate version of Danotes built only with HTML, CSS and JavaScript.
It needs no server of its own and works offline after the first visit. Notes live only in
the browser (IndexedDB): they are not uploaded to GitHub, encrypted, or synced between
devices or with the desktop version.

**Organize.** Notes have one category and any number of tags. *Pinned* notes stay at the top
of the list; *favorites* are just marked as important. Archived notes leave the list but still
appear in searches. Deleted notes go to the trash and stay there until you empty it.

**Try it locally.** From this directory, run the command below and open
<http://127.0.0.1:8000/>. Opening `index.html` by double-click does not work.

```powershell
python -m http.server 8000 --bind 127.0.0.1 --directory docs
```

**Publish it.** Push the project to GitHub, then choose **Settings > Pages > Deploy from a
branch**, your main branch and the `/docs` folder. On the free plan the repository must be
public. Before pushing, check that `data/`, `backups/` and exported `danotes-*.json` files
are not included; `.gitignore` excludes them only when you use Git, not when you drag
files onto the GitHub website.

**Move the desktop notes.** Run `python export_json.py`. It only reads the database and
writes `danotes-YYYY-MM-DD.json` to Downloads. In the web version, choose
**Importar copia > Combinar**. Repeating it does not duplicate notes. Notes imported at
the local address stay there: import the file again at the published address.

**Back up.** Use **Datos > Exportar copia** often and keep the file somewhere private. Backups
now use format version 2, which adds tags, pinned, archived and trash; version 1 files can
still be imported, but older copies of the web version cannot read version 2. Clearing
site data deletes the notes, and browsers may also evict them. To move notes to another
device, export on one and import on the other.

**Change it.** After editing anything in `docs/`, run the tests: `tests/test_web.py`
prints the new `VERSION` to set in `docs/sw.js`. Without it, browsers keep the old files.
If you only replace an icon, change `VERSION` by hand.

## CSV migration

Use **Importar CSV** in the application to select a CSV. The migration creates a
`.backup` copy beside the source file, validates headers, and reports totals without
printing record contents. Potentially sensitive rows (including credential-like fields
and URLs) are excluded. Secret-bearing data is not copied into the SQLite database.
The original CSV is not modified. Rows already present as notes are skipped, and a
failed import leaves the database unchanged.

## Security

Danotes 2.0 is a general notes application, not a password manager. It does not
provide credential encryption or claim that automatic detection guarantees safety.
Review sensitive-content warnings carefully and do not use this database to store
passwords, tokens, private keys, or other credentials.

## Tests

From this directory:

```powershell
python -m unittest discover -s tests -v
```

With Node.js 22 or later, the web version's logic can also be tested:

```powershell
node --test tests/logic.test.js
```
