import sqlite3

import pytest

from server.brief_sources import (FixtureSearch, SearchAdapter, SearchUnavailable, catalog,
                                  ingest_url, normalize_url, refresh_sources, retrieve)


@pytest.fixture
def db():
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    conn.executescript("""
    CREATE TABLE brief_documents(id TEXT PRIMARY KEY, version TEXT NOT NULL, url TEXT NOT NULL UNIQUE, source_id TEXT NOT NULL, source_entry_id TEXT, body TEXT NOT NULL);
    CREATE VIRTUAL TABLE brief_paragraphs USING fts5(document_id UNINDEXED, version UNINDEXED, paragraph_id UNINDEXED, text, title, tokenize='unicode61');
    CREATE UNIQUE INDEX brief_entry ON brief_documents(source_id, source_entry_id) WHERE source_entry_id IS NOT NULL;
    """)
    return conn


def test_feed_duplicate_revision_and_source_failure(db):
    feed = b'''<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>post-1</id><title>Python</title><link href="https://blog.python.org/post?utm_source=x"/></entry></feed>'''
    article = [b'<html><p>Python is a programming language.</p></html>']
    def fetch(url):
        if 'blog.vuejs.org' in url:
            raise TimeoutError()
        return feed if '/feeds/' in url else article[0]
    first = refresh_sources(db, fetch)
    assert len(first['documents']) == 1 and len(first['errors']) == 1
    again = refresh_sources(db, fetch)
    assert len(catalog(db)['documents']) == 1
    assert first['documents'][0]['id'] == again['documents'][0]['id']
    article[0] = b'<p>Python is a programming language with a new release.</p>'
    revised = refresh_sources(db, fetch)['documents'][0]
    assert revised['id'] == first['documents'][0]['id']
    assert revised['version'] != first['documents'][0]['version']
    assert retrieve(db, 'Python 编程语言')[0]['version'] == revised['version']
    assert retrieve(db, 'quantumzzzz') == []


def test_whitelist_and_search_adapter(db):
    with pytest.raises(ValueError):
        normalize_url('https://blog.python.org.evil.test/a')
    with pytest.raises(ValueError):
        ingest_url(db, 'http://blog.python.org/a')
    with pytest.raises(SearchUnavailable):
        SearchAdapter().search('公开词')
    adapter = FixtureSearch([{'url': 'https://blog.python.org/a'}])
    assert len(adapter.search('公开词')) == 1
    assert adapter.calls == ['公开词']
