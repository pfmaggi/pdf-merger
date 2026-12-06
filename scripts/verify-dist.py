#!/usr/bin/env python3
"""Verify built dist/ directory structure and dist/index.html security invariants."""

from __future__ import annotations

import os
import pathlib
import re
import stat
import sys
from html.parser import HTMLParser

ALLOWED_EXTERNAL_HREFS = frozenset(
    {
        "https://github.com/pfmaggi/pdf-merger",
        "https://pietromaggi.com/projects/pdf-merger/",
    }
)

EXTERNAL_URL_RE = re.compile(r"(?:https?:)?//", re.IGNORECASE)
JAVASCRIPT_URL_RE = re.compile(r"^\s*javascript:", re.IGNORECASE)


class DistHTMLValidator(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.errors: list[str] = []
        self.has_csp_meta = False

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        tag_lower = tag.lower()
        attr_map: dict[str, str] = {}

        if tag_lower == "style":
            self.errors.append("unexpected inline <style> tag in dist/index.html")

        for raw_name, raw_value in attrs:
            name = raw_name.lower()
            value = "" if raw_value is None else raw_value
            attr_map[name] = value

            if name.startswith("on"):
                self.errors.append(
                    f"unexpected inline event handler '{name}' on <{tag_lower}>"
                )
            if name == "style":
                self.errors.append(f"unexpected inline style attribute on <{tag_lower}>")

            stripped = value.strip()
            if JAVASCRIPT_URL_RE.match(stripped):
                self.errors.append(
                    f"unexpected javascript: URL in '{name}' on <{tag_lower}>"
                )

            if EXTERNAL_URL_RE.search(stripped):
                if tag_lower == "a" and name == "href" and stripped in ALLOWED_EXTERNAL_HREFS:
                    continue
                self.errors.append(
                    f"unexpected external URL in '{name}' on <{tag_lower}>: {stripped!r}"
                )

        if tag_lower == "script" and not attr_map.get("src", "").strip():
            self.errors.append("unexpected inline <script> without src in dist/index.html")

        if (
            tag_lower == "meta"
            and attr_map.get("http-equiv", "").strip().lower() == "content-security-policy"
            and attr_map.get("content", "").strip()
        ):
            self.has_csp_meta = True


def check_dist_tree(dist_dir: pathlib.Path) -> list[str]:
    errors: list[str] = []
    if not dist_dir.is_dir() or dist_dir.is_symlink():
        return [f"dist directory missing or is a symlink: {dist_dir}"]

    for required in ("index.html", "_headers"):
        req_path = dist_dir / required
        if not req_path.exists() or req_path.is_symlink() or not req_path.is_file():
            errors.append(f"required file missing or invalid: {req_path}")

    for root, dirs, files in os.walk(dist_dir, followlinks=False):
        root_path = pathlib.Path(root)
        for entry in (*dirs, *files):
            full_path = root_path / entry
            mode = os.lstat(full_path).st_mode
            if not (stat.S_ISREG(mode) or stat.S_ISDIR(mode)):
                errors.append(f"non-regular entry found in dist/: {full_path}")

    return errors


def check_index_html(index_path: pathlib.Path) -> list[str]:
    html = index_path.read_text(encoding="utf-8")
    validator = DistHTMLValidator()
    validator.feed(html)
    validator.close()

    errors = list(validator.errors)
    if not validator.has_csp_meta:
        errors.append("missing <meta http-equiv='Content-Security-Policy'> in dist/index.html")
    return errors


def main() -> int:
    dist_dir = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else "dist")
    errors = check_dist_tree(dist_dir)
    if not errors:
        errors.extend(check_index_html(dist_dir / "index.html"))

    if errors:
        for err in errors:
            print(f"ERROR: {err}", file=sys.stderr)
        return 1

    print(f"OK: verified {dist_dir}/ structure and index.html security invariants.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
