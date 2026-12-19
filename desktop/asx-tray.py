"""Optional Linux desktop indicator. The daemon also runs without GTK."""
import fcntl
import http.client
import json
import os
from pathlib import Path
import signal
import sys
import threading

import gi

gi.require_version("Gtk", "3.0")
gi.require_version("AyatanaAppIndicator3", "0.1")
from gi.repository import AyatanaAppIndicator3, Gio, GLib, Gtk

home = Path(sys.argv[1])
port = int(sys.argv[2])
url = f"http://127.0.0.1:{port}"
icon = Path(__file__).resolve().parents[1] / "docs/assets/asx-icon.png"
pid_file = home / "tray.pid"


def update_menu(labels):
    menu = Gtk.Menu()
    for label in labels:
        row = Gtk.MenuItem(label=label)
        row.set_sensitive(False)
        menu.append(row)
    menu.append(Gtk.SeparatorMenuItem())
    dashboard = Gtk.MenuItem(label="Open ASX dashboard")
    dashboard.connect("activate", lambda _: Gio.AppInfo.launch_default_for_uri(url, None))
    menu.append(dashboard)
    quit_item = Gtk.MenuItem(label="Quit tray")
    quit_item.connect("activate", lambda _: Gtk.main_quit())
    menu.append(quit_item)
    menu.show_all()
    indicator.set_menu(menu)


def read_usage():
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
    try:
        conn.request("GET", "/healthz")
        health = json.load(conn.getresponse())
        if health["service"] != "asx-gateway" or health["pid"] != int((home / "daemon.pid").read_text()):
            raise ValueError("daemon mismatch")
        conn.request("GET", "/api/usage")
        rows = json.load(conn.getresponse())
        labels = []
        for row in rows:
            if row["disabled"]:
                continue
            headline = row["headline"]
            quota = f"{headline['windowLabel']} · {headline['usedPct']:.0f}% used" if headline else "no data"
            labels.append(f"{row['accountName']} · {quota}")
        GLib.idle_add(update_menu, labels or ["ASX · No accounts"])
    except (OSError, http.client.HTTPException, ValueError, KeyError, TypeError):
        GLib.idle_add(update_menu, ["ASX · Daemon unavailable"])
    finally:
        conn.close()


def refresh():
    threading.Thread(target=read_usage, daemon=True).start()
    return True


with pid_file.open("a+") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    indicator = AyatanaAppIndicator3.Indicator.new(
        "asx", str(icon), AyatanaAppIndicator3.IndicatorCategory.APPLICATION_STATUS
    )
    update_menu(["ASX · Loading usage…"])
    indicator.set_status(AyatanaAppIndicator3.IndicatorStatus.ACTIVE)
    GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGTERM, Gtk.main_quit)
    GLib.timeout_add_seconds(30, refresh)
    refresh()
    lock.truncate(0)
    print(os.getpid(), file=lock, flush=True)
    try:
        Gtk.main()
    finally:
        pid_file.unlink(missing_ok=True)
