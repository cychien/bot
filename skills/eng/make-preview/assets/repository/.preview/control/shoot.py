"""Open the release in a real browser and photograph it. This process runs the preview's page JavaScript, so it holds
no Fly or GitHub credential, and the browser reaches only the preview's own origins and the owner's test origins."""
from __future__ import annotations

import dataclasses
import re
import urllib.parse
from pathlib import Path, PurePosixPath
from typing import NamedTuple

import preview_request
from contracts import Evidence, Live, Plan, Released, Screenshot

VIEWPORT = {"width": 1280, "height": 800}
NAVIGATION_MS = 30_000
SETTLE_MS = 5_000


def origin_of(url: str) -> str:
    parts = urllib.parse.urlsplit(url)
    return f"{parts.scheme}://{parts.netloc}"


def same_page(url: str, origin: str, path: str) -> bool:
    def page(of: str) -> tuple[str, str, list[tuple[str, str]]]:
        parts = urllib.parse.urlsplit(of)
        return origin_of(of), urllib.parse.unquote(parts.path), urllib.parse.parse_qsl(parts.query, keep_blank_values=True)
    return page(url) == page(origin + path.split("#", 1)[0])


def signed_in(chain: list[str], origin: str, path: str) -> bool:
    """Whether the sign-in route, the first URL of a visit's redirect chain, sent the reviewer on to `path`: the route
    redirects only once it has made the session."""
    return len(chain) >= 2 and same_page(chain[1], origin, path)


def broken_request(origin: str, url: str, resource_type: str, failure: str | None) -> bool:
    """A request the page itself cancelled (a navigation, an AbortController) is not the server failing."""
    return (origin_of(url) == origin and resource_type in ("fetch", "xhr", "document")
            and (failure or "") != "net::ERR_ABORTED")


@dataclasses.dataclass(frozen=True)
class Visit:
    target: Live
    path: str
    url: str
    selector: str | None
    png: PurePosixPath
    name: str
    full_page: bool
    stays: bool


class Visits(NamedTuple):
    smoke: tuple[Visit, ...]
    named: tuple[Visit, ...]


def visits(plan: Plan, released: Released) -> Visits:
    smoke, named = [], []
    for target in released.targets:
        for name, path in (("/", "/"), *((s.name, s.path) for s in target.surface.scenarios)):
            smoke.append(Visit(target, path, target.entry_url(path, "reviewer"), None,
                               PurePosixPath(f"smoke-{len(smoke) + 1}.png"), f"{target.name} {name}", False, False))
    for shot in preview_request.shots_of(plan.request):
        target = released.target(shot.target)
        named.append(Visit(target, shot.path, target.entry_url(shot.path, plan.request.session), shot.selector,
                           PurePosixPath(f"shot-{len(named) + 1}.png"),
                           f"{target.name}:{shot.path}" if shot.target else shot.path, shot.selector is None, True))
    return Visits(tuple(smoke), tuple(named))


def _visit(context, visit: Visit, out: Path, allowed: frozenset[str]) -> str | None:
    """Open one page and photograph it; the reason it failed, or None."""
    from playwright.sync_api import Error, TimeoutError

    origin = visit.target.origin
    url = visit.url
    errors: list[str] = []
    broken: list[str] = []
    page = context.new_page()
    page.on("pageerror", lambda e: errors.append(str(e).split("\n")[0][:200]))

    def response(r):
        if origin_of(r.url) == origin and r.status >= 400 and r.request.resource_type in ("fetch", "xhr"):
            broken.append(f"{r.request.method} {urllib.parse.urlsplit(r.url).path} answered {r.status}")

    def redirected(request):
        if request.redirected_from is not None and origin_of(request.url) not in allowed:
            broken.append(f"{urllib.parse.urlsplit(request.redirected_from.url).path} redirected to {origin_of(request.url)}")

    def failed(request):
        if broken_request(origin, request.url, request.resource_type, request.failure):
            broken.append(f"{request.method} {urllib.parse.urlsplit(request.url).path} failed: {request.failure}")

    page.on("request", redirected)
    page.on("response", response)
    page.on("requestfailed", failed)
    try:
        answer = page.goto(url, wait_until="load", timeout=NAVIGATION_MS)
        if answer is None or answer.status >= 400:
            return f"{visit.name}: the page answered {answer.status if answer else 'nothing'}"
        if origin_of(answer.url) != origin or origin_of(page.url) != origin:
            return f"{visit.name}: the page left the preview for {origin_of(page.url)}"
        if visit.url != origin + visit.path:
            chain, request = [], answer.request
            while request is not None:
                chain.insert(0, request.url)
                request = request.redirected_from
            if not signed_in(chain, origin, visit.path):
                return f"{visit.name}: the sign-in route did not sign the reviewer in and send them on to {visit.path}"
        revision = answer.headers.get("x-preview-revision")
        if revision and revision != visit.target.revision:
            return f"{visit.name}: the page is from revision {revision}, not {visit.target.revision}"
        try:
            page.wait_for_load_state("networkidle", timeout=SETTLE_MS)
        except TimeoutError:
            pass
        if errors:
            return f"{visit.name}: the page threw {errors[0]}"
        if visit.stays and not same_page(page.url, origin, visit.path):
            moved = urllib.parse.urlsplit(page.url)
            return f"{visit.name}: the page moved on to {moved.path}{'?' + moved.query if moved.query else ''}; name the page it ends on"
        if broken:
            return f"{visit.name}: {broken[0]}"
        if visit.selector is not None:
            found = page.locator(visit.selector)
            try:
                count = found.count()
            except Error:
                return f"{visit.name}: {visit.selector} is not a valid CSS selector"
            if count == 0:
                return f"{visit.name}: nothing on the page matches {visit.selector}"
            if count > 1:
                return f"{visit.name}: {count} elements match {visit.selector}; name one"
            if not found.is_visible():
                return f"{visit.name}: {visit.selector} is on the page but not visible"
            found.screenshot(path=str(out), timeout=NAVIGATION_MS)
        else:
            page.screenshot(path=str(out), full_page=visit.full_page, timeout=NAVIGATION_MS)
        return None
    except TimeoutError:
        return f"{visit.name}: the page did not load in {NAVIGATION_MS // 1000} s"
    except Error as e:
        return f"{visit.name}: the browser could not open it ({str(e).split(chr(10))[0][:160]})"
    finally:
        page.close()


def _context(browser, allowed: frozenset[str]):
    context = browser.new_context(viewport=VIEWPORT, accept_downloads=False, service_workers="block")

    def route(r):
        url = r.request.url
        if url.startswith(("data:", "blob:")) or origin_of(url) in allowed:
            r.continue_()
        else:
            r.abort("blockedbyclient")

    def socket(ws):
        if origin_of(ws.url.replace("ws", "http", 1)) in allowed:
            ws.connect_to_server()
        else:
            ws.close()

    context.route("**/*", route)
    context.route_web_socket(re.compile(".*"), socket)
    return context


def capture(plan: Plan, released: Released, artifact_dir: Path, launch=None) -> Evidence:
    """Photograph every smoke page and named shot, each group in a context of its own, so a signed-out request's shots
    carry no reviewer session. A page that does not load, throws, has a failed same-origin request,
    answers for another revision, or lacks a unique visible element for its selector is a failure; failures are listed,
    never raised, so the boot job can report each one."""
    artifact_dir.mkdir(parents=True, exist_ok=True)
    allowed = frozenset({t.origin for t in released.targets} | plan.browser_test_origins)
    smoke, named = visits(plan, released)
    failures: list[str] = []
    done: dict[str, list[Screenshot]] = {"smoke": [], "named": []}
    from playwright.sync_api import sync_playwright

    with sync_playwright() as pw:
        browser = launch(pw) if launch else pw.chromium.launch()
        try:
            for kind, group in (("smoke", smoke), ("named", named)):
                context = _context(browser, allowed)
                try:
                    for visit in group:
                        why = _visit(context, visit, artifact_dir / visit.png, allowed)
                        if why:
                            failures.append(why)
                        else:
                            done[kind].append(Screenshot(visit.name, visit.path, visit.png))
                finally:
                    context.close()
        finally:
            browser.close()
    return Evidence(released.revision, released.landing_url(plan.request), tuple(done["named"]), tuple(done["smoke"]), tuple(failures))
