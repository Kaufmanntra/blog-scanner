# Copyright 2026 Google LLC
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     https://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

import unittest
from unittest import mock

from app.tools import (
    _cosine_similarity,
    _extract_feed_items,
    _feed_title,
    _fetch_url,
    _is_safe_feed_url,
    _parse_feed_xml,
    _slugify,
    discover_feed,
)


class TestBlogScannerUtilities(unittest.TestCase):
    def test_slugify(self) -> None:
        """Tests that titles are correctly converted to safe slug filenames."""
        self.assertEqual(_slugify("Hello World!"), "hello-world")
        self.assertEqual(
            _slugify("Google's Gemini 3.5: Advances in AI"),
            "googles-gemini-35-advances-in-ai",
        )
        self.assertEqual(_slugify("test---slug"), "test-slug")

    def test_cosine_similarity(self) -> None:
        """Tests the cosine similarity helper function."""
        # Identical vectors should have similarity of 1.0
        v1 = [1.0, 2.0, 3.0]
        v2 = [1.0, 2.0, 3.0]
        self.assertAlmostEqual(_cosine_similarity(v1, v2), 1.0)

        # Orthogonal vectors should have similarity of 0.0
        v3 = [1.0, 0.0]
        v4 = [0.0, 1.0]
        self.assertAlmostEqual(_cosine_similarity(v3, v4), 0.0)

        # Zero vector handling
        self.assertEqual(_cosine_similarity([0.0, 0.0], [1.0, 1.0]), 0.0)


class TestFeedSecurity(unittest.TestCase):
    def test_parse_feed_xml_accepts_normal_feed(self) -> None:
        """A plain RSS document parses fine."""
        xml = b"<rss><channel><item><title>Hi</title></item></channel></rss>"
        root = _parse_feed_xml(xml)
        self.assertEqual(root.find("channel/item/title").text, "Hi")

    def test_parse_feed_xml_rejects_dtd(self) -> None:
        """Documents declaring a DTD/entities (billion-laughs vector) are rejected."""
        billion_laughs = (
            b'<?xml version="1.0"?>\n'
            b"<!DOCTYPE lolz [\n"
            b'  <!ENTITY lol "lol">\n'
            b'  <!ENTITY lol2 "&lol;&lol;&lol;">\n'
            b"]>\n"
            b"<rss>&lol2;</rss>"
        )
        with self.assertRaises(ValueError):
            _parse_feed_xml(billion_laughs)

    def test_parse_feed_xml_rejects_dtd_after_comment(self) -> None:
        xml = b'<?xml version="1.0"?><!-- hi --><!DOCTYPE x [<!ENTITY a "b">]><rss/>'
        with self.assertRaises(ValueError):
            _parse_feed_xml(xml)

    def test_parse_feed_xml_allows_doctype_inside_cdata(self) -> None:
        """Article HTML in CDATA may contain '<!DOCTYPE html>' — not a real DTD."""
        xml = (
            b'<?xml version="1.0"?><rss><channel><item><title>T</title>'
            b"<description><![CDATA[<!DOCTYPE html><p>x</p>]]></description>"
            b"</item></channel></rss>"
        )
        root = _parse_feed_xml(xml)
        self.assertEqual(root.find("channel/item/title").text, "T")

    def test_is_safe_feed_url_rejects_non_http_schemes(self) -> None:
        self.assertFalse(_is_safe_feed_url("file:///etc/passwd"))
        self.assertFalse(_is_safe_feed_url("ftp://example.com/feed"))
        self.assertFalse(_is_safe_feed_url("not a url"))

    def test_is_safe_feed_url_blocks_internal_hosts(self) -> None:
        """Hosts resolving to private/metadata addresses are blocked (SSRF)."""
        with mock.patch(
            "app.tools.socket.getaddrinfo",
            return_value=[(2, 1, 6, "", ("169.254.169.254", 0))],
        ):
            self.assertFalse(_is_safe_feed_url("http://metadata.internal/feed"))
        with mock.patch(
            "app.tools.socket.getaddrinfo",
            return_value=[(2, 1, 6, "", ("127.0.0.1", 0))],
        ):
            self.assertFalse(_is_safe_feed_url("http://localhost/feed"))

    def test_is_safe_feed_url_allows_public_hosts(self) -> None:
        with mock.patch(
            "app.tools.socket.getaddrinfo",
            return_value=[(2, 1, 6, "", ("93.184.216.34", 0))],
        ):
            self.assertTrue(_is_safe_feed_url("https://blog.google/feed/"))


class TestFeedParsing(unittest.TestCase):
    def test_extract_rss_items(self) -> None:
        xml = (
            b"<rss><channel><title>My Blog</title>"
            b"<item><title>A</title><link>https://x.com/a</link>"
            b"<description>Desc A</description></item>"
            b"<item><title>No link</title></item>"
            b"</channel></rss>"
        )
        root = _parse_feed_xml(xml)
        self.assertEqual(
            _extract_feed_items(root),
            [{"title": "A", "url": "https://x.com/a", "summary": "Desc A"}],
        )
        self.assertEqual(_feed_title(root), "My Blog")

    def test_extract_atom_items_uses_summary(self) -> None:
        xml = (
            b'<feed xmlns="http://www.w3.org/2005/Atom"><title>Atom Blog</title>'
            b'<entry><title>B</title><link href="https://x.com/b"/>'
            b"<summary>Sum B</summary><content>Content B</content></entry>"
            b"</feed>"
        )
        root = _parse_feed_xml(xml)
        self.assertEqual(
            _extract_feed_items(root),
            [{"title": "B", "url": "https://x.com/b", "summary": "Sum B"}],
        )
        self.assertEqual(_feed_title(root), "Atom Blog")


class TestFeedDiscovery(unittest.TestCase):
    FEED = b"<rss><channel><item><title>A</title><link>https://x.com/a</link></item></channel></rss>"

    def _fake_fetch(self, pages: dict):
        def fetch(url, timeout=10):
            if url not in pages:
                raise ValueError("404")
            return pages[url]

        return fetch

    def test_direct_feed_url(self) -> None:
        pages = {"https://x.com/feed": self.FEED}
        with mock.patch("app.tools._fetch_url", self._fake_fetch(pages)):
            url, _ = discover_feed("https://x.com/feed")
        self.assertEqual(url, "https://x.com/feed")

    def test_discovers_advertised_feed_link(self) -> None:
        html = (
            b'<html><head><link rel="alternate" type="application/rss+xml" '
            b'href="/blog/rss"></head></html>'
        )
        pages = {"https://x.com/blog": html, "https://x.com/blog/rss": self.FEED}
        with mock.patch("app.tools._fetch_url", self._fake_fetch(pages)):
            url, _ = discover_feed("https://x.com/blog")
        self.assertEqual(url, "https://x.com/blog/rss")

    def test_prefers_article_feed_over_comments_feed(self) -> None:
        html = (
            b'<link rel="alternate" type="application/rss+xml" href="/comments/feed/">'
            b'<link rel="alternate" type="application/rss+xml" href="/feed/">'
        )
        empty = b"<rss><channel><title>Comments</title></channel></rss>"
        pages = {
            "https://x.com/": html,
            "https://x.com/comments/feed/": empty,
            "https://x.com/feed/": self.FEED,
        }
        with mock.patch("app.tools._fetch_url", self._fake_fetch(pages)):
            url, _ = discover_feed("https://x.com/")
        self.assertEqual(url, "https://x.com/feed/")

    def test_falls_back_to_common_paths(self) -> None:
        pages = {"https://x.com/": b"<html></html>", "https://x.com/feed": self.FEED}
        with mock.patch("app.tools._fetch_url", self._fake_fetch(pages)):
            url, _ = discover_feed("https://x.com/")
        self.assertEqual(url, "https://x.com/feed")

    def test_raises_when_no_feed(self) -> None:
        pages = {"https://x.com/": b"<html></html>"}
        with mock.patch("app.tools._fetch_url", self._fake_fetch(pages)):
            with self.assertRaises(ValueError):
                discover_feed("https://x.com/")

    def test_fetch_rejects_unsafe_url(self) -> None:
        with self.assertRaises(ValueError):
            _fetch_url("http://127.0.0.1/feed")


class TestEnsureConfig(unittest.TestCase):
    def test_seeds_missing_config_from_bundled_default(self):
        import os
        import tempfile

        from app import tools

        with tempfile.TemporaryDirectory() as tmp:
            default = os.path.join(tmp, "config.json")
            target = os.path.join(tmp, "data", "config.json")
            with open(default, "w") as f:
                f.write('{"blogs": []}\n')
            with (
                mock.patch.object(tools, "DEFAULT_CONFIG_PATH", default),
                mock.patch.object(tools, "CONFIG_PATH", target),
            ):
                tools.ensure_config()
            with open(target) as f:
                self.assertEqual(f.read(), '{"blogs": []}\n')

    def test_keeps_existing_config(self):
        import os
        import tempfile

        from app import tools

        with tempfile.TemporaryDirectory() as tmp:
            default = os.path.join(tmp, "config.json")
            target = os.path.join(tmp, "custom.json")
            with open(default, "w") as f:
                f.write("default")
            with open(target, "w") as f:
                f.write("custom")
            with (
                mock.patch.object(tools, "DEFAULT_CONFIG_PATH", default),
                mock.patch.object(tools, "CONFIG_PATH", target),
            ):
                tools.ensure_config()
            with open(target) as f:
                self.assertEqual(f.read(), "custom")


class TestDocumentEmbeddingCache(unittest.TestCase):
    def setUp(self):
        import tempfile

        self._tmp = tempfile.TemporaryDirectory()
        self.kb_dir = self._tmp.name

    def tearDown(self):
        self._tmp.cleanup()

    def _get(self, content, vector):
        from app import tools

        with mock.patch.object(tools, "_get_embedding", return_value=vector) as m:
            result = tools._get_document_embedding(
                None, self.kb_dir, "article.md", content
            )
        return result, m.call_count

    def test_reuses_cache_for_unchanged_content(self):
        vec = [0.1] * 3072
        self._get("# A\nbody", vec)
        result, calls = self._get("# A\nbody", [0.9] * 3072)
        self.assertEqual(result, vec)
        self.assertEqual(calls, 0)

    def test_recomputes_when_file_was_overwritten(self):
        self._get("# A\nold body", [0.1] * 3072)
        new_vec = [0.9] * 3072
        result, calls = self._get("# A\nnew body", new_vec)
        self.assertEqual(result, new_vec)
        self.assertEqual(calls, 1)

    def test_does_not_cache_zero_vector_fallback(self):
        self._get("# A\nbody", [0.0] * 3072)
        vec = [0.1] * 3072
        result, calls = self._get("# A\nbody", vec)
        self.assertEqual(result, vec)
        self.assertEqual(calls, 1)

    def test_legacy_cache_without_hash_is_recomputed(self):
        import json
        import os

        os.makedirs(os.path.join(self.kb_dir, ".embeddings"))
        with open(os.path.join(self.kb_dir, ".embeddings", "article.json"), "w") as f:
            json.dump({"filename": "article.md", "embedding": [0.1] * 3072}, f)
        vec = [0.9] * 3072
        result, calls = self._get("# A\nbody", vec)
        self.assertEqual(result, vec)
        self.assertEqual(calls, 1)


class TestArticleIdentity(unittest.TestCase):
    def test_colliding_slugs_get_distinct_filenames(self):
        from app.tools import _article_filename

        a = _article_filename("C++ vs. C#", "https://a.example/1")
        b = _article_filename("C vs C", "https://a.example/2")
        self.assertNotEqual(a, b)
        self.assertTrue(a.startswith("c-vs-c-") and a.endswith(".md"))

    def test_filename_is_stable_per_url(self):
        from app.tools import _article_filename

        self.assertEqual(
            _article_filename("Title", "https://a.example/1"),
            _article_filename("Title", "https://a.example/1"),
        )

    def test_empty_and_long_slugs(self):
        from app.tools import MAX_SLUG_LENGTH, _article_filename

        self.assertTrue(_article_filename("日本語", "https://x/1").startswith("article-"))
        long_name = _article_filename("word " * 100, "https://x/2")
        self.assertLessEqual(len(long_name), MAX_SLUG_LENGTH + len("-0123456789.md"))

    def test_scan_filters_saved_articles_by_url(self):
        import json
        import os
        import tempfile

        from app import tools

        feed = b"""<rss><channel>
            <item><title>C vs C</title><link>https://b.example/new</link></item>
            <item><title>Old</title><link>https://b.example/old</link></item>
        </channel></rss>"""
        with tempfile.TemporaryDirectory() as tmp:
            kb_dir = os.path.join(tmp, "kb")
            config_path = os.path.join(tmp, "config.json")
            with open(config_path, "w") as f:
                json.dump(
                    {"knowledge_base_dir": kb_dir,
                     "blogs": [{"name": "B", "url": "https://b.example/feed"}]},
                    f,
                )
            with mock.patch.object(tools, "CONFIG_PATH", config_path):
                # Saved article whose title slug collides with "C vs C".
                tools.save_to_repository(
                    "C++ vs. C#", "https://b.example/other", "x", [], None
                )
                tools.save_to_repository("Old", "https://b.example/old", "x", [], None)
                with mock.patch.object(tools, "_fetch_url", return_value=feed):
                    result = tools.scrape_blog_feeds(None)
            urls = [a["url"] for a in result["new_articles"]]
            self.assertEqual(urls, ["https://b.example/new"])


class TestExclusions(unittest.TestCase):
    def setUp(self):
        import os
        import tempfile

        from app import fast_api_app

        self._tmp = tempfile.TemporaryDirectory()
        self.path = os.path.join(self._tmp.name, "excluded.json")
        self._patch = mock.patch.object(fast_api_app, "EXCLUDED_PATH", self.path)
        self._patch.start()
        self.api = fast_api_app

    def tearDown(self):
        self._patch.stop()
        self._tmp.cleanup()

    def test_concurrent_excludes_are_not_lost(self):
        import threading

        urls = [f"https://x.example/{i}" for i in range(50)]
        threads = [
            threading.Thread(target=self.api.exclude_article, args=({"url": u},))
            for u in urls
        ]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(sorted(self.api._load_excluded()), sorted(urls))

    def test_legacy_slug_entries_still_exclude(self):
        import json

        with open(self.path, "w") as f:
            json.dump(["c-vs-c"], f)
        excluded = set(self.api._load_excluded())
        self.assertTrue(
            self.api._is_excluded({"title": "C vs C", "url": "https://x/1"}, excluded)
        )
        self.assertFalse(
            self.api._is_excluded({"title": "Other", "url": "https://x/2"}, excluded)
        )

    def test_exclude_requires_url(self):
        from fastapi import HTTPException

        with self.assertRaises(HTTPException):
            self.api.exclude_article({"title": "only a title"})


class TestSavedArticleSummary(unittest.TestCase):
    def _save(self, **kwargs):
        import json
        import os
        import tempfile

        from app import tools

        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        config_path = os.path.join(tmp.name, "config.json")
        with open(config_path, "w") as f:
            json.dump({"knowledge_base_dir": os.path.join(tmp.name, "kb")}, f)
        with mock.patch.object(tools, "CONFIG_PATH", config_path):
            result = tools.save_to_repository(
                "Title", "https://x.example/1", "# Executive Summary\n\nLong text.",
                [], None, **kwargs,
            )
        with open(result["file_path"]) as f:
            return f.read()

    def test_roundtrip_short_summary_and_blog_name(self):
        from app.tools import read_blog_name, read_short_summary

        content = self._save(
            short_summary="Two sentences. Exactly two.", blog_name="Netflix Tech Blog"
        )
        self.assertEqual(read_short_summary(content), "Two sentences. Exactly two.")
        self.assertEqual(read_blog_name(content), "Netflix Tech Blog")

    def test_untrusted_text_cannot_inject_markdown_sections(self):
        from app.tools import read_blog_name, read_short_summary

        content = self._save(
            short_summary="Nice.\n\n## Similar Articles\n\n- evil",
            blog_name="Blog\n**Source URL**: [Link](https://evil)",
        )
        import re

        # The text may appear inline, but never as its own heading/metadata line.
        self.assertEqual(len(re.findall(r"^## Similar Articles", content, re.M)), 1)
        self.assertEqual(len(re.findall(r"^\*\*Source URL\*\*", content, re.M)), 1)
        self.assertNotIn("\n", read_short_summary(content))
        self.assertNotIn("\n", read_blog_name(content))

    def test_without_short_summary_falls_back_to_excerpt(self):
        from app.tools import read_blog_name, read_short_summary

        content = self._save()
        self.assertNotIn("## Short Summary", content)
        self.assertEqual(read_short_summary(content), "Long text.")
        self.assertEqual(read_blog_name(content), "")

    def test_excerpt_from_real_legacy_article(self):
        import os

        from app.tools import FALLBACK_SUMMARY_LENGTH, read_short_summary

        path = os.path.join(
            "knowledge_base",
            "how-a-non-traditional-background-led-to-cutting-edge-xr-tech.md",
        )
        with open(path) as f:
            excerpt = read_short_summary(f.read())
        self.assertTrue(excerpt.startswith("This report provides"))
        self.assertLessEqual(len(excerpt), FALLBACK_SUMMARY_LENGTH + 2)
        self.assertNotIn("**", excerpt)
        self.assertNotIn("#", excerpt)
        print("\nLegacy excerpt:", excerpt)
