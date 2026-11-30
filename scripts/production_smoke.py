"""Read-only checks against the immutable Vercel deployment and its public alias."""
import argparse
import json
import re
import time
from html.parser import HTMLParser
from urllib.parse import parse_qs, urlparse
from urllib.request import HTTPRedirectHandler, Request, build_opener
from urllib.error import HTTPError, URLError

PUBLIC = "https://spotify-clone-perrysmithmoss.vercel.app"
DEPLOY_HOST = re.compile(r"spotify-clone-ycbq-[a-z0-9]+-perrysmithmoss-projects\.vercel\.app")


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


class Page(HTMLParser):
    def __init__(self):
        super().__init__()
        self.in_data = False
        self.data = ""
        self.in_button = False
        self.button_text = ""

    def handle_starttag(self, tag, attrs):
        if tag == "button":
            self.in_button = True
        if tag == "script":
            self.in_data = dict(attrs).get("id") == "__NEXT_DATA__"

    def handle_endtag(self, tag):
        if tag == "button":
            self.in_button = False
        if tag == "script":
            self.in_data = False

    def handle_data(self, value):
        if self.in_button:
            self.button_text += value
        if self.in_data:
            self.data += value


def get(origin, path):
    req = Request(origin + path, headers={"User-Agent": "spotify-release-smoke/1", "Cache-Control": "no-cache"})
    try:
        response = build_opener(NoRedirect()).open(req, timeout=12)
    except HTTPError as exc:
        response = exc
    with response:
        return response.status, response.headers, response.read(2_000_000).decode()


def require(ok, message):
    if not ok:
        raise ValueError(message)


def build_id(origin):
    code, _, body = get(origin, "/auth/login")
    require(code == 200, "Spotify login did not return HTTP 200")
    page = Page()
    page.feed(body)
    require("Continue with Spotify" in page.button_text, "Spotify login button missing")
    identity = json.loads(page.data)["buildId"]
    require(isinstance(identity, str) and bool(identity), "Next.js build ID missing")
    return identity


def verify(deployment, sha):
    require(bool(re.fullmatch(r"[a-f0-9]{40}", sha)), "Invalid Git release SHA")
    require(bool(DEPLOY_HOST.fullmatch(urlparse(deployment).netloc))
            and deployment == "https://" + urlparse(deployment).netloc, "Unexpected Vercel deployment origin")
    identity = build_id(deployment)
    require(build_id(PUBLIC) == identity, "Public alias is serving a different build")
    code, headers, _ = get(PUBLIC, "/search")
    target = urlparse(headers.get("Location", ""))
    require(code in (302, 307) and target.path == "/auth/login"
            and (not target.netloc or (target.scheme == "https" and target.netloc == urlparse(PUBLIC).netloc))
            and parse_qs(target.query).get("callbackUrl") == ["/search"], "Protected search did not return to login")
    code, _, body = get(PUBLIC, "/api/auth/session")
    require(code == 200 and json.loads(body) == {}, "Unexpected anonymous session")
    code, _, body = get(PUBLIC, "/api/auth/providers")
    require(code == 200 and json.loads(body)["spotify"]["id"] == "spotify", "Spotify sign-in provider unavailable")
    return {"sha": sha, "build": identity, "public": PUBLIC, "result": "passed"}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("deployment")
    parser.add_argument("sha")
    args = parser.parse_args()
    for attempt in range(4):
        try:
            print(json.dumps(verify(args.deployment, args.sha)))
            break
        except (ValueError, KeyError, URLError, TimeoutError) as error:
            if attempt == 3:
                raise
            print(f"Smoke attempt {attempt + 1} failed: {error}", flush=True)
            time.sleep(12)
