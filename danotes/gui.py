import logging
import tkinter as tk
from datetime import datetime, timezone
from pathlib import Path
from tkinter import ttk, filedialog, messagebox, simpledialog

from config import COLORS
from database import DEFAULT_CATEGORY, migrate_csv

FONT = "Segoe UI"
SIDEBAR = "#EEF2F7"
SELECTED = "#DBEAFE"
AUTOSAVE_MS = 1500


def friendly_date(value):
    """La base guarda la hora en UTC: se muestra en hora local."""
    try:
        date = datetime.fromisoformat(value).replace(tzinfo=timezone.utc).astimezone()
    except ValueError:
        return value
    if date.date() == datetime.now().date():
        return "Hoy " + date.strftime("%H:%M")
    return date.strftime("%d/%m/%Y")


class DanotesApp:
    def __init__(self, root, db):
        self.root, self.db = root, db
        self.selected_note_id = None
        self.view_category_id = None
        self.favorites_only = False
        self.search_after = None
        self.autosave_after = None
        self.original = None  # La nota tal como estaba al abrirla
        self.dirty = False
        root.title("Danotes")
        root.geometry("1100x700")
        root.minsize(900, 560)
        root.configure(background=COLORS["background"])
        self.configure_styles()
        self.build_ui()
        self.refresh_categories()
        self.refresh_notes()
        self.load_note(None)
        self.bind_shortcuts()
        root.protocol("WM_DELETE_WINDOW", self.close)

    def configure_styles(self):
        style = ttk.Style(self.root)
        style.theme_use("clam")
        bg, surface = COLORS["background"], COLORS["surface"]
        style.configure(".", background=surface, foreground=COLORS["text"], font=(FONT, 10))
        style.configure("Side.TFrame", background=SIDEBAR)
        style.configure("App.TLabel", background=SIDEBAR, font=(FONT, 18, "bold"))
        style.configure("Muted.TLabel", foreground=COLORS["secondary"])
        style.configure("TButton", padding=(12, 7), background=bg, borderwidth=1,
                        bordercolor="#CBD5E1", lightcolor=bg, darkcolor=bg)
        style.map("TButton", background=[("active", SELECTED)])
        for name, color, hover in (("Primary", COLORS["primary"], "#1D4ED8"),
                                   ("Danger", COLORS["error"], "#B91C1C")):
            style.configure(f"{name}.TButton", foreground="#FFFFFF", background=color,
                            bordercolor=color, lightcolor=color, darkcolor=color)
            style.map(f"{name}.TButton", background=[("active", hover)])
        style.configure("TEntry", padding=7)
        style.configure("TCombobox", padding=5)
        style.configure("Treeview", rowheight=36, borderwidth=0, fieldbackground=surface)
        style.configure("Treeview.Heading", background=bg, padding=6, relief="flat")
        style.map("Treeview", background=[("selected", SELECTED)],
                  foreground=[("selected", COLORS["text"])])

    def build_ui(self):
        self.root.columnconfigure(1, weight=2)
        self.root.columnconfigure(2, weight=3)
        self.root.rowconfigure(0, weight=1)

        # Barra lateral
        side = ttk.Frame(self.root, style="Side.TFrame", padding=14)
        side.grid(row=0, column=0, sticky="ns")
        ttk.Label(side, text="Danotes", style="App.TLabel").pack(anchor="w", pady=(0, 12))
        ttk.Button(side, text="+ Nueva nota", style="Primary.TButton",
                   command=self.new_note).pack(fill=tk.X)
        self.category_list = tk.Listbox(
            side, width=22, exportselection=False, activestyle="none", borderwidth=0,
            highlightthickness=0, background=SIDEBAR, foreground=COLORS["text"],
            selectbackground=SELECTED, selectforeground=COLORS["text"], font=(FONT, 11))
        self.category_list.pack(fill=tk.BOTH, expand=True, pady=12)
        self.category_list.bind("<<ListboxSelect>>", self.select_category)
        for text, command in (("Nueva categoría", self.new_category),
                              ("Renombrar categoría", self.rename_category),
                              ("Eliminar categoría", self.delete_category),
                              ("Importar CSV", self.migrate_csv)):
            ttk.Button(side, text=text, command=command).pack(fill=tk.X, pady=2)

        # Lista de notas
        center = ttk.Frame(self.root, padding=12)
        center.grid(row=0, column=1, sticky="nsew")
        center.rowconfigure(2, weight=1)
        center.columnconfigure(0, weight=1)
        ttk.Label(center, text="Buscar (Ctrl+F)", style="Muted.TLabel").grid(row=0, column=0, sticky="w")
        self.search_var = tk.StringVar()
        self.search_entry = ttk.Entry(center, textvariable=self.search_var)
        self.search_entry.grid(row=1, column=0, columnspan=2, sticky="ew", pady=(4, 10))
        self.search_var.trace_add("write", self.schedule_search)
        self.tree = ttk.Treeview(center, columns=("updated",), selectmode="browse")
        self.tree.heading("#0", text="Título", anchor="w")
        self.tree.heading("updated", text="Modificada", anchor="w")
        self.tree.column("#0", width=200)
        self.tree.column("updated", width=100, stretch=False)
        self.tree.grid(row=2, column=0, sticky="nsew")
        self.tree.bind("<<TreeviewSelect>>", self.select_note)
        scrollbar = ttk.Scrollbar(center, command=self.tree.yview)
        scrollbar.grid(row=2, column=1, sticky="ns")
        self.tree.configure(yscrollcommand=scrollbar.set)
        self.empty_label = ttk.Label(center, style="Muted.TLabel")

        # Editor
        right = ttk.Frame(self.root, padding=16)
        right.grid(row=0, column=2, sticky="nsew")
        right.columnconfigure(0, weight=1)
        right.rowconfigure(3, weight=1)
        ttk.Label(right, text="Título", style="Muted.TLabel").grid(row=0, column=0, sticky="w")
        self.title_var = tk.StringVar()
        self.title_entry = ttk.Entry(right, textvariable=self.title_var, font=(FONT, 15))
        self.title_entry.grid(row=1, column=0, sticky="ew", pady=(4, 8))
        meta = ttk.Frame(right)
        meta.grid(row=2, column=0, sticky="ew", pady=(0, 8))
        self.category_var = tk.StringVar()
        self.category_combo = ttk.Combobox(meta, textvariable=self.category_var, state="readonly")
        self.category_combo.pack(side=tk.LEFT)
        self.favorite_var = tk.BooleanVar()
        ttk.Checkbutton(meta, text="★ Favorita", variable=self.favorite_var).pack(side=tk.LEFT, padx=12)
        self.content = tk.Text(
            right, width=40, height=10, wrap="word", undo=True, font=(FONT, 11),
            padx=12, pady=10, spacing3=4, relief="flat", highlightthickness=1,
            highlightbackground="#CBD5E1", highlightcolor=COLORS["primary"])
        self.content.grid(row=3, column=0, sticky="nsew")
        actions = ttk.Frame(right)
        actions.grid(row=4, column=0, sticky="ew", pady=(10, 6))
        for text, command, style, side_ in (
                ("Guardar", self.save_note, "Primary.TButton", tk.LEFT),
                ("Restaurar original", self.cancel_edit, "TButton", tk.LEFT),
                ("Eliminar", self.delete_note, "Danger.TButton", tk.RIGHT),
                ("Copiar", self.copy_content, "TButton", tk.RIGHT)):
            ttk.Button(actions, text=text, command=command, style=style).pack(side=side_, padx=(0, 6))
        self.status_var = tk.StringVar()
        ttk.Label(right, textvariable=self.status_var, style="Muted.TLabel").grid(row=5, column=0, sticky="w")
        for variable in (self.title_var, self.category_var, self.favorite_var):
            variable.trace_add("write", self.mark_dirty)
        self.content.bind("<<Modified>>", self.mark_content_dirty)

    def bind_shortcuts(self):
        self.root.bind("<Control-n>", lambda e: self.new_note())
        self.root.bind("<Control-s>", lambda e: self.save_note())
        self.root.bind("<Control-f>", lambda e: self.search_entry.focus_set())
        self.root.bind("<Escape>", lambda e: self.cancel_edit())

    def refresh_categories(self):
        self.categories = self.db.list_categories()
        self.category_combo["values"] = [c.name for c in self.categories]
        self.category_list.delete(0, tk.END)
        for text in ["Todas las notas", "★ Favoritas"] + [f"    {c.name}" for c in self.categories]:
            self.category_list.insert(tk.END, text)
        ids = [c.id for c in self.categories]
        if self.favorites_only:
            index = 1
        elif self.view_category_id in ids:
            index = ids.index(self.view_category_id) + 2
        else:
            index = 0
        self.category_list.selection_set(index)

    def refresh_notes(self):
        query = self.search_var.get()
        notes = self.db.list_notes(self.view_category_id, self.favorites_only, query)
        self.tree.delete(*self.tree.get_children())
        for note in notes:
            star = "★ " if note["is_favorite"] else ""
            self.tree.insert("", tk.END, iid=str(note["id"]), text=star + note["title"],
                             values=(friendly_date(note["updated_at"]),))
        current = str(self.selected_note_id)
        if self.tree.exists(current):
            self.tree.selection_set(current)
        if notes:
            self.empty_label.grid_remove()
        else:
            self.empty_label.configure(text="No se encontraron notas." if query else
                                       "Aún no hay notas aquí.\nPulsa «+ Nueva nota».")
            self.empty_label.grid(row=3, column=0, pady=12)

    def schedule_search(self, *_):
        if self.search_after:
            self.root.after_cancel(self.search_after)
        self.search_after = self.root.after(250, self.refresh_notes)

    def select_category(self, _event):
        selection = self.category_list.curselection()
        if not selection:
            return
        index = selection[0]
        self.favorites_only = index == 1
        self.view_category_id = self.categories[index - 2].id if index >= 2 else None
        self.refresh_notes()

    def current_category(self):
        category = next((c for c in self.categories if c.id == self.view_category_id), None)
        if category is None or category.name == DEFAULT_CATEGORY:
            messagebox.showinfo("Danotes", "Selecciona en la lista una categoría que hayas creado.")
            return None
        return category

    def load_note(self, note):
        self.selected_note_id = note.id if note else None
        category_id = note.category_id if note else self.view_category_id
        self.title_var.set(note.title if note else "")
        self.category_var.set(next((c.name for c in self.categories if c.id == category_id),
                                   DEFAULT_CATEGORY))
        self.favorite_var.set(note.is_favorite if note else False)
        self.content.delete("1.0", tk.END)
        if note:
            self.content.insert("1.0", note.content)
        self.content.edit_reset()
        self.content.edit_modified(False)
        self.original = note
        self.dirty = False
        self.cancel_autosave()
        self.status_var.set("Guardada" if note else "Nota nueva: se guarda sola al escribir")

    def select_note(self, _event):
        selection = self.tree.selection()
        if not selection or int(selection[0]) == self.selected_note_id:
            return
        target = int(selection[0])
        if not self.leave_note():
            previous = str(self.selected_note_id)
            if self.tree.exists(previous):
                self.tree.selection_set(previous)
            else:
                self.tree.selection_remove(*selection)
            return
        note = self.db.get_note(target)
        if note:
            self.load_note(note)
            # Guardar la nota anterior refresca la lista y mueve la selección.
            if self.tree.exists(str(target)):
                self.tree.selection_set(str(target))

    def new_note(self):
        if self.leave_note():
            self.tree.selection_remove(*self.tree.selection())
            self.load_note(None)
            self.title_entry.focus_set()

    def save_note(self):
        if self.is_blank():
            messagebox.showwarning("Danotes", "Escribe algo para guardar la nota.")
            self.title_entry.focus_set()
        elif not self.store_note():
            messagebox.showerror("Danotes", "No fue posible guardar la nota.")

    def is_blank(self):
        return not (self.title_var.get().strip() or self.content.get("1.0", "end-1c").strip())

    def store_note(self):
        """Guarda sin mostrar diálogos. Sin título, usa la primera línea del contenido."""
        self.cancel_autosave()
        content = self.content.get("1.0", "end-1c")
        title = self.title_var.get().strip() or content.strip().split("\n")[0].strip()[:80]
        category_id = next((c.id for c in self.categories if c.name == self.category_var.get()), None)
        data = (title, content, category_id, self.favorite_var.get())
        try:
            if self.selected_note_id is None:
                self.selected_note_id = self.db.create_note(*data)
            else:
                self.db.update_note(self.selected_note_id, *data)
        except Exception:
            logging.exception("No fue posible guardar la nota")
            self.status_var.set("⚠ No se pudo guardar")
            return False
        self.dirty = False
        self.status_var.set("Cambios guardados ✓")
        self.refresh_notes()
        return True

    def cancel_autosave(self):
        if self.autosave_after:
            self.root.after_cancel(self.autosave_after)
            self.autosave_after = None

    def autosave(self):
        self.autosave_after = None
        if self.dirty and not self.is_blank():
            self.store_note()

    def leave_note(self):
        """Guarda lo pendiente antes de salir de la nota. False si hay que quedarse."""
        if not self.dirty:
            return True
        if self.is_blank():
            # Una nota nueva vacía no se guarda; vaciar una existente se confirma.
            return self.selected_note_id is None or self.confirm_discard()
        return self.store_note() or self.confirm_discard()

    def cancel_edit(self):
        """Devuelve la nota al estado que tenía al abrirla."""
        original = self.original
        if original is None:
            if self.selected_note_id is not None:
                self.status_var.set("Esta nota es nueva: no hay una versión anterior")
            elif self.dirty and self.confirm_discard():
                self.load_note(None)
            return
        saved = self.db.get_note(original.id)
        fields = ("title", "content", "category_id", "is_favorite")
        changed = saved is None or any(getattr(saved, f) != getattr(original, f) for f in fields)
        if not (self.dirty or changed) or not messagebox.askyesno(
                "Restaurar original", "¿Volver a la nota tal como estaba al abrirla?"):
            return
        self.load_note(original)
        if changed and not self.store_note():
            self.dirty = True
            messagebox.showerror("Danotes", "No fue posible restaurar la nota.")

    def delete_note(self):
        if self.selected_note_id is None:
            return
        if messagebox.askyesno("Eliminar nota", "¿Eliminar esta nota? No se puede deshacer."):
            self.db.delete_note(self.selected_note_id)
            self.load_note(None)
            self.refresh_notes()

    def copy_content(self):
        self.root.clipboard_clear()
        self.root.clipboard_append(self.content.get("1.0", "end-1c"))
        self.status_var.set("Contenido copiado ✓")

    def mark_dirty(self, *_):
        self.dirty = True
        self.status_var.set("● Cambios sin guardar")
        self.cancel_autosave()
        self.autosave_after = self.root.after(AUTOSAVE_MS, self.autosave)

    def mark_content_dirty(self, _event):
        if self.content.edit_modified():
            # Se reinicia para que cada pulsación aplace el autoguardado.
            self.content.edit_modified(False)
            self.mark_dirty()

    def confirm_discard(self):
        return not self.dirty or messagebox.askyesno(
            "Cambios sin guardar", "¿Descartar los cambios sin guardar?")

    def close(self):
        if self.leave_note():
            self.root.destroy()

    def new_category(self):
        name = simpledialog.askstring("Nueva categoría", "Nombre:")
        if not name:
            return
        try:
            self.db.create_category(name)
        except Exception:
            messagebox.showerror("Danotes", "No fue posible crearla. ¿Ya existe ese nombre?")
        self.refresh_categories()

    def rename_category(self):
        category = self.current_category()
        if not category:
            return
        name = simpledialog.askstring("Renombrar", "Nuevo nombre:", initialvalue=category.name)
        if not name:
            return
        was_dirty = self.dirty
        try:
            self.db.rename_category(category.id, name)
        except Exception:
            messagebox.showerror("Danotes", "No fue posible renombrarla. ¿Ya existe ese nombre?")
            return
        selected = self.category_var.get()
        self.refresh_categories()
        if selected == category.name:
            self.category_var.set(name.strip())
        self.dirty = was_dirty
        if not was_dirty:
            self.status_var.set("Categoría renombrada ✓")

    def delete_category(self):
        category = self.current_category()
        if not category or not messagebox.askyesno(
                "Eliminar categoría",
                f"¿Eliminar «{category.name}»? Sus notas pasan a «{DEFAULT_CATEGORY}»."):
            return
        self.db.delete_category(category.id)
        self.view_category_id = None
        self.refresh_categories()
        self.refresh_notes()
        if self.category_var.get() == category.name:
            was_dirty = self.dirty
            self.category_var.set(DEFAULT_CATEGORY)
            self.dirty = was_dirty
            if not was_dirty:
                self.status_var.set("Categoría eliminada ✓")

    def migrate_csv(self):
        path = filedialog.askopenfilename(title="Seleccionar CSV", filetypes=[("CSV", "*.csv")])
        if not path or not messagebox.askyesno(
                "Importar CSV", "Se excluirá la posible información sensible. ¿Continuar?"):
            return
        try:
            summary, _backup = migrate_csv(Path(path), self.db)
        except Exception as exc:
            messagebox.showerror("Importar CSV", str(exc))
            return
        self.refresh_categories()
        self.refresh_notes()
        messagebox.showinfo("Importación completada", summary)
