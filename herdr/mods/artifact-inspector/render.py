"""Local raster decoder and text-only HTML reader. No browser or subprocesses."""

from html.parser import HTMLParser
from io import BytesIO
import json
import os
from pathlib import Path
import re
import resource
import stat
import sys
import tempfile
import time


class PreviewError(Exception):
    pass


def read_regular(path, limit):
    if not os.path.isabs(path) or not stat.S_ISREG(os.lstat(path).st_mode):
        raise PreviewError("Choose a regular file, not a link or device.")
    flags = os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW | os.O_NOCTTY
    with os.fdopen(os.open(path, flags), "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
            raise PreviewError(f"Expected a regular file up to {limit >> 20} MiB.")
        data = stream.read(limit + 1)
        if len(data) > limit:
            raise PreviewError("File grew beyond the preview limit.")
        return data


class Reader(HTMLParser):
    """Produce plain text blocks only. Never return attributes or markup to a renderer."""

    skip = {"script", "style", "head", "template", "iframe", "object", "canvas", "svg", "noscript"}
    blocks = {"article", "section", "main", "div", "p", "li", "pre", "blockquote", "tr", "br",
              "h1", "h2", "h3", "h4", "h5", "h6"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.hidden = None
        self.tag = "p"
        self.parts = []
        self.output = []

    def extract(self, source):
        self.feed(source)
        self.close()
        self.flush()
        if len(self.output) > 256 or any(len(block["text"]) > 4096 for block in self.output):
            return []
        return self.output

    def handle_starttag(self, tag, attrs):
        if self.hidden:
            return
        if tag in self.skip:
            self.hidden = tag
        elif tag in self.blocks:
            self.flush()
            self.tag = tag
        elif tag in ("td", "th"):
            self.parts.append(" ")

    def handle_endtag(self, tag):
        if tag == self.hidden:
            self.hidden = None
        elif not self.hidden and tag in self.blocks:
            self.flush()
            self.tag = "p"

    def handle_data(self, data):
        if not self.hidden:
            self.parts.append(data)

    def flush(self):
        text = "".join(self.parts)
        self.parts.clear()
        text = text.strip() if self.tag == "pre" else " ".join(text.split())
        if text:
            self.output.append({"tag": self.tag, "text": text})


def raster(path, app_home):
    try:
        from PIL import Image, ImageOps
    except ImportError as error:
        raise PreviewError("Image preview requires Pillow for system Python.") from error

    # Decode just the first frame from bounded memory, not a filename/URL that
    # a plugin might reinterpret. Keep no original metadata in the GPUI asset.
    data = read_regular(path, 32 << 20)
    Image.MAX_IMAGE_PIXELS = 16_000_000
    try:
        with Image.open(BytesIO(data), formats=("PNG", "JPEG", "GIF", "BMP", "WEBP")) as frame:
            if max(frame.size) > 16384 or frame.width * frame.height > Image.MAX_IMAGE_PIXELS:
                raise PreviewError("Image exceeds 16 MP or 16,384 px per side.")
            pixels = ImageOps.exif_transpose(frame).convert("RGBA")
            pixels.info.clear()
    except Image.DecompressionBombError as error:
        raise PreviewError("Image exceeds 16 MP.") from error

    cache = Path(app_home) / "data" / "artifact-inspector"
    cache.mkdir(parents=True, mode=0o700, exist_ok=True)
    info = cache.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise PreviewError("The inspector needs a private image cache directory.")
    # Best-effort recovery of assets abandoned by crashes or a cancelled task.
    for old in cache.iterdir():
        if re.fullmatch(r"preview-[a-z0-9_]+\.png", old.name):
            try:
                if time.time() - old.lstat().st_mtime > 86400:
                    old.unlink()
            except OSError:
                pass
    with tempfile.NamedTemporaryFile(dir=cache, prefix="preview-", suffix=".png", delete=False) as out:
        try:
            pixels.save(out, format="PNG", compress_level=1)
        except Exception:
            os.unlink(out.name)
            raise
    return {"asset": Path(out.name).name, "width": pixels.width, "height": pixels.height}


def preview(mode, path, app_home):
    if mode == "image":
        return raster(path, app_home)
    if mode == "html":
        source = read_regular(path, 1 << 20).decode("utf-8")
        blocks = Reader().extract(source) if len(source) <= 65536 else []
        return {"source": source, "blocks": blocks}
    raise PreviewError("Unsupported preview type.")


if __name__ == "__main__":
    # The host also enforces a wall-clock timeout. These are resource limits,
    # not a sandbox: this helper runs with the same OS identity as Herdr.
    resource.setrlimit(resource.RLIMIT_AS, (512 << 20, 512 << 20))
    resource.setrlimit(resource.RLIMIT_CPU, (6, 6))
    try:
        result = preview(*sys.argv[1:])
    except PreviewError as error:
        result = {"error": str(error)}
    except (OSError, ValueError, SyntaxError, MemoryError):
        result = {"error": "Unreadable, invalid or unsupported local file."}
    print(json.dumps(result))
