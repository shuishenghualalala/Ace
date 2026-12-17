"""Bounded discovery of public documentation pages for Wiki import."""

from __future__ import annotations

from collections import deque
from collections.abc import Callable
from pathlib import PurePosixPath
from posixpath import normpath
from typing import TYPE_CHECKING
from urllib.parse import unquote, urljoin, urlsplit, urlunsplit
from xml.etree import ElementTree

from crew.security.outbound import PublicHttpError, fetch_public_http, parse_public_http_target

if TYPE_CHECKING:
    from protego import Protego


USER_AGENT = "Ace/1.0"
MAX_SITE_PAGES = 24


def web_url_key(url: str) -> str:
    target = parse_public_http_target(url)
    parts = urlsplit(target.url)
    host = f"[{target.host}]" if ":" in target.host else target.host
    if target.port != (443 if target.protocol == "https" else 80):
        host += f":{target.port}"
    return urlunsplit((target.protocol, host, parts.path or "/", parts.query, ""))


class SiteScope:
    def __init__(self, seed: str, path_prefix: str = "") -> None:
        self.seed = web_url_key(seed)
        parts = urlsplit(self.seed)
        self.origin = urlunsplit((parts.scheme, parts.netloc, "", "", ""))
        self.authority = parse_public_http_target(self.seed).authority
        path = parts.path
        default = path
        if not path.endswith("/") and PurePosixPath(path).suffix:
            default = str(PurePosixPath(path).parent)
        prefix = path_prefix or default
        if not prefix.startswith("/") or "?" in prefix or "#" in prefix or "\\" in prefix:
            raise ValueError("目录路径必须以 / 开头")
        self.path_prefix = normpath(unquote(prefix)).rstrip("/") or "/"
        if not self.contains(self.seed):
            raise ValueError("文档入口不在指定目录范围内")

    def same_origin(self, url: str) -> bool:
        try:
            return parse_public_http_target(url).authority == self.authority
        except ValueError:
            return False

    def contains(self, url: str) -> bool:
        if not self.same_origin(url):
            return False
        decoded_path = unquote(urlsplit(url).path or "/")
        if "\\" in decoded_path:
            return False
        path = normpath(decoded_path)
        return self.path_prefix == "/" or path == self.path_prefix or path.startswith(self.path_prefix + "/")

    def fetch(self, url: str, allowed: Callable[[str], bool]) -> tuple[str, bytes, str, str]:
        return fetch_public_http(
            url, timeout=8.0, max_bytes=2_000_000,
            headers={"User-Agent": USER_AGENT}, allowed_targets={self.authority}, url_allowed=allowed,
        )

    def robots(self) -> Protego:
        from protego import Protego

        try:
            _, raw, _, _ = self.fetch(self.origin + "/robots.txt", self.same_origin)
        except PublicHttpError as exc:
            if exc.status not in {404, 410}:
                raise
            raw = b""
        return Protego.parse(raw.decode("utf-8-sig", errors="replace"))


def discover_site(scope: SiteScope) -> tuple[list[dict[str, str]], list[str]]:
    from markdownify import BeautifulSoup

    robots = scope.robots()

    def can_visit(url: str) -> bool:
        return scope.contains(url) and robots.can_fetch(url, USER_AGENT)

    if not can_visit(scope.seed):
        raise ValueError("robots.txt 不允许抓取此入口")
    candidates: dict[str, str] = {scope.seed: ""}
    warnings: list[str] = []

    def add(url: str, title: str = "") -> str | None:
        if not can_visit(url):
            return None
        key = web_url_key(url)
        if key in candidates or len(candidates) < MAX_SITE_PAGES:
            candidates[key] = candidates.get(key) or title[:160]
            return key
        return None

    def can_read_sitemap(url: str) -> bool:
        return scope.same_origin(url) and robots.can_fetch(url, USER_AGENT)

    sitemaps = deque(list(robots.sitemaps) or [scope.origin + "/sitemap.xml"])
    seen_sitemaps: set[str] = set()
    while sitemaps and len(seen_sitemaps) < 3 and len(candidates) < MAX_SITE_PAGES:
        url = sitemaps.popleft()
        if url in seen_sitemaps or not can_read_sitemap(url):
            continue
        seen_sitemaps.add(url)
        try:
            _, raw, _, _ = scope.fetch(url, can_read_sitemap)
            xml = raw.decode("utf-8-sig")
            if "<!DOCTYPE" in xml.upper():
                raise ValueError("不支持包含 DTD 的 sitemap")
            root = ElementTree.fromstring(xml)
        except PublicHttpError as exc:
            if exc.status not in {404, 410}:
                warnings.append(f"sitemap 读取失败 {url}: {exc}")
            continue
        except (OSError, ValueError, ElementTree.ParseError) as exc:
            warnings.append(f"sitemap 读取失败 {url}: {exc}")
            continue
        if root.tag.rsplit("}", 1)[-1] == "sitemapindex":
            sitemaps.extend(node.text.strip() for node in root.findall("./{*}sitemap/{*}loc") if node.text)
        else:
            for node in root.findall("./{*}url/{*}loc"):
                if node.text:
                    add(node.text.strip())
                if len(candidates) >= MAX_SITE_PAGES:
                    break

    queue = deque([(scope.seed, 0)])
    visited: set[str] = set()
    while queue and len(visited) < 8:
        url, depth = queue.popleft()
        if url in visited:
            continue
        visited.add(url)
        try:
            final_url, raw, media_type, charset = scope.fetch(url, can_visit)
            if media_type not in {"text/html", "application/xhtml+xml"}:
                continue
            tree = BeautifulSoup(raw.decode(charset, errors="replace"), "html.parser")
        except (OSError, ValueError, LookupError) as exc:
            warnings.append(f"目录页读取失败 {url}: {exc}")
            continue
        if tree.title:
            candidates[url] = tree.title.get_text(" ", strip=True)[:160]
        for link in tree.find_all("a", href=True):
            try:
                href = urljoin(final_url, link["href"])
            except ValueError:
                continue
            key = add(href, link.get_text(" ", strip=True))
            if key and depth < 1 and key not in visited:
                queue.append((key, depth + 1))
    return [{"url": url, "title": title or url} for url, title in candidates.items()], warnings
