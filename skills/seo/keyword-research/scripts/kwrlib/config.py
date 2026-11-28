from __future__ import annotations

import os
import shlex
from pathlib import Path

SKILL_DIR = Path(__file__).resolve().parents[2]
ENV_FIELDS = {
    "DATAFORSEO_LOGIN": ("dataforseo", "login"),
    "DATAFORSEO_PASSWORD": ("dataforseo", "password"),
    "KWR_GOOGLE_CLIENT_ID": ("google", "client_id"),
    "KWR_GOOGLE_CLIENT_SECRET": ("google", "client_secret"),
    "KWR_GOOGLE_REFRESH_TOKEN": ("google", "refresh_token"),
    "KWR_GOOGLE_ADS_CUSTOMER_ID": ("google_ads", "customer_id"),
    "KWR_GOOGLE_ADS_LOGIN_CUSTOMER_ID": ("google_ads", "login_customer_id"),
}


def env_file():
    return Path(os.environ["KWR_ENV_FILE"]) if os.environ.get("KWR_ENV_FILE") else SKILL_DIR / ".env"


def _read(path):
    values = {}
    if path.is_file():
        for line in path.read_text().splitlines():
            name, sep, raw = line.strip().removeprefix("export ").partition("=")
            if sep and name and not name.startswith("#"):
                values[name.strip()] = " ".join(shlex.split(raw, comments=True))
    return values


def load():
    values = {**_read(env_file()), **{var: os.environ[var] for var in ENV_FIELDS if os.environ.get(var)}}
    cfg = {}
    for var, (section, key) in ENV_FIELDS.items():
        if var in values:
            cfg.setdefault(section, {})[key] = values[var]
    return cfg


def save(cfg):
    updates = {var: str(cfg.get(section, {}).get(key) or "")
               for var, (section, key) in ENV_FIELDS.items() if section in cfg}
    path = env_file()
    lines = path.read_text().splitlines() if path.is_file() else []
    kept = []
    for line in lines:
        name = line.strip().removeprefix("export ").partition("=")[0].strip()
        if name in updates:
            kept.append(f"{name}={shlex.quote(updates.pop(name))}")
        else:
            kept.append(line)
    kept += [f"{name}={shlex.quote(value)}" for name, value in updates.items()]
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text("\n".join(kept) + "\n")
    os.chmod(tmp, 0o600)
    tmp.replace(path)


def dataforseo_credentials(cfg):
    dfs = cfg.get("dataforseo", {})
    return (dfs["login"], dfs["password"]) if dfs.get("login") and dfs.get("password") else None


def google_credentials(cfg):
    google = cfg.get("google", {})
    return google if all(google.get(k) for k in ("client_id", "client_secret", "refresh_token")) else None


def google_ads_account(cfg):
    ads = cfg.get("google_ads", {})
    return ads if ads.get("customer_id") else None
