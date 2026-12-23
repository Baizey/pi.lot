"""Launch one local inspector renderer. Never consult the inspected folder or its PATH."""

import json
import os
from pathlib import Path
import secrets
import stat
import subprocess
import sys


def executable(paths):
    return next((p for p in paths if p.is_file() and os.access(p, os.X_OK)), None)


def node_runtime():
    for node in map(Path, ["/usr/bin/node", "/usr/local/bin/node", "/home/linuxbrew/.linuxbrew/bin/node"]):
        if node.is_file() and os.access(node, os.X_OK):
            try:
                version = subprocess.check_output([node, "-v"], cwd="/", env={}, timeout=1)
                if tuple(map(int, version.removeprefix(b"v").split(b".")[:2])) >= (22, 7):
                    return node
            except (OSError, ValueError, subprocess.SubprocessError):
                continue
    return None


def chromium(home):
    # Playwright's headless shell has the codec support of Chrome for Testing.
    cache = home / ".cache/ms-playwright"
    shells = [p for p in cache.glob("chromium_headless_shell-*/chrome-headless-shell-linux*/chrome-headless-shell")
              if p.parents[1].name.split("-")[-1].isdigit() and (p.parents[1] / "INSTALLATION_COMPLETE").is_file()]
    shells.sort(key=lambda p: int(p.parents[1].name.split("-")[-1]), reverse=True)
    return executable([Path("/usr/bin/google-chrome-stable"), Path("/usr/bin/chromium"),
                       Path("/usr/bin/chromium-browser"), *shells])


def launch(app, kind, path, *assets):
    if kind not in ("html", "video") or not os.path.isabs(path) or len(assets) > 64:
        return {"error": "Choose a local file and at most 64 assets."}
    home = Path.home()
    node = node_runtime()
    playwright = home / ".local/share/playwright/node_modules/playwright-core"
    chrome = chromium(home)
    if not node or not chrome or not (playwright / "package.json").is_file():
        return {"error": "Browser preview needs Node, Playwright and Chromium. See herdr/viewer.md."}

    # Herdr owns the parent (often 0755 for its localStorage). Never change
    # its permissions, or put private frames directly in that directory.
    parent = Path(app) / "data/artifact-inspector"
    parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    info = parent.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o022:
        return {"error": "The inspector needs a user-owned data directory."}
    cache = parent / "browser"
    cache.mkdir(mode=0o700, exist_ok=True)
    info = cache.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        return {"error": "The inspector needs a private cache directory."}
    session = secrets.token_hex(16)
    folder = cache.resolve() / ("stream-" + session)
    folder.mkdir(mode=0o700)
    env = {k: os.environ[k] for k in ("HOME", "LANG", "XDG_RUNTIME_DIR", "PULSE_SERVER", "USER") if k in os.environ}
    # Playwright creates its own private profile. Prefer the short, user-owned
    # runtime root for Chromium's Unix sockets on deeply nested app homes.
    runtime = Path(env.get("XDG_RUNTIME_DIR", str(folder)))
    try:
        info = runtime.lstat()
        if not (runtime.is_absolute() and stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid()
                and not info.st_mode & 0o077):
            runtime = folder
    except OSError:
        runtime = folder
    env.update(PATH="/usr/bin:/bin", TMPDIR=str(runtime), HERDR_PREVIEW_DIR=str(folder), XDG_CONFIG_HOME=str(folder / "config"),
               XDG_CACHE_HOME=str(folder / "cache"), XDG_DATA_HOME=str(folder / "data"))
    try:
        subprocess.Popen([node, Path(__file__).with_name("renderer.mjs"), playwright, chrome, kind, path, *assets],
                         cwd=folder, env=env, start_new_session=True, stdin=subprocess.DEVNULL,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except OSError:
        folder.rmdir()
        raise
    return {"session": session}


if __name__ == "__main__":
    os.umask(0o077)
    try:
        print(json.dumps(launch(*sys.argv[1:])))
    except OSError:
        print(json.dumps({"error": "Could not start the browser helper."}))
