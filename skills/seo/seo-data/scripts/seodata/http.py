from __future__ import annotations

import json
import time
import urllib.error
import urllib.parse
import urllib.request

RETRYABLE_STATUS = {429, 500, 502, 503, 504}


class ApiError(Exception):
    pass


def request(method, url, *, headers=None, json_body=None, form=None, timeout=120, attempts=4):
    headers = dict(headers or {})
    data = None
    if json_body is not None:
        data = json.dumps(json_body, ensure_ascii=False).encode()
        headers["Content-Type"] = "application/json"
    elif form is not None:
        data = urllib.parse.urlencode(form).encode()
        headers["Content-Type"] = "application/x-www-form-urlencoded"
    for attempt in range(attempts):
        last = attempt == attempts - 1
        req = urllib.request.Request(url, data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                payload = resp.read()
            return json.loads(payload) if payload else {}
        except urllib.error.HTTPError as e:
            detail = e.read().decode(errors="replace")
            try:
                detail = json.dumps(json.loads(detail), ensure_ascii=False)
            except ValueError:
                pass
            detail = detail[:2000]
            if e.code in RETRYABLE_STATUS and not last:
                time.sleep(2 ** attempt)
                continue
            raise ApiError(f"{method} {url} -> HTTP {e.code}: {detail}") from None
        except (urllib.error.URLError, TimeoutError) as e:
            if not last:
                time.sleep(2 ** attempt)
                continue
            raise ApiError(f"{method} {url} -> {getattr(e, 'reason', e)}") from None
