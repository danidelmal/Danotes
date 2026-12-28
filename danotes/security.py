import re
from typing import Iterable


SENSITIVE_PATTERNS = (
    r"(?i)\b(password|passwd|pwd|passcode|token|secret|api[_ -]?key|private[_ -]?key)\b",
    r"(?i)\b(?:https?://\S+)",
)


def contains_sensitive_text(text: str) -> bool:
    return any(re.search(pattern, text or "") for pattern in SENSITIVE_PATTERNS)


def classify_sensitive_fields(row: dict) -> bool:
    for key, value in row.items():
        if str(key).strip().lower() in {"password", "passwd", "pwd", "passcode", "token", "secret", "note2"}:
            if str(value or "").strip():
                return True
        if contains_sensitive_text(f"{key} {value}"):
            return True
    return False


def safe_summary(total: int, imported: int, skipped_sensitive: int, skipped_duplicate: int) -> str:
    return (
        f"Total: {total}; importados: {imported}; "
        f"excluidos por posible información sensible: {skipped_sensitive}; "
        f"excluidos por duplicado: {skipped_duplicate}"
    )
