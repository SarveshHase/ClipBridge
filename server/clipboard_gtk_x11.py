#!/usr/bin/env python3
"""
PasteLine zero-flicker, event-driven Linux clipboard bridge.
Runs under GDK_BACKEND=x11 so on Ubuntu/GNOME Wayland it uses GNOME Mutter's
built-in XWayland clipboard bridge + XFixes owner-change events:
  - Zero polling (0% idle CPU)
  - Zero temporary Wayland surfaces / focus stealing / screen flicker
  - Supports both UTF-8 text and PNG/JPEG/WebP images bidirectionally
"""
import base64
import hashlib
import json
import os
import sys
import threading
import time

os.environ["GDK_BACKEND"] = "x11"

import gi  # noqa: E402

gi.require_version("Gtk", "3.0")
gi.require_version("Gdk", "3.0")
gi.require_version("GdkPixbuf", "2.0")
from gi.repository import Gdk, GdkPixbuf, GLib, Gtk  # noqa: E402

MAX_IMAGE_BYTES = int(os.environ.get("PASTELINE_MAX_BYTES", str(25 * 1024 * 1024)))
IMAGE_MIMES = ("image/png", "image/jpeg", "image/webp")
TEXT_MIMES = ("text/plain;charset=utf-8", "UTF8_STRING", "text/plain", "STRING")

clipboard = Gtk.Clipboard.get(Gdk.SELECTION_CLIPBOARD)
last_seen_hash = ""
last_applied_hash = ""
last_applied_at = 0.0
pending_read_id = None


def emit(obj: dict) -> None:
    try:
        sys.stdout.write(json.dumps(obj, separators=(",", ":")) + "\n")
        sys.stdout.flush()
    except BrokenPipeError:
        Gtk.main_quit()


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def read_and_emit() -> bool:
    global pending_read_id, last_seen_hash
    pending_read_id = None

    try:
        ok, atoms = clipboard.wait_for_targets()
        if not ok or not atoms:
            return False

        target_names = [a.name() for a in atoms if a is not None]
        has_text = any(m in target_names for m in TEXT_MIMES)
        image_mime = next((m for m in IMAGE_MIMES if m in target_names), None)

        # Prefer image when an image MIME is offered without plain text
        if image_mime and not has_text:
            sel = clipboard.wait_for_contents(Gdk.Atom.intern(image_mime, False))
            if sel is None:
                return False
            raw = sel.get_data()
            if not raw or len(raw) > MAX_IMAGE_BYTES:
                return False
            h = sha256_bytes(raw)
            if h == last_seen_hash:
                return False
            last_seen_hash = h
            if h == last_applied_hash and (time.monotonic() - last_applied_at) < 4.0:
                return False
            emit(
                {
                    "event": "change",
                    "type": "image",
                    "mimeType": image_mime,
                    "hash": h,
                    "base64": base64.b64encode(raw).decode("ascii"),
                }
            )
            return False

        if has_text:
            text = clipboard.wait_for_text()
            if not text:
                return False
            raw = text.encode("utf-8")
            if len(raw) > 4 * 1024 * 1024:
                return False
            h = sha256_bytes(raw)
            if h == last_seen_hash:
                return False
            last_seen_hash = h
            if h == last_applied_hash and (time.monotonic() - last_applied_at) < 4.0:
                return False
            emit(
                {
                    "event": "change",
                    "type": "text",
                    "mimeType": "text/plain;charset=utf-8",
                    "hash": h,
                    "text": text,
                }
            )
    except Exception as exc:
        emit({"event": "error", "message": str(exc)})

    return False


def on_owner_change(_cb, _event) -> None:
    global pending_read_id
    # Coalesce rapid clipboard ownership transitions (e.g. browser multi-target copies)
    if pending_read_id is not None:
        GLib.source_remove(pending_read_id)
    pending_read_id = GLib.timeout_add(45, read_and_emit)


def apply_command(cmd: dict) -> bool:
    global last_applied_hash, last_applied_at, last_seen_hash
    action = cmd.get("cmd")
    try:
        if action == "write_text":
            text = cmd.get("text", "")
            raw = text.encode("utf-8")
            h = sha256_bytes(raw)
            last_applied_hash = h
            last_seen_hash = h
            last_applied_at = time.monotonic()
            clipboard.set_text(text, -1)
            clipboard.store()
            display = Gdk.Display.get_default()
            if display is not None:
                display.flush()
        elif action == "write_image":
            b64 = cmd.get("base64", "")
            raw = base64.b64decode(b64)
            h = sha256_bytes(raw)
            last_applied_hash = h
            last_seen_hash = h
            last_applied_at = time.monotonic()
            loader = GdkPixbuf.PixbufLoader.new()
            loader.write(raw)
            loader.close()
            pixbuf = loader.get_pixbuf()
            if pixbuf is not None:
                clipboard.set_image(pixbuf)
                clipboard.store()
                display = Gdk.Display.get_default()
                if display is not None:
                    display.flush()
        elif action == "quit":
            Gtk.main_quit()
    except Exception as exc:
        emit({"event": "error", "message": str(exc)})
    return False


def stdin_reader() -> None:
    try:
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                cmd = json.loads(line)
                GLib.idle_add(apply_command, cmd)
            except json.JSONDecodeError:
                pass
    finally:
        GLib.idle_add(Gtk.main_quit)


def seed_initial_hash() -> None:
    global last_seen_hash
    try:
        text = clipboard.wait_for_text()
        if text:
            last_seen_hash = sha256_bytes(text.encode("utf-8"))
    except Exception:
        pass


def main() -> None:
    seed_initial_hash()
    clipboard.connect("owner-change", on_owner_change)

    reader_thread = threading.Thread(target=stdin_reader, daemon=True)
    reader_thread.start()

    emit({"event": "ready"})
    Gtk.main()


if __name__ == "__main__":
    main()
