"""Tests for scripts/verify-dist.py (run with `make test-verifier`)."""

from __future__ import annotations

import importlib.util
import pathlib
import shutil
import tempfile
import unittest

SCRIPT = pathlib.Path(__file__).resolve().parent / "verify-dist.py"
REPO_ROOT = SCRIPT.parent.parent

_spec = importlib.util.spec_from_file_location("verify_dist", SCRIPT)
assert _spec is not None and _spec.loader is not None
verify_dist = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(verify_dist)

HEADERS = """/*
  Content-Security-Policy: default-src 'self'; connect-src 'none'; frame-ancestors 'none'
  X-Frame-Options: DENY
"""
META_CSP = "default-src 'self'; connect-src 'none'"


def page(head: str = "", body: str = "", csp: str | None = META_CSP) -> str:
    meta = "" if csp is None else f'<meta http-equiv="Content-Security-Policy" content="{csp}">'
    return (
        f"<!DOCTYPE html><html><head>{meta}"
        f'<script type="module" src="/assets/index.js"></script>{head}</head>'
        f"<body>{body}</body></html>"
    )


class VerifyDistTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)
        self.dist = self.tmp / "dist"
        self.dist.mkdir()
        self.expected = self.tmp / "_headers"
        self.expected.write_text(HEADERS)
        (self.dist / "_headers").write_text(HEADERS)
        (self.dist / "index.html").write_text(page())

    def errors(self) -> list[str]:
        return verify_dist.verify(self.dist, self.expected)

    def assertFailsWith(self, needle: str) -> None:
        errors = self.errors()
        self.assertTrue(any(needle in e for e in errors), f"{needle!r} not in {errors}")

    def test_valid_dist_passes(self) -> None:
        assets = self.dist / "assets"
        assets.mkdir()
        (assets / "index-Ab12_-.js").write_text("console.log('ok');")
        (assets / "index-Ab12_-.css").write_text("body{}")
        (assets / "pdf.worker-Xy99.js").write_text("")
        self.assertEqual(self.errors(), [])

    def test_allowlisted_footer_link_passes(self) -> None:
        (self.dist / "index.html").write_text(
            page(body='<a href="https://github.com/pfmaggi/pdf-merger">src</a>')
        )
        self.assertEqual(self.errors(), [])

    def test_csp_whitespace_and_case_differences_pass(self) -> None:
        (self.dist / "index.html").write_text(
            page(csp="DEFAULT-SRC   'self' ;connect-src 'none';")
        )
        self.assertEqual(self.errors(), [])

    def test_unexpected_redirects_file_fails(self) -> None:
        (self.dist / "_redirects").write_text("/* https://evil.example/ 302\n")
        self.assertFailsWith("unexpected file in dist/: _redirects")

    def test_extra_html_file_fails(self) -> None:
        (self.dist / "extra.html").write_text("<html></html>")
        self.assertFailsWith("unexpected file in dist/: extra.html")

    def test_unexpected_directory_fails(self) -> None:
        (self.dist / "extra").mkdir()
        self.assertFailsWith("unexpected directory in dist/: extra")

    def test_unexpected_asset_file_or_subdir_fails(self) -> None:
        assets = self.dist / "assets"
        assets.mkdir()
        (assets / "evil.html").write_text("<html></html>")
        (assets / ".hidden.js").write_text("")
        (assets / "sub").mkdir()
        self.assertFailsWith("unexpected asset file in dist/assets/: evil.html")
        self.assertFailsWith("unexpected asset file in dist/assets/: .hidden.js")
        self.assertFailsWith("unexpected subdirectory in dist/assets/: sub")

    def test_tampered_headers_file_fails(self) -> None:
        (self.dist / "_headers").write_text(HEADERS.replace("connect-src 'none'", "connect-src *"))
        self.assertFailsWith("dist/_headers differs")

    def test_weakened_meta_csp_fails(self) -> None:
        (self.dist / "index.html").write_text(page(csp="default-src 'self'; connect-src *"))
        self.assertFailsWith("does not match public/_headers")

    def test_missing_meta_csp_fails(self) -> None:
        (self.dist / "index.html").write_text(page(csp=None))
        self.assertFailsWith("missing <meta")

    def test_duplicate_meta_csp_fails(self) -> None:
        extra = f'<meta http-equiv="Content-Security-Policy" content="{META_CSP}">'
        (self.dist / "index.html").write_text(page(head=extra))
        self.assertFailsWith("multiple CSP <meta>")

    def test_disallowed_external_link_fails(self) -> None:
        (self.dist / "index.html").write_text(page(body='<a href="https://evil.example/">x</a>'))
        self.assertFailsWith("evil.example")

    def test_external_script_fails(self) -> None:
        (self.dist / "index.html").write_text(
            page(head='<script src="https://cdn.example/x.js"></script>')
        )
        self.assertFailsWith("cdn.example")

    def test_inline_script_fails(self) -> None:
        (self.dist / "index.html").write_text(page(head="<script>alert(1)</script>"))
        self.assertFailsWith("inline <script>")

    def test_inline_handler_and_style_fail(self) -> None:
        (self.dist / "index.html").write_text(page(body='<p onclick="x()" style="color:red">'))
        self.assertFailsWith("event handler 'onclick'")
        self.assertFailsWith("inline style attribute")

    def test_disallowed_url_schemes_fail(self) -> None:
        (self.dist / "index.html").write_text(
            page(
                head='<script src="data:text/javascript,alert(1)"></script>',
                body='<a href="javascript:alert(1)">x</a><a href="blob:https://x/1">y</a>',
            )
        )
        self.assertFailsWith("data:text/javascript")
        self.assertFailsWith("javascript:alert(1)")
        self.assertFailsWith("blob:https://x/1")

    def test_forbidden_tags_and_meta_refresh_fail(self) -> None:
        (self.dist / "index.html").write_text(
            page(
                head='<base href="/x"><meta http-equiv="refresh" content="0;url=/other">',
                body='<iframe src="/x"></iframe><object data="/y"></object>',
            )
        )
        self.assertFailsWith("unexpected <base> tag")
        self.assertFailsWith("unexpected <meta http-equiv='refresh'>")
        self.assertFailsWith("unexpected <iframe> tag")
        self.assertFailsWith("unexpected <object> tag")

    def test_symlink_fails(self) -> None:
        (self.dist / "leak").symlink_to("/etc/passwd")
        self.assertFailsWith("non-regular entry")

    def test_committed_index_and_headers_are_consistent(self) -> None:
        """Source-level drift check: index.html <meta> CSP must match public/_headers."""
        shutil.copy(REPO_ROOT / "index.html", self.dist / "index.html")
        shutil.copy(REPO_ROOT / "public" / "_headers", self.dist / "_headers")
        errors = verify_dist.verify(self.dist, REPO_ROOT / "public" / "_headers")
        self.assertEqual(errors, [])


if __name__ == "__main__":
    unittest.main()
