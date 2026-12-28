from dataclasses import dataclass
from typing import Optional


@dataclass
class Category:
    id: int
    name: str


@dataclass
class Note:
    id: int
    title: str
    content: str
    category_id: Optional[int]
    is_favorite: bool
    created_at: str
    updated_at: str
