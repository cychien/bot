"""Account credentials. A shell variable wins over the project's .seo/.env, which wins over the skill's own .env, so a project
can use its own accounts without touching the user's."""
from __future__ import annotations

import os
import shlex
from pathlib import Path

SKILL_DIR = Path(__file__).resolve().parents[2]
ENV_FIELDS = {
    "DATAFORSEO_LOGIN": ("dataforseo", "login"),
    "DATAFORSEO_PASSWORD": ("dataforseo", "password"),
    "SEO_GOOGLE_CLIENT_ID": ("google", "client_id"),
    "SEO_GOOGLE_CLIENT_SECRET": ("google", "client_secret"),
    "SEO_GOOGLE_REFRESH_TOKEN": ("google", "refresh_token"),
    "SEO_GOOGLE_ADS_CUSTOMER_ID": ("google_ads", "customer_id"),
    "SEO_GOOGLE_ADS_LOGIN_CUSTOMER_ID": ("google_ads", "login_customer_id"),
}


def skill_env_file():
    return Path(os.environ["SEO_ENV_FILE"]) if os.environ.get("SEO_ENV_FILE") else SKILL_DIR / ".env"


def read_env(path):
    values = {}
    if path and path.is_file():
        for line in path.read_text().splitlines():
            name, sep, raw = line.strip().removeprefix("export ").partition("=")
            if sep and name and not name.startswith("#"):
                values[name.strip()] = " ".join(shlex.split(raw, comments=True))
    return values


def sources(project_env=None):
    """The env files in effect, lowest precedence first, then the shell."""
    return [p for p in (skill_env_file(), project_env) if p and p.is_file()]


def load_file(path):
    """The credentials one env file holds, nothing else."""
    values = read_env(path)
    cfg = {}
    for var, (section, key) in ENV_FIELDS.items():
        if values.get(var):
            cfg.setdefault(section, {})[key] = values[var]
    return cfg


def load(project_env=None):
    values = {}
    for path in sources(project_env):
        values.update({k: v for k, v in read_env(path).items() if v})
    values.update({var: os.environ[var] for var in ENV_FIELDS if os.environ.get(var)})
    cfg = {}
    for var, (section, key) in ENV_FIELDS.items():
        if values.get(var):
            cfg.setdefault(section, {})[key] = values[var]
    return cfg


def save(cfg, path=None):
    """Write the given sections into an env file, keeping every other line."""
    path = path or skill_env_file()
    updates = {var: str(cfg.get(section, {}).get(key) or "")
               for var, (section, key) in ENV_FIELDS.items() if section in cfg}
    kept = []
    for line in path.read_text().splitlines() if path.is_file() else []:
        name = line.strip().removeprefix("export ").partition("=")[0].strip()
        kept.append(f"{name}={shlex.quote(updates.pop(name))}" if name in updates else line)
    kept += [f"{name}={shlex.quote(value)}" for name, value in updates.items()]
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text("\n".join(kept) + "\n")
    os.chmod(tmp, 0o600)
    tmp.replace(path)


def is_set(cfg, var):
    section, key = ENV_FIELDS[var]
    return bool(cfg.get(section, {}).get(key))


def dataforseo_credentials(cfg):
    dfs = cfg.get("dataforseo", {})
    return (dfs["login"], dfs["password"]) if dfs.get("login") and dfs.get("password") else None


def google_credentials(cfg):
    google = cfg.get("google", {})
    return google if all(google.get(k) for k in ("client_id", "client_secret", "refresh_token")) else None


def google_ads_account(cfg, customer_override=None):
    ads = dict(cfg.get("google_ads", {}))
    if customer_override:
        ads["customer_id"] = customer_override
    return ads if ads.get("customer_id") else None
