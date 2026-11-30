"""teach's docs.py: a documentation site's pages saved as text files, with an index, from a local site only."""
import functools
import http.server
import pathlib
import subprocess
import sys
import tempfile
import textwrap
import threading
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
DOCS = ROOT / "skills" / "everyday" / "teach" / "scripts" / "docs.py"

PAGE = """\
<!doctype html>
<html><head><title>{title} | Tool</title><script>var tracking = 1;</script></head>
<body>
<nav><a href="/docs/">Home</a> <a href="/docs/guide/start.html">Start</a> <a href="/docs/api/client.html">Client</a></nav>
<main>
<h1>{title}<a class="headerlink" href="#x">¶</a></h1>
<p>{body}</p>
<pre><code>def run():
    return 1
</code></pre>
<ul><li>first point</li><li>second point</li></ul>
</main>
<footer>Copyright footer text</footer>
</body></html>
"""


class Quiet(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, ".md": "text/markdown"}

    def log_message(self, *args):
        pass


class DocsSite(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.base = pathlib.Path(self.tmp.name).resolve()
        self.site = self.base / "site"
        self.site.mkdir()
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Quiet, directory=str(self.site)))
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.out = self.base / "out"

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.tmp.cleanup()

    def write(self, path, text):
        target = self.site / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(textwrap.dedent(text))

    def html_pages(self):
        self.write("docs/index.html", PAGE.format(title="Tool docs", body="Welcome to the tool."))
        self.write("docs/guide/start.html", PAGE.format(title="Getting started", body="Install it and run it today."))
        self.write("docs/api/client.html", PAGE.format(title="Client API", body="The client sends requests."))
        self.write("blog/post.html", PAGE.format(title="Blog post", body="Not documentation."))

    def docs(self, *extra, url=None):
        return subprocess.run([sys.executable, str(DOCS), url or f"{self.url}/docs/", "--out", str(self.out),
                               "--timeout", "5", *extra], capture_output=True, text=True, timeout=120)

    def index_rows(self):
        lines = (self.out / "index.md").read_text().splitlines()
        start = lines.index("| --- | --- | --- | --- | --- |") + 1
        rows = []
        for line in lines[start:]:
            if not line.startswith("| "):
                break
            rows.append([cell.strip() for cell in line.strip("|").split(" | ")])
        return rows

    def test_llms_txt_markdown_pages_are_saved_by_section_with_failures_reported(self):
        self.write("docs/llms.txt", f"""\
            # Tool

            > Tool does things.

            Intro mentioning [a page inline]({self.url}/docs/inline.md), which is not a listed page.

            ## Getting started

            - [Install](/docs/install.md): how to install
            - [Quickstart](quickstart.md)

            ## Reference

            - [CLI](/docs/reference/cli.md)
            - [Missing](/docs/reference/missing.md)
            - [Everything](/docs/llms-full.txt)
            - [Elsewhere](https://example.invalid/page.md)
            """)
        self.write("docs/install.md", "# Install\n\nRun the installer with one command.\n")
        self.write("docs/quickstart.md", "# Quickstart\n\nCreate a project then run it.\n")
        self.write("docs/reference/cli.md", "# CLI\n\n```sh\n# a comment in code\ntool run\n```\n\nFlags follow.\n")
        result = self.docs()
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(result.stdout.splitlines(), [
            f"source: llms.txt (markdown pages) {self.url}/docs/llms.txt",
            "pages: 3 saved, 1 failed, 1 off-site link skipped",
            "words: 29",
            "sections:",
            "  Getting started: 2 pages, 16 words",
            "  Reference: 1 page, 13 words",
            f"failed: {self.url}/docs/reference/missing.md (HTTP 404)",
            f"index: {self.out / 'index.md'}",
        ])
        self.assertEqual(self.index_rows(), [
            ["Getting started", "Install", "8", "getting-started/install.md", f"{self.url}/docs/install.md"],
            ["Getting started", "Quickstart", "8", "getting-started/quickstart.md", f"{self.url}/docs/quickstart.md"],
            ["Reference", "CLI", "13", "reference/reference-cli.md", f"{self.url}/docs/reference/cli.md"],
        ])
        self.assertEqual((self.out / "getting-started" / "install.md").read_text(),
                         "# Install\n\nRun the installer with one command.\n")
        self.assertIn("# a comment in code", (self.out / "reference" / "reference-cli.md").read_text())
        self.assertTrue((self.out / "llms.txt").read_text().startswith("# Tool"))
        self.assertIn(f"- {self.url}/docs/reference/missing.md (HTTP 404)", (self.out / "index.md").read_text())

    def test_llms_full_txt_is_split_at_top_level_headings_outside_code(self):
        self.write("llms-full.txt", """\
            ---
            url: /docs/guide/start.md
            ---
            # Getting started

            Install the tool.

            ```sh
            # not a page heading
            tool init
            ```

            ---
            url: /docs/api/client.md
            ---
            # Client API

            The client sends requests.
            """)
        result = self.docs()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(f"source: llms-full.txt {self.url}/llms-full.txt", result.stdout)
        self.assertIn("pages: 2 saved, 0 failed", result.stdout)
        rows = self.index_rows()
        self.assertEqual([(r[0], r[1], r[3]) for r in rows],
                         [("guide", "Getting started", "guide/start.md"), ("api", "Client API", "api/client.md")])
        start = (self.out / "guide" / "start.md").read_text()
        self.assertIn("# not a page heading", start)
        self.assertNotIn("Client API", start)
        self.assertNotIn("url:", start)

    def test_a_sitemap_lists_the_html_pages_under_the_docs_root(self):
        self.html_pages()
        self.write("sitemap.xml", f"""\
            <?xml version="1.0" encoding="UTF-8"?>
            <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
              <url><loc>{self.url}/docs/</loc></url>
              <url><loc>{self.url}/docs/guide/start.html</loc></url>
              <url><loc>{self.url}/docs/guide/advanced.html</loc></url>
              <url><loc>{self.url}/docs/api/client.html</loc></url>
              <url><loc>{self.url}/blog/post.html</loc></url>
            </urlset>
            """)
        result = self.docs()
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn(f"source: sitemap.xml {self.url}/sitemap.xml", result.stdout)
        self.assertIn("pages: 3 saved, 1 failed", result.stdout)
        self.assertIn(f"failed: {self.url}/docs/guide/advanced.html (HTTP 404)", result.stdout)
        rows = self.index_rows()
        self.assertEqual([(r[0], r[1], r[3]) for r in rows], [
            ("(top)", "Tool docs", "top/tool-docs.md"),
            ("guide", "Getting started", "guide/start.md"),
            ("api", "Client API", "api/client.md"),
        ])
        text = (self.out / "guide" / "start.md").read_text()
        self.assertEqual(text, "# Getting started\n\nInstall it and run it today.\n\n```\ndef run():\n    return 1\n```\n\n"
                               "- first point\n- second point\n")

    def test_without_llms_txt_or_sitemap_the_navigation_lists_the_pages(self):
        self.html_pages()
        result = self.docs()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(f"source: navigation {self.url}/docs/", result.stdout)
        self.assertIn("pages: 3 saved, 0 failed", result.stdout)
        self.assertNotIn("Blog post", (self.out / "index.md").read_text())

    def test_max_pages_caps_the_downloads(self):
        self.html_pages()
        result = self.docs("--max-pages", "2")
        self.assertIn("pages: 2 saved, 0 failed (capped at --max-pages 2 of 3)", result.stdout)
        self.assertEqual(len(self.index_rows()), 2)

    def test_a_rerun_replaces_its_own_output_and_refuses_a_foreign_folder(self):
        self.html_pages()
        self.docs()
        (self.out / "guide" / "stale.md").write_text("old")
        self.assertEqual(self.docs().returncode, 0)
        self.assertFalse((self.out / "guide" / "stale.md").exists())

        foreign = self.base / "mine"
        foreign.mkdir()
        (foreign / "notes.txt").write_text("keep")
        result = subprocess.run([sys.executable, str(DOCS), f"{self.url}/docs/", "--out", str(foreign)],
                                capture_output=True, text=True, timeout=60)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("did not write", result.stderr)
        self.assertEqual((foreign / "notes.txt").read_text(), "keep")

    def test_a_site_with_no_page_list_exits_2(self):
        result = self.docs()
        self.assertEqual(result.returncode, 2)
        self.assertIn("found no llms.txt, llms-full.txt, sitemap.xml, or navigation links", result.stderr)
        self.assertFalse(self.out.exists())


if __name__ == "__main__":
    unittest.main()
