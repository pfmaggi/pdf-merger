#!/usr/bin/env python3
"""Verify the built dist/ directory before it is served or deployed.

Checks:
  * dist/ contains only regular files and directories (no symlinks, devices, ...);
  * dist/ contains only expected paths: index.html, _headers, and assets/*.{js,css}
    (blocking unexpected control files like _redirects or stray HTML pages);
  * dist/_headers is byte-identical to the committed public/_headers;
  * dist/index.html carries exactly one CSP <meta> tag whose policy matches the
    committed Content-Security-Policy (minus directives browsers ignore in <meta>);
  * dist/index.html has no inline scripts/styles/handlers, no forbidden tags
    (<base>, <iframe>, <object>, <embed>, <meta http-equiv="refresh">), no
    javascript:/vbscript:/data:/blob: URLs, and no external URLs except an
    explicit allowlist of <a href> links.

The expected values always come from the committed source tree (public/_headers,
located relative to this script), never from the build output. A compromised
build step can therefore not weaken the CSP and still pass this check, as long
as the source tree was read-only while the build ran (see the Makefile).
"""

from __future__ import annotations

import argparse
import os
import pathlib
import re
import stat
import sys
from html.parser import HTMLParser

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
DEFAULT_EXPECTED_HEADERS = REPO_ROOT / "public" / "_headers"

ALLOWED_EXTERNAL_HREFS = frozenset(
    {
        "https://github.com/pfmaggi/pdf-merger",
        "https://pietromaggi.com/projects/pdf-merger/",
    }
)

ALLOWED_TOP_LEVEL_FILES = frozenset({"index.html", "_headers"})
ALLOWED_TOP_LEVEL_DIRS = frozenset({"assets"})
ALLOWED_ASSET_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*\.(?:js|css)$")

FORBIDDEN_TAGS = frozenset({"base", "embed", "iframe", "object", "style"})

# Directives that browsers ignore when a CSP is delivered via <meta>.
META_UNSUPPORTED_DIRECTIVES = frozenset({"frame-ancestors", "report-uri", "sandbox"})

EXTERNAL_URL_RE = re.compile(r"(?:https?:)?//", re.IGNORECASE)
DISALLOWED_SCHEME_RE = re.compile(r"^\s*(?:javascript|vbscript|data|blob):", re.IGNORECASE)


def normalize_csp(policy: str) -> list[str]:
    """Split a CSP into normalized directives ("name token token ...")."""
    directives: list[str] = []
    for part in policy.split(";"):
        tokens = part.split()
        if tokens:
            directives.append(" ".join([tokens[0].lower(), *tokens[1:]]))
    return directives


def csp_from_headers(headers_text: str) -> str | None:
    """Return the Content-Security-Policy value of the global "/*" rule, if any."""
    in_global_rule = False
    for line in headers_text.splitlines():
        if not line.strip():
            continue
        if not line[0].isspace():
            in_global_rule = line.strip() == "/*"
            continue
        if in_global_rule:
            name, sep, value = line.strip().partition(":")
            if sep and name.strip().lower() == "content-security-policy":
                return value.strip()
    return None


def expected_meta_csp(header_csp: str) -> list[str]:
    return [
        directive
        for directive in normalize_csp(header_csp)
        if directive.split()[0] not in META_UNSUPPORTED_DIRECTIVES
    ]


class DistHTMLValidator(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.errors: list[str] = []
        self.csp_meta_values: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        tag_lower = tag.lower()
        attr_map: dict[str, str] = {}

        if tag_lower in FORBIDDEN_TAGS:
            self.errors.append(f"unexpected <{tag_lower}> tag in dist/index.html")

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
            if DISALLOWED_SCHEME_RE.match(stripped):
                self.errors.append(
                    f"unexpected disallowed URL scheme in '{name}' on <{tag_lower}>: {stripped!r}"
                )

            if EXTERNAL_URL_RE.search(stripped):
                if tag_lower == "a" and name == "href" and stripped in ALLOWED_EXTERNAL_HREFS:
                    continue
                self.errors.append(
                    f"unexpected external URL in '{name}' on <{tag_lower}>: {stripped!r}"
                )

        if tag_lower == "script" and not attr_map.get("src", "").strip():
            self.errors.append("unexpected inline <script> without src in dist/index.html")

        if tag_lower == "meta":
            http_equiv = attr_map.get("http-equiv", "").strip().lower()
            if http_equiv == "content-security-policy":
                self.csp_meta_values.append(attr_map.get("content", ""))
            elif http_equiv == "refresh":
                self.errors.append("unexpected <meta http-equiv='refresh'> in dist/index.html")


def check_dist_tree(dist_dir: pathlib.Path) -> list[str]:
    errors: list[str] = []
    if not dist_dir.is_dir() or dist_dir.is_symlink():
        return [f"dist directory missing or is a symlink: {dist_dir}"]

    for required in sorted(ALLOWED_TOP_LEVEL_FILES):
        req_path = dist_dir / required
        if not req_path.exists() or req_path.is_symlink() or not req_path.is_file():
            errors.append(f"required file missing or invalid: {req_path}")

    for root, dirs, files in os.walk(dist_dir, followlinks=False):
        root_path = pathlib.Path(root)
        rel_root = root_path.relative_to(dist_dir)

        for entry in (*dirs, *files):
            full_path = root_path / entry
            mode = os.lstat(full_path).st_mode
            if not (stat.S_ISREG(mode) or stat.S_ISDIR(mode)):
                errors.append(f"non-regular entry found in dist/: {full_path}")
                continue

            if rel_root == pathlib.Path("."):
                if stat.S_ISDIR(mode):
                    if entry not in ALLOWED_TOP_LEVEL_DIRS:
                        errors.append(f"unexpected directory in dist/: {entry}")
                elif entry not in ALLOWED_TOP_LEVEL_FILES:
                    errors.append(f"unexpected file in dist/: {entry}")
            elif rel_root == pathlib.Path("assets"):
                if stat.S_ISDIR(mode):
                    errors.append(f"unexpected subdirectory in dist/assets/: {entry}")
                elif not ALLOWED_ASSET_NAME_RE.match(entry):
                    errors.append(f"unexpected asset file in dist/assets/: {entry}")
            else:
                errors.append(f"unexpected nested entry in dist/: {rel_root / entry}")

    return errors


def check_headers(dist_dir: pathlib.Path, expected_headers: pathlib.Path) -> list[str]:
    if not expected_headers.is_file():
        return [f"expected headers file not found: {expected_headers}"]
    if (dist_dir / "_headers").read_bytes() != expected_headers.read_bytes():
        return [
            f"dist/_headers differs from the committed {expected_headers.name} ({expected_headers})"
        ]
    return []


def check_index_html(index_path: pathlib.Path, expected_csp: list[str]) -> list[str]:
    validator = DistHTMLValidator()
    validator.feed(index_path.read_text(encoding="utf-8"))
    validator.close()

    errors = list(validator.errors)
    if not validator.csp_meta_values:
        errors.append("missing <meta http-equiv='Content-Security-Policy'> in dist/index.html")
    elif len(validator.csp_meta_values) > 1:
        errors.append("multiple CSP <meta> tags in dist/index.html")
    else:
        actual = normalize_csp(validator.csp_meta_values[0])
        if actual != expected_csp:
            errors.append(
                "CSP <meta> in dist/index.html does not match public/_headers:\n"
                f"  expected: {'; '.join(expected_csp)}\n"
                f"  actual:   {'; '.join(actual)}"
            )
    return errors


def verify(dist_dir: pathlib.Path, expected_headers: pathlib.Path) -> list[str]:
    errors = check_dist_tree(dist_dir)
    if errors:
        return errors

    errors.extend(check_headers(dist_dir, expected_headers))
    if not expected_headers.is_file():
        return errors

    header_csp = csp_from_headers(expected_headers.read_text(encoding="utf-8"))
    if header_csp is None:
        errors.append(f"no Content-Security-Policy for '/*' in {expected_headers}")
        return errors

    errors.extend(check_index_html(dist_dir / "index.html", expected_meta_csp(header_csp)))
    return errors


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("dist", nargs="?", default="dist", type=pathlib.Path)
    parser.add_argument(
        "--expected-headers",
        type=pathlib.Path,
        default=DEFAULT_EXPECTED_HEADERS,
        help="committed _headers file to compare against (default: public/_headers)",
    )
    args = parser.parse_args(argv)

    errors = verify(args.dist, args.expected_headers)
    if errors:
        for err in errors:
            print(f"ERROR: {err}", file=sys.stderr)
        return 1

    print(f"OK: verified {args.dist}/ structure, headers, CSP, and index.html invariants.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
