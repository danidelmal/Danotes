import hashlib
import re
import unittest
from pathlib import Path

DOCS = Path(__file__).resolve().parent.parent / "docs"


class ServiceWorkerTests(unittest.TestCase):
    def setUp(self):
        self.worker = (DOCS / "sw.js").read_text(encoding="utf-8")
        self.files = sorted(p for p in DOCS.rglob("*") if p.is_file() and p.name not in ("sw.js", ".nojekyll"))

    def test_every_file_works_offline(self):
        listed = set(re.findall(r'"\./([^"]+)"', self.worker.split("FILES = [")[1].split("]")[0]))
        actual = {p.relative_to(DOCS).as_posix() for p in self.files} - {"index.html"}  # Se guarda como "./"
        self.assertEqual(listed, actual)

    def test_version_matches_content(self):
        """Sin una versión nueva, los navegadores seguirían usando los archivos antiguos."""
        digest = hashlib.sha256()
        for path in self.files:
            if path.suffix == ".png":
                continue  # Si cambias un icono, cambia también VERSION a mano.
            data = path.read_bytes().replace(b"\r\n", b"\n")  # Git puede cambiar los saltos de línea.
            digest.update(path.relative_to(DOCS).as_posix().encode() + b"\0" + data)
        expected = digest.hexdigest()[:12]
        current = re.search(r'VERSION = "([^"]*)"', self.worker).group(1)
        self.assertEqual(current, expected, f'Cambia VERSION en docs/sw.js a "{expected}"')


if __name__ == "__main__":
    unittest.main()
